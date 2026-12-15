// True-profit daily run orchestrator.
// Entry point: runTrueDay(db, storeSlug, date, opts)
//
// Env gates:
//   PNL_TRUE_ENABLED      = 'true'  — required to run (default: false)
//   PNL_TRUE_WRITE_SHEETS = 'true'  — required to write to Sheets (default: false)
//   PNL_RECAP_TRUE_LINES  = 'true'  — append true lines to recap (default: false)
//   PNL_RECAP_REPLACE_PROFIT = 'true' — replace profit line in recap (default: false)
//
// Scopes warned at startup if missing (from checkTrueScopes):
//   read_orders, read_all_orders, read_products, read_inventory, read_reports,
//   read_shopify_payments_payouts, read_shopify_payments_disputes, read_shopify_payments_accounts
import { getStoreConfig } from '../config.js';
import { assertStore, buildClients } from '../clients.js';
import { buildSheetsClient, findOrCreateMonthTab, monthTabName, dateToYearMonth } from '../sheet.js';
import { dayInZone } from '../../ads/shopify.js';
import { fetchTrueDay } from './shopify.js';
import { fetchTrueAds } from './ads.js';
import { resolveFxRate } from './fx.js';
import { getFixedCosts } from './fixedCosts.js';
import { computeTrueRow, computePaypalFees } from './compute.js';
import {
  findOrCreateTrueTab,
  findOrCreatePeriodsTab,
  findOrCreateSettingsTab,
  writeTrueRow,
  readSettings,
  truTabName,
  DEFAULT_SETTINGS,
} from './sheets.js';
import { buildTrueRecap, buildTrueOnlyRecap } from './recap.js';
import { ensureTrueSchema } from './schema.js';

function nowIso() { return new Date().toISOString(); }

/**
 * Check whether the PNL_TRUE_ENABLED gate is set.
 */
export function isTrueEnabled() {
  return process.env.PNL_TRUE_ENABLED === 'true';
}

/**
 * Warn to stdout if expected Shopify scopes appear to be missing.
 * Does not crash.
 */
export function checkTrueScopes(graphql) {
  // Passive: we can't introspect scopes without an API call, so we
  // detect missing scopes at runtime when queries fail and emit warnings.
  // The startup log is a reminder only.
  const required = [
    'read_orders', 'read_all_orders', 'read_products', 'read_inventory',
    'read_reports', 'read_shopify_payments_payouts',
    'read_shopify_payments_disputes', 'read_shopify_payments_accounts',
  ];
  console.info('[pnl/true] Expected Shopify scopes:', required.join(', '));
  console.info('[pnl/true] Scope verification happens at first API call; warnings emitted if a scope is missing.');
}

// ── Main run ──────────────────────────────────────────────────────────────────

/**
 * Run the true-profit P&L for one store and one date.
 *
 * @param {DatabaseSync} db
 * @param {string}  storeSlug - 'adler-house'
 * @param {string}  date      - 'YYYY-MM-DD'
 * @param {object}  [opts]
 * @param {boolean} [opts.dryRun=true]       - never write to Sheets when true
 * @param {boolean} [opts.force=false]        - re-run even if already computed
 * @param {string}  [opts.fxMode]             - 'sheet_fixed_rate' | 'boc_daily'
 * @param {object}  [opts.settingsOverride]   - SETTINGS override (for tests)
 * @param {Function}[opts.fetchImpl=fetch]
 * @returns {Promise<{ trueRow, recapText, runId, writes }>}
 */
