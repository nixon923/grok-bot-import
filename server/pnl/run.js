// P&L daily run orchestrator.
import { dayInZone } from '../ads/shopify.js';
import { getStoreConfig } from './config.js';
import { assertStore, buildClients } from './clients.js';
import { fetchDayRevenue } from './shopify.js';
import { fetchAdsDay } from './ads.js';
import { fetchMetaDay } from './meta.js';
import { computeRow } from './calc.js';
import { buildRecap } from './recap.js';
import {
  findOrCreateMonthTab,
  assertDateCell,
  readHeaderRow,
  validateHeaders,
  writeCell,
  readFxRateFromSheet,
  COL,
  toDateSerial,
  weekdayAbbrev,
} from './sheet.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

function nowIso() {
  return new Date().toISOString();
}

/** True if `date` has fully ended in `timezone` (i.e. current local time is past midnight). */
export function isDayFinished(date, timezone) {
  if (!timezone) return true; // can't check without tz — allow
  const todayInZone = dayInZone(new Date().toISOString(), timezone);
  // If today is after `date`, the day is done
  return todayInZone > date;
}

/** Row number for a day-of-month (day 1 → row 2, day 31 → row 32). */
function dayToRow(dateStr) {
  return parseInt(dateStr.split('-')[2], 10) + 1;
}