export async function runTrueDay(db, storeSlug, date, opts = {}) {
  const {
    dryRun = true,
    force = false,
    fxMode,
    settingsOverride,
    fetchImpl = fetch,
  } = opts;

  if (!isTrueEnabled() && !opts._bypass_gate) {
    throw new Error('PNL_TRUE_ENABLED is not set to "true". Set it to enable true-profit runs.');
  }

  ensureTrueSchema(db);

  const cfg = getStoreConfig(storeSlug, db);

  // Adler Bay guard: no-op without sheetId
  if (!cfg.sheetId) {
    console.info(`[pnl/true] ${storeSlug}: no sheetId configured — skipping`);
    return { trueRow: null, recapText: '[skipped: no sheetId]', runId: null, writes: [] };
  }

  const startedAt = nowIso();
  const mode = dryRun ? 'dry' : 'live';
  let trueRow = {};
  let recapText = '';
  let runId = null;
  const allWarnings = [];
  const allFlags = [];

  try {
    // Build clients
    const sheetScope = dryRun
      ? 'https://www.googleapis.com/auth/spreadsheets.readonly'
      : 'https://www.googleapis.com/auth/spreadsheets';
    const { graphql, adsSearch, sheetClient } = buildClients(db, cfg, { fetchImpl, dryRun });

    // Company sheet (optional)
    let companySheetClient = null;
    if (process.env.PNL_COMPANY_SHEET_ID) {
      try {
        companySheetClient = buildSheetsClient(
          process.env.PNL_COMPANY_SHEET_ID,
          sheetScope,
          fetchImpl,
        );
      } catch (err) {
        allWarnings.push(`Company sheet client failed: ${err.message}`);
      }
    }

    // 1. Assert store identity
    const { shopTimezone } = await assertStore(graphql, cfg);
    const timezone = shopTimezone || cfg.timezone || 'UTC';

    // 2. Guard: day must have ended
    const todayInZone = dayInZone(new Date().toISOString(), timezone);
    if (todayInZone <= date && !opts.force) {
      throw new Error(`Day ${date} has not ended yet in ${timezone}`);
    }

    // 3. Month tab name (for Shop ads read + FX read)
    const yyyymm = dateToYearMonth(date);
    const monthTab = monthTabName(yyyymm);

    // 4. Read SETTINGS (from sheet SETTINGS tab or defaults)
    let settings = { ...DEFAULT_SETTINGS };
    if (settingsOverride) {
      settings = { ...settings, ...settingsOverride };
    } else if (sheetClient) {
      try {
        settings = await readSettings(sheetClient);
      } catch {
        // use defaults
      }
    }

    const effectiveFxMode = fxMode || settings.fx_mode || 'sheet_fixed_rate';

    // 5. Resolve FX rate
    const { rate: fxRate, source: fxSource, warnings: fxWarnings } = await resolveFxRate(
      cfg, sheetClient, db, date,
      { fxMode: effectiveFxMode, tabTitle: monthTab, fetchImpl },
    );
    allWarnings.push(...fxWarnings);

    // 6. Fetch Shopify true-profit data
    const shopifyTrue = await fetchTrueDay(graphql, db, cfg, date, timezone, {
      hasReadAllOrders: true, // warn if fails; handled inside
    });
    allWarnings.push(...shopifyTrue.warnings);
    allFlags.push(...shopifyTrue.flags);

    // 7. Fetch Ads
    const adsTrue = await fetchTrueAds(adsSearch, sheetClient, cfg, date, monthTab);
    allWarnings.push(...adsTrue.warnings);
    allFlags.push(...adsTrue.flags);

    // 8. PayPal fees
    // TODO: PayPal revenue/order count requires a custom field or Shopify gateway order query
    // For P1: use SETTINGS paypal_pct/fixed × gateway_total if available, else 0
    const ppFees = 0; // Will be computed when PayPal gateway data available

    // 9. Fixed costs
    const fixedResult = await getFixedCosts(cfg, date, companySheetClient, {});
    allWarnings.push(...fixedResult.warnings);
    allFlags.push(...fixedResult.flags);

    // 10. Compute true-profit row
    trueRow = computeTrueRow({
      netRev: shopifyTrue.netRev,
      cogsOnDate: shopifyTrue.cogsOnDate,
      cogsReversals: shopifyTrue.cogsReversalsOnDate,
      spFees: shopifyTrue.spFeesOnDate,
      ppFees,
      tpFee: 0,
      disputes: 0, // TODO: balanceTransactions disputes in next iteration
      googleCAD: adsTrue.googleCAD,
      shopAds: adsTrue.shopAds,
      fxRate,
      mbFeePct: cfg.mbFeePct,
      storeFixed: fixedResult.storeFixed,
      sharedAlloc: fixedResult.sharedAlloc,
      googleRev: null, // from pnl-api row if available
      metaAds: 0, // Meta stub
      settings,
    });

    // Attach extra context
    trueRow = {
      ...trueRow,
      grossRev: shopifyTrue.grossRev,
      discounts: shopifyTrue.discounts,
      refundsOnDate: shopifyTrue.refundsOnDate,
      cogsFallbackFlags: shopifyTrue.cogsFallbackFlags,
      fxSource,
      warnings: allWarnings,
      flags: allFlags,
    };

    // 11. Build recap
    recapText = buildTrueOnlyRecap(trueRow, cfg, date);
    if (allWarnings.length) {
      console.warn(`[pnl/true] ${storeSlug} ${date}: ${allWarnings.length} warnings`);
      allWarnings.forEach((w) => console.warn('  -', w));
    }

    // 12. Store in DB
    runId = recordTrueRun(db, {
      store: storeSlug,
      date,
      mode,
      status: 'ok',
      trueRow,
      recapText,
      startedAt,
      finishedAt: nowIso(),
    });

    // 13. Sheet writes (live + PNL_TRUE_WRITE_SHEETS gate)
    const writes = [];
    const writeSheetsEnabled = process.env.PNL_TRUE_WRITE_SHEETS === 'true';

    if (writeSheetsEnabled && !dryRun && sheetClient) {
      // Ensure TRUE MON YY tab exists
      const { tabTitle: trueTab } = await findOrCreateTrueTab(sheetClient, date, false);
      await findOrCreatePeriodsTab(sheetClient, false);
      await findOrCreateSettingsTab(sheetClient, false);

      const tabWrites = await writeTrueRow(sheetClient, trueTab, trueRow, date, false, db, runId);
      writes.push(...tabWrites);
    } else if (dryRun) {
      // Simulate writes
      const { tabTitle: trueTab } = await findOrCreateTrueTab(sheetClient, date, true).catch(() => ({
        tabTitle: truTabName(yyyymm),
      }));
      const tabWrites = await writeTrueRow(null, trueTab, trueRow, date, true, null, null);
      trueRow._dryRunWrites = tabWrites;
    }

    return { trueRow, recapText, runId, writes };

  } catch (err) {
    const errorMsg = err?.message || String(err);
    console.error(`[pnl/true] runTrueDay ${storeSlug} ${date} ${mode} failed:`, errorMsg);

    recordTrueRun(db, {
      store: storeSlug,
      date,
      mode,
      status: 'error',
      trueRow: {},
      recapText: '',
      error: errorMsg,
      startedAt,
      finishedAt: nowIso(),
    });
    throw err;
  }
}

// ── DB record helpers ─────────────────────────────────────────────────────────

function recordTrueRun(db, { store, date, mode, status, trueRow, recapText, error, startedAt, finishedAt }) {
  const stmt = db.prepare(`
    INSERT INTO pnl_true_runs
      (store, date, mode, status, row_json, recap_text, error, started_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    store, date, mode, status,
    JSON.stringify(trueRow || {}),
    recapText || '',
    error || '',
    startedAt || nowIso(),
    finishedAt || nowIso(),
  );
  return result.lastInsertRowid;
}

/**
 * Retrieve a stored true run row for a store/date.
 * Returns the parsed trueRow or null.
 */
export function getTrueRow(db, storeSlug, date) {
  ensureTrueSchema(db);
  const run = db.prepare(
    `SELECT row_json FROM pnl_true_runs WHERE store = ? AND date = ? AND status = 'ok' ORDER BY id DESC LIMIT 1`,
  ).get(storeSlug, date);
  if (!run) return null;
  try { return JSON.parse(run.row_json); } catch { return null; }
}