/** Record a P&L run in the DB. Returns the inserted run ID. */
function recordPnlRun(db, { store, date, mode, status, row, recapText, error, startedAt, finishedAt }) {
  const stmt = db.prepare(`
    INSERT OR REPLACE INTO pnl_runs
      (store, date, mode, status, row_json, recap_text, error, started_at, finished_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    store,
    date,
    mode,
    status,
    JSON.stringify(row || {}),
    recapText || '',
    error || '',
    startedAt || nowIso(),
    finishedAt || nowIso(),
  );
  return result.lastInsertRowid;
}

/** Record cell writes in pnl_writes. */
function recordWrites(db, runId, writes) {
  if (!writes.length) return;
  const stmt = db.prepare(
    `INSERT INTO pnl_writes (run_id, tab, cell, old_val, new_val) VALUES (?, ?, ?, ?, ?)`,
  );
  for (const w of writes) {
    stmt.run(runId, w.tab, w.cell, String(w.old ?? ''), String(w.new ?? ''));
  }
}

/** Post recap to PNL_RECAP_WEBHOOK_URL if set. Fire-and-forget. */
async function postWebhook(recapText, cfg, fetchImpl) {
  const url = (process.env.PNL_RECAP_WEBHOOK_URL || '').trim();
  if (!url) return;
  try {
    await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ store: cfg.slug, text: recapText }),
    });
  } catch (err) {
    console.warn('[pnl/run] webhook post failed:', err?.message || err);
  }
}

// ── Sheet write helpers ───────────────────────────────────────────────────────

/**
 * Write the P&L row for a single day to Google Sheets.
 * Returns array of write records { tab, cell, old, new }.
 */
async function writeSheetRow(sheetClient, cfg, tabTitle, row, dateStr, dryRun) {
  const rowNum = dayToRow(dateStr);
  const writes = [];

  // Cells to write: col → value
  const cells = [
    [COL.REVENUE, row.columnCRev != null ? Math.round(row.columnCRev * 100) / 100 : null],
    [COL.GADS_CAD, row.spendCAD != null ? Math.round(row.spendCAD * 100) / 100 : null],
    [COL.SHOP_REV, row.shopRev != null ? Math.round(row.shopRev * 100) / 100 : null],
    [COL.CPC_CAD, row.cpcCAD != null ? Math.round(row.cpcCAD * 10000) / 10000 : null],
  ];

  if (row.returns > 0) {
    cells.push([COL.REFUNDS, Math.round(row.returns * 100) / 100]);
  }

  if (process.env.PNL_WRITE_META_COLUMNS === '1') {
    if (row.metaRevShopify != null) {
      cells.push([COL.META_REV, Math.round(row.metaRevShopify * 100) / 100]);
    }
    if (row.metaSpend != null) {
      cells.push([COL.META_ADS, Math.round(row.metaSpend * 100) / 100]);
    }
  }

  for (const [col, value] of cells) {
    if (value == null) continue;
    const cellA1 = `${col}${rowNum}`;
    if (dryRun) {
      writes.push({ tab: tabTitle, cell: cellA1, old: '', new: String(value), dryRun: true });
      continue;
    }
    try {
      const result = await writeCell(sheetClient, tabTitle, cellA1, value);
      writes.push({ tab: tabTitle, cell: cellA1, old: result.old, new: result.new, skipped: result.skipped });
    } catch (err) {
      console.warn(`[pnl/run] writeCell ${tabTitle}!${cellA1} failed:`, err?.message || err);
    }
  }

  return writes;
}

// ── Main run function ─────────────────────────────────────────────────────────

/**
 * Run the daily P&L for one store and one date.
 *
 * @param {DatabaseSync} db
 * @param {string} storeSlug
 * @param {string} date - 'YYYY-MM-DD'
 * @param {object} options
 * @param {boolean} [options.dryRun=true]       - Don't write to Sheets or mark as live
 * @param {boolean} [options.rebuildTab=false]   - Create month tab if missing
 * @param {Function} [options.fetchImpl=fetch]
 * @returns {Promise<{ runId, row, recapText }>}
 */
export async function runDay(db, storeSlug, date, { dryRun = true, rebuildTab = false, fetchImpl = fetch } = {}) {
  const startedAt = nowIso();
  const mode = dryRun ? 'dry' : 'live';
  let status = 'error';
  let row = {};
  let recapText = '';
  let runId = null;

  // Check if we already have a successful live run
  if (!dryRun) {
    const existing = db.prepare(
      `SELECT id FROM pnl_runs WHERE store = ? AND date = ? AND mode = 'live' AND status = 'ok'`,
    ).get(storeSlug, date);
    if (existing) {
      return {
        runId: existing.id,
        row: JSON.parse(db.prepare(`SELECT row_json FROM pnl_runs WHERE id = ?`).get(existing.id).row_json || '{}'),
        recapText: db.prepare(`SELECT recap_text FROM pnl_runs WHERE id = ?`).get(existing.id).recap_text,
        skipped: true,
      };
    }
  }

  let errorMsg = '';
  try {
    const cfg = getStoreConfig(storeSlug, db);
    const { graphql, adsSearch, metaGet, sheetClient } = buildClients(db, cfg, { fetchImpl, dryRun });

    // 1. Assert store identity
    const { shopTimezone } = await assertStore(graphql, cfg);
    const timezone = shopTimezone || cfg.timezone || 'UTC';

    // 2. Guard: day must have ended
    if (!isDayFinished(date, timezone)) {
      throw new Error(`Day ${date} has not ended yet in ${timezone}`);
    }

    // 3. Fetch Shopify data
    const shopifyData = await fetchDayRevenue(graphql, date, timezone);

    // 4. Fetch Ads data
    const adsData = await fetchAdsDay(adsSearch, cfg, date);

    // 5. Fetch Meta data (null if not configured)
    const metaData = metaGet ? await fetchMetaDay(metaGet, cfg, date) : null;

    // 6. Resolve FX rate (CAD → store currency)
    // Try to read from sheet first; fall back to config
    let fxRate = cfg.cadToStoreFxFallback;
    if (sheetClient && cfg.sheetId) {
      try {
        const sheetFx = await readFxRateFromSheet(sheetClient, cfg.sheetTitle, 'CAD TO USD');
        if (sheetFx && sheetFx > 0) fxRate = sheetFx;
      } catch {
        // non-fatal
      }
    }

    // 7. Compute row
    row = computeRow({ shopifyData, adsData, metaData, cfg, fxRate });
    recapText = buildRecap(row, cfg, date);
    status = 'ok';

    // 8. Record run first (need runId before writes)
    runId = recordPnlRun(db, {
      store: storeSlug,
      date,
      mode,
      status,
      row,
      recapText,
      startedAt,
      finishedAt: nowIso(),
    });

    // 9. Write to sheet (live only)
    if (!dryRun && sheetClient && cfg.sheetId) {
      let tabTitle = cfg.sheetTitle;
      let tabMissing = false;

      try {
        const { tabTitle: found, missing } = await findOrCreateMonthTab(sheetClient, date, !rebuildTab);
        tabTitle = found;
        tabMissing = missing;
      } catch (err) {
        console.warn('[pnl/run] findOrCreateMonthTab failed:', err?.message || err);
        tabMissing = true;
      }

      if (!tabMissing && tabTitle) {
        // Validate headers
        try {
          const headers = await readHeaderRow(sheetClient, tabTitle);
          const mismatches = validateHeaders(headers);
          if (mismatches.length) {
            console.warn(`[pnl/run] Header mismatches in ${tabTitle}:`, mismatches);
          }
        } catch {
          // non-fatal
        }

        // Assert date cell
        const rowNum = dayToRow(date);
        try {
          await assertDateCell(sheetClient, tabTitle, rowNum, date);
        } catch (err) {
          console.warn('[pnl/run] assertDateCell:', err?.message || err);
        }

        // Write cells
        const writes = await writeSheetRow(sheetClient, cfg, tabTitle, row, date, false);
        recordWrites(db, runId, writes);
      }
    } else if (dryRun && sheetClient && cfg.sheetId) {
      // Dry-run: simulate writes for preview
      let tabTitle = cfg.sheetTitle;
      try {
        const { tabTitle: found } = await findOrCreateMonthTab(sheetClient, date, true);
        tabTitle = found;
      } catch { /* use default */ }
      const writes = await writeSheetRow(sheetClient, cfg, tabTitle, row, date, true);
      row._dryRunWrites = writes;
    }

    // 10. Webhook (live only)
    if (!dryRun) {
      void postWebhook(recapText, cfg, fetchImpl);
    }

  } catch (err) {
    errorMsg = err?.message || String(err);
    console.error(`[pnl/run] runDay ${storeSlug} ${date} ${mode} failed:`, errorMsg);
    status = 'error';
    runId = recordPnlRun(db, {
      store: storeSlug,
      date,
      mode,
      status,
      row: {},
      recapText: '',
      error: errorMsg,
      startedAt,
      finishedAt: nowIso(),
    });
    throw err;
  }

  return { runId, row, recapText };
}
