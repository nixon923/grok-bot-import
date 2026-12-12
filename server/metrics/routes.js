// Metrics API — read-only, auth-gated, no Shopify writes.
// Mounted at app level (not inside the /api admin router):
//   mountMetrics(app, db, deps)
// Endpoints:
//   GET /metrics/v1/stores
//   GET /metrics/v1/:store?from=&to=&cogs_pct=&fx=&nocache=
import { keysMatch } from '../crypto.js';
import { PNL_STORES, getStoreConfig } from '../pnl/config.js';
import { getAccount, yesterdayIn } from '../ads/sync.js';
import { dayInZone, makeGraphql, makeGraphqlWithErrors } from '../ads/shopify.js';
import {
  fetchGaql,
  fetchFxRates,
  loadShopData,
  loadServerMatched,
  loadServerGoogle,
  loadTrueProfit,
  listMetricStores,
  loadDisputesForStore,
} from './sources.js';
import { computeDayFields, buildRollups } from './compute.js';
import { channelRollups, channelRoas, loadMetaSpend, fetchMetaSpend, sumMetaSpendStore } from './channels.js';

/**
 * Build the deps object for mountMetrics with real implementations.
 * Pass overrides to inject test fakes.
 */
export function buildMetricsDeps(overrides = {}) {
  // Include the real makeGraphqlWithErrors only when makeGraphql is not overridden.
  // If makeGraphql is mocked (test injection), callers that need makeGraphqlWithErrors
  // should inject it explicitly; otherwise loadDisputesForStore falls back to the
  // defensive makeGraphql wrapper or the direct import.
  const base = overrides.makeGraphql
    ? { makeGraphql }
    : { makeGraphql, makeGraphqlWithErrors };
  return { ...base, ...overrides };
}

const METRICS_PROVISIONAL_HOURS = Number(process.env.METRICS_PROVISIONAL_HOURS) || 48;

// ── Auth middleware ───────────────────────────────────────────────────────────

function metricsAuth(req, res, next) {
  const token = (process.env.METRICS_API_TOKEN || '').trim();
  if (!token) {
    return res.status(503).json({ error: 'METRICS_API_TOKEN is not configured' });
  }
  const header = (req.headers.authorization || '');
  const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!provided || !keysMatch(token, provided)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

function noStore(res) {
  res.setHeader('Cache-Control', 'no-store');
}

// ── Date helpers ──────────────────────────────────────────────────────────────

function dateAdd(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(from, to) {
  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86400000) + 1;
}

function dateRange(from, to) {
  const days = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

function isProvisional(date, nowIso, tz) {
  const today = dayInZone(nowIso, tz || 'UTC');
  if (date >= today) return { provisional: true, reason: 'day_not_ended' };
  // Check if fewer than METRICS_PROVISIONAL_HOURS have passed since day ended
  // Day ended at midnight of date+1 in the tz
  const nextDay = dateAdd(date, 1);
  // Convert nextDay midnight in tz to UTC for comparison
  // Approximate: use Intl to find when next day started
  const dayEndUtc = zonedMidnightToUtc(nextDay, tz);
  const nowMs = new Date(nowIso).getTime();
  const hoursElapsed = (nowMs - dayEndUtc) / 3600000;
  if (hoursElapsed < METRICS_PROVISIONAL_HOURS) {
    return { provisional: true, reason: 'conversion_lag' };
  }
  return { provisional: false, reason: null };
}

function zonedMidnightToUtc(dateStr, tz) {
  // Find the UTC ms when dateStr T00:00:00 starts in `tz`
  try {
    // Use Intl.DateTimeFormat to detect the offset
    const dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'UTC',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    });
    // Binary-search for UTC midnight in the zone
    // Start with a rough estimate: treat the date as UTC midnight
    let utcMs = new Date(`${dateStr}T00:00:00Z`).getTime();
    for (let i = 0; i < 4; i++) {
      const parts = dtf.formatToParts(new Date(utcMs));
      const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
      const localMidnight = new Date(`${p.year}-${p.month}-${p.day}T00:00:00Z`).getTime();
      const diff = utcMs - localMidnight;
      utcMs = new Date(`${dateStr}T00:00:00Z`).getTime() + diff;
    }
    return utcMs;
  } catch {
    return new Date(`${dateStr}T00:00:00Z`).getTime();
  }
}

// ── Main mount function ───────────────────────────────────────────────────────

/**
 * Mount the metrics API on the main Express app.
 * NOT inside the /api admin router — lives at /metrics/v1/*.
 */
export function mountMetrics(app, db, deps = {}) {
  // Block non-GET methods
  app.use('/metrics/v1', (req, res, next) => {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method Not Allowed' });
    }
    next();
  });

  // Auth all metrics routes
  app.use('/metrics/v1', metricsAuth);

  // GET /metrics/v1/stores
  app.get('/metrics/v1/stores', (req, res) => {
    noStore(res);
    try {
      const stores = listMetricStores(PNL_STORES, db);
      res.json(stores);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /metrics/v1/report — declared BEFORE /:store to avoid being caught by the param route
  app.get('/metrics/v1/report', async (req, res) => {
    noStore(res);
    const nowIso = new Date().toISOString();
    const storesResult = [];

    for (const cfg of PNL_STORES) {
      try {
        const account = getAccount(db, cfg.slug);
        const tz = account?.ads_time_zone || cfg.timezone || 'America/Vancouver';
        const qDate = req.query.date;
        const toDate = qDate && /^\d{4}-\d{2}-\d{2}$/.test(qDate) ? qDate : yesterdayIn(tz);
        const computeFrom2 = dateAdd(toDate, -8);
        const internalFrom2 = dateAdd(computeFrom2, -8);

        let gaqlData2 = null;
        let adsValid2 = true;
        if (account) {
          if (account.ads_currency && account.ads_currency !== 'CAD') adsValid2 = false;
          if (adsValid2) {
            try { gaqlData2 = await fetchGaql(account, internalFrom2, toDate, { fetchImpl: deps.fetchImpl }); }
            catch { adsValid2 = false; }
          }
        } else { adsValid2 = false; }

        let fxMap2 = new Map();
        try { fxMap2 = await fetchFxRates(db, 'CAD', cfg.currency, computeFrom2, toDate, { fetchImpl: deps.fetchImpl }); } catch {}

        const { shopByDay: shopByDay2 } = await loadShopData(db, cfg.slug, computeFrom2, toDate, {
          deps: { makeGraphql: deps.makeGraphql, fetchImpl: deps.fetchImpl }, storeCfg: cfg,
        });
        const sm2 = loadServerMatched(db, cfg.slug, computeFrom2, toDate, tz);
        const sg2 = loadServerGoogle(db, cfg.slug, computeFrom2, toDate, tz);
        const tp2 = loadTrueProfit(db, cfg.slug, computeFrom2, toDate);
        const hasRefundLog2 = db.prepare('SELECT 1 FROM tracking_recon_daily WHERE store_slug = ? LIMIT 1').get(cfg.slug);

        const cogsPct2 = cfg.cogsPctFallback ?? 0.33;
        const allDates2 = dateRange(computeFrom2, toDate);
        const days2 = [];
        for (const date of allDates2) {
          const { provisional, reason: pr } = isProvisional(date, nowIso, tz);
          const fxEntry = fxMap2.get(date);
          let resolvedFx = fxEntry;
          if (!resolvedFx) for (let d = 1; d <= 30; d++) { const e = fxMap2.get(dateAdd(date, -d)); if (e) { resolvedFx = { rate: e.rate, source: 'carry' }; break; } }
          const shop = shopByDay2.get(date) || { gross: null, refunds: null, qty: null, orders: null };
          const serverMatched = sm2.get(date) || { orders_paid: 0, orders_with_click: 0, value: 0, refunded_orders: 0, capture_rate_pct: 0, by_status: {} };
          const serverGoogle = sg2.get(date) || null;
          const trueProfit = tp2.get(date) || { available: false };
          const spendEntry = gaqlData2?.spendByDay.get(date);
          const purchasesEntry = gaqlData2?.purchasesByDay.get(date);
          const ads = adsValid2 && spendEntry ? { spend_cad: spendEntry.spend_cad, clicks: spendEntry.clicks, impressions: spendEntry.impressions } : { spend_cad: null, clicks: null, impressions: null };
          const purchases = adsValid2 && purchasesEntry ? purchasesEntry : { conversions: null, value_cad: null, by_action: [] };

          const rawDay = {
            date, provisional, provisional_reason: pr, ads, purchases,
            server_matched: serverMatched, server: serverGoogle,
            shop: {
              gross: shop.gross ?? null, refunds: shop.refunds ?? null,
              qty: shop.qty ?? null, orders: shop.orders ?? null,
              online: shop.online ?? null, shop_app: shop.shop_app ?? null,
              refund_list: shop.refund_list ?? [], fetched_at: shop.fetched_at ?? null,
              source: shop._source ?? null, shop_provisional: shop.shop_provisional ?? false,
            },
            fx: resolvedFx ? { rate: resolvedFx.rate, source: resolvedFx.source } : { rate: null, source: 'missing' },
            true_profit: trueProfit,
          };

          const computedDay = computeDayFields(rawDay, cogsPct2, cfg);
          if (computedDay.server && computedDay.spend_store != null && computedDay.spend_store > 0) {
            computedDay.server_roas = Math.round((computedDay.server.net_value / computedDay.spend_store) * 10000) / 10000;
          } else { computedDay.server_roas = null; }
          days2.push(computedDay);
        }

        const finalThrough2 = [...days2].reverse().find((d) => !d.provisional)?.date || null;
        const rollups2 = buildRollups(days2, computeFrom2, toDate, finalThrough2);
        const reportDay2 = days2.find((d) => d.date === toDate);
        const trackingCfg2 = db.prepare('SELECT enabled, live FROM tracking_config WHERE store_slug = ?').get(cfg.slug);
        const reconRow2 = db.prepare('SELECT * FROM tracking_recon_daily WHERE store_slug = ? AND date = ?').get(cfg.slug, toDate);

        const flags = [];
        if (reportDay2?.provisional) flags.push('google_provisional');
        if (!hasRefundLog2) flags.push('server_refunds_incomplete');
        const cp = rollups2.d1?.ratios?.server_capture_pct ?? null;
        if (cp != null && cp < 90) flags.push('low_capture');
        if (reconRow2 && reconRow2.missing_from_tracker > 0) flags.push('shopify_orders_missing_from_tracker');
        if (!reportDay2 || reportDay2.shop?.gross == null) flags.push('shop_data_unavailable');
        if (!adsValid2) flags.push('google_unavailable');
        if (trackingCfg2 && !trackingCfg2.live) flags.push('live_uploads_off');

        storesResult.push({
          store: cfg.slug, date: toDate, currency: cfg.currency,
          revenue_net: reportDay2?.shop?.net_revenue ?? null,
          returns: reportDay2?.shop?.refunds ?? null,
          google_roas_1d: rollups2.d1?.ratios?.roas_google ?? null,
          google_roas_3d: rollups2.d3?.ratios?.roas_google ?? null,
          google_roas_7d: rollups2.d7?.ratios?.roas_google ?? null,
          google_roas_3d_settled: rollups2.d3_final?.ratios?.roas_google ?? null,
          google_roas_7d_settled: rollups2.d7_final?.ratios?.roas_google ?? null,
          server_roas_1d: rollups2.d1?.ratios?.server_roas ?? null,
          server_roas_3d: rollups2.d3?.ratios?.server_roas ?? null,
          server_roas_7d: rollups2.d7?.ratios?.server_roas ?? null,
          server_orders: rollups2.d1?.sums?.server_orders ?? null,
          google_conversions: rollups2.d1?.sums?.purchases_conversions ?? null,
          shopify_orders: reportDay2?.shop?.orders ?? null,
          capture_pct: cp,
          recon: reconRow2 ? { status: reconRow2.status, shopify: reconRow2.shopify_orders, tracker: reconRow2.tracker_orders, with_click: reconRow2.with_click, missing: reconRow2.missing_from_tracker } : null,
          flags,
        });
      } catch (err) {
        storesResult.push({ store: cfg.slug, error: String(err?.message || err).slice(0, 200) });
      }
    }

    const defaultTz = 'America/Vancouver';
    const reportDate = req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : yesterdayIn(defaultTz);
    res.json({ date: reportDate, generated_at: nowIso, stores: storesResult });
  });

  // GET /metrics/v1/:store
  app.get('/metrics/v1/:store', async (req, res) => {
    noStore(res);
    const { store } = req.params;
    const { from: qFrom, to: qTo, cogs_pct: qCogsPct, fx: qFx, nocache: qNocache } = req.query;

    // Validate store
    let cfg;
    try {
      cfg = getStoreConfig(store);
    } catch {
      return res.status(404).json({ error: `Unknown store: ${store}` });
    }

    // Validate fx mode
    const fxMode = qFx || 'daily';
    if (fxMode !== 'daily' && fxMode !== 'fixed') {
      return res.status(400).json({ error: 'fx must be "daily" or "fixed"' });
    }

    // Validate fixed fx available
    if (fxMode === 'fixed' && cfg.cadToStoreFxFallback == null) {
      return res.status(400).json({ error: `fx=fixed is not available for ${store}: cadToStoreFxFallback is null` });
    }

    // Get account
    const account = getAccount(db, store);

    // R67: keep shop tz and ads tz separate
    // shopTz = Shopify store timezone (used for shop data bucketing)
    // adsTz / tz = Google Ads account tz (used for GAQL day alignment)
    const shopTz = cfg.timezone || 'UTC';
    const adsTz = account?.ads_time_zone || shopTz || 'America/Vancouver';
    const tz = adsTz; // alias: used throughout for GAQL / provisional / server-matched bucketing

    // Default dates
    const yesterday = yesterdayIn(tz);
    const toDate = qTo || yesterday;
    const fromDate = qFrom || dateAdd(toDate, -13);

    // Validate dates
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
      return res.status(400).json({ error: 'from and to must be YYYY-MM-DD' });
    }
    if (fromDate > toDate) {
      return res.status(400).json({ error: 'from must be <= to' });
    }
    const span = daysBetween(fromDate, toDate);
    if (span > 62) {
      return res.status(400).json({ error: 'Date range exceeds 62 days' });
    }

    // Parse cogs_pct
    let cogsPct = cfg.cogsPctFallback ?? 0.33;
    if (qCogsPct != null) {
      const parsed = parseFloat(qCogsPct);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
        return res.status(400).json({ error: 'cogs_pct must be a number between 0 and 1' });
      }
      cogsPct = parsed;
    }

    const nocache = qNocache === '1' || qNocache === 'true';
    const nowIso = new Date().toISOString();

    // Validate Ads account currency/timezone
    const warnings = [];
    const sourceStatus = {};
    let adsValid = true;

    if (account) {
      if (account.ads_currency && account.ads_currency !== 'CAD') {
        warnings.push(`ads_currency_mismatch: expected CAD, got ${account.ads_currency}`);
        adsValid = false;
      }
      // R67: Do NOT set adsValid=false for tz mismatch (Bay shop=Europe/London, ads=America/Vancouver)
      // The ads tz is already correctly used for GAQL day alignment; shop tz used for Shopify reads
      if (cfg.timezone && account.ads_time_zone && account.ads_time_zone !== cfg.timezone) {
        warnings.push(`ads_timezone_note: shop_tz=${cfg.timezone}, ads_tz=${account.ads_time_zone}`);
        // Don't set adsValid = false here
      }
    }

    if (!cfg.timezone) {
      warnings.push('shop_timezone_unconfirmed');
    }

    // Internal range: always compute at least to-8…to so d7/d7_final rollups work
    const computeFrom = fromDate <= dateAdd(toDate, -8) ? fromDate : dateAdd(toDate, -8);
    // Fetch from−8 more for GAQL so 7-day rollups work for first computed day
    const internalFrom = dateAdd(computeFrom, -8);

    // ── Fetch GAQL ────────────────────────────────────────────────────────────
    let gaqlData = null;
    if (account && adsValid) {
      try {
        gaqlData = await fetchGaql(account, internalFrom, toDate, {
          nocache,
          fetchImpl: deps.fetchImpl,
        });
        if (gaqlData.warnings?.length) warnings.push(...gaqlData.warnings);
        sourceStatus.google_ads = { status: 'ok', queries: gaqlData.queryCount };
      } catch (err) {
        sourceStatus.google_ads = { status: 'error', error: err.message };
        adsValid = false;
      }
    } else if (!account) {
      sourceStatus.google_ads = { status: 'no_account' };
    } else {
      sourceStatus.google_ads = { status: 'skipped', reason: 'currency_or_tz_mismatch' };
    }

    // ── Fetch FX ──────────────────────────────────────────────────────────────
    let fxMap = new Map();
    try {
      if (fxMode === 'fixed') {
        // All days use the same fixed rate
        for (const date of dateRange(computeFrom, toDate)) {
          fxMap.set(date, { rate: cfg.cadToStoreFxFallback, source: 'config_fallback' });
        }
      } else {
        fxMap = await fetchFxRates(db, 'CAD', cfg.currency, computeFrom, toDate, { fetchImpl: deps.fetchImpl });
      }
    } catch (err) {
      warnings.push(`fx_fetch_failed: ${err.message}`);
    }

    // ── Load shop data ────────────────────────────────────────────────────────
    // R67: pass shopTz separately so live reads use the correct Shopify store timezone
    const { shopByDay, warnings: shopWarnings, source_status: shopSourceStatus } = await loadShopData(db, store, computeFrom, toDate, {
      deps: { makeGraphql: deps.makeGraphql, fetchImpl: deps.fetchImpl },
      storeCfg: { ...cfg, shopTz },
    });
    if (shopWarnings.length) warnings.push(...shopWarnings);

    // ── Load disputes BEFORE building days (needed for per-day dispute map) ──
    let disputesResult = null;
    try {
      disputesResult = await loadDisputesForStore(db, store, {
        makeGraphql: deps.makeGraphql,
        makeGraphqlWithErrors: deps.makeGraphqlWithErrors,
        fetchImpl: deps.fetchImpl,
      });
    } catch {
      // non-fatal
    }
    // Always ensure disputesResult is at least a minimal object (never null in response)
    if (!disputesResult || disputesResult.error) {
      disputesResult = disputesResult || { count: null, amounts_available: false, error: 'disputes_unavailable', list: [], missing_scope: false };
    }

    // Build per-day dispute map (by initiated_at in shop tz) — for per-day disputes field
    const disputesByDay = new Map();
    const _disputeList = disputesResult?.list || disputesResult?.disputes || [];
    if (_disputeList.length > 0) {
      for (const disp of _disputeList) {
        if (!disp.initiated_at) continue;
        const day = dayInZone(disp.initiated_at, shopTz);
        const existing = disputesByDay.get(day) || { count: 0, open_amount: 0, lost_amount: 0, fees: 0 };
        existing.count++;
        existing.fees += disp.fee ?? 0;
        const openStatuses = new Set(['UNDER_REVIEW', 'NEEDS_RESPONSE', 'CHARGE_REFUNDED']);
        const lostStatuses = new Set(['LOST', 'ACCEPTED']);
        if (openStatuses.has(disp.status)) existing.open_amount += disp.amount ?? 0;
        else if (lostStatuses.has(disp.status)) existing.lost_amount += disp.amount ?? 0;
        disputesByDay.set(day, existing);
      }
    }

    // ── Part E: Pre-compute chargeback revenue impact per day ─────────────────
    // 'revenue' mode: dispute amounts reduce net_revenue (via increased refunds).
    // 'profit' mode: handled downstream in computeDayFields (unchanged).
    const chargebackImpactByDay = new Map();
    const effectiveDisputesAffect = cfg.disputesAffect ?? 'revenue';
    if (effectiveDisputesAffect === 'revenue' && disputesResult?.amounts_available === true) {
      // Build order → total_refunded from all shopByDay.refund_list entries
      const orderRefundTotals = new Map();
      for (const [, dayData] of shopByDay) {
        for (const entry of dayData.refund_list || []) {
          if (!entry.order) continue;
          const prev = orderRefundTotals.get(entry.order) || 0;
          orderRefundTotals.set(entry.order, prev + (entry.amount || 0));
        }
      }

      for (const disp of _disputeList) {
        if (!disp.initiated_at || disp.amount == null) continue;

        const openDate = dayInZone(disp.initiated_at, shopTz);
        // R73: prefer order_refunded_amount (fetched independently of date range) over range-limited refund list
        const orderRefunded = disp.order_refunded_amount ?? orderRefundTotals.get(disp.order_name) ?? 0;
        const netSubtract = Math.max(0, disp.amount - orderRefunded);

        let subtractedOnOpen = 0;

        if (netSubtract > 0) {
          const existing = chargebackImpactByDay.get(openDate) || { revenue_subtract: 0, fees: 0, entries: [] };
          existing.revenue_subtract += netSubtract;
          existing.entries.push({
            order: disp.order_name, amount: netSubtract, type: 'chargeback',
            currency: disp.currency || null, dispute_status: disp.status, reason: disp.type || null,
          });
          chargebackImpactByDay.set(openDate, existing);
          subtractedOnOpen = netSubtract;
        }

        // Fees always go to this day's profit impact (not revenue)
        if (disp.fee > 0) {
          const existing = chargebackImpactByDay.get(openDate) || { revenue_subtract: 0, fees: 0, entries: [] };
          existing.fees += disp.fee;
          chargebackImpactByDay.set(openDate, existing);
        }

        // LOST on a refunded order: subtract remainder on finalizedOn date
        // finalized_on is a YYYY-MM-DD date in the store's timezone (Shopify Date scalar) — no conversion needed
        const isLost = disp.status === 'LOST' || disp.status === 'ACCEPTED';
        if (isLost && disp.finalized_on && orderRefunded > 0) {
          const lostDate = disp.finalized_on.length === 10 ? disp.finalized_on : dayInZone(disp.finalized_on, shopTz);
          const lostSubtract = Math.max(0, disp.amount - subtractedOnOpen);
          if (lostSubtract > 0) {
            const existing = chargebackImpactByDay.get(lostDate) || { revenue_subtract: 0, fees: 0, entries: [] };
            existing.revenue_subtract += lostSubtract;
            existing.entries.push({
              order: disp.order_name, amount: lostSubtract, type: 'chargeback_lost',
              currency: disp.currency || null, dispute_status: disp.status, reason: disp.type || null,
            });
            chargebackImpactByDay.set(lostDate, existing);
          }
        }

        // WON: add back the amount that was subtracted
        // finalized_on is a YYYY-MM-DD date in the store's timezone (Shopify Date scalar) — no conversion needed
        if (disp.status === 'WON' && disp.finalized_on && subtractedOnOpen > 0) {
          const wonDate = disp.finalized_on.length === 10 ? disp.finalized_on : dayInZone(disp.finalized_on, shopTz);
          const existing = chargebackImpactByDay.get(wonDate) || { revenue_subtract: 0, fees: 0, entries: [] };
          existing.revenue_subtract -= subtractedOnOpen; // negative = add back
          existing.entries.push({
            order: disp.order_name, amount: -subtractedOnOpen, type: 'chargeback_won',
            currency: disp.currency || null, dispute_status: disp.status, reason: disp.type || null,
          });
          chargebackImpactByDay.set(wonDate, existing);
        }
      }
    }

    // ── Load server-matched ───────────────────────────────────────────────────
    const serverMatchedByDay = loadServerMatched(db, store, computeFrom, toDate, tz);

    // ── Load server Google (click-based ROAS) ────────────────────────────────
    const serverGoogleByDay = loadServerGoogle(db, store, computeFrom, toDate, tz);

    // Check if refund log has ever been synced for this store
    const hasRefundLog = db.prepare(
      `SELECT 1 FROM tracking_recon_daily WHERE store_slug = ? LIMIT 1`,
    ).get(store);

    // ── Load true profit ──────────────────────────────────────────────────────
    const trueProfitByDay = loadTrueProfit(db, store, computeFrom, toDate);

    // ── Build per-day objects ─────────────────────────────────────────────────
    const days = [];
    const allDates = dateRange(computeFrom, toDate);

    for (const date of allDates) {
      const { provisional, reason: provisionalReason } = isProvisional(date, nowIso, tz);
      const fxEntry = fxMap.get(date) || null;
      let fxWarn = false;
      if (!fxEntry) fxWarn = true;

      // Carry forward if no FX for this date
      let resolvedFx = fxEntry;
      if (!resolvedFx) {
        // Look for most recent earlier rate
        for (let daysBack = 1; daysBack <= 30; daysBack++) {
          const earlier = dateAdd(date, -daysBack);
          const earlierFx = fxMap.get(earlier);
          if (earlierFx) {
            resolvedFx = { rate: earlierFx.rate, source: 'carry' };
            warnings.push(`fx_carry_forward:${date}`);
            break;
          }
        }
      }

      const shop = shopByDay.get(date) || { gross: null, refunds: null, qty: null, orders: null };
      const serverMatched = serverMatchedByDay.get(date) || {
        orders_paid: 0, orders_with_click: 0, value: 0, refunded_orders: 0, capture_rate_pct: 0, by_status: {},
      };
      const trueProfit = trueProfitByDay.get(date) || { available: false };

      // Ads from GAQL
      const spendEntry = gaqlData?.spendByDay.get(date);
      const purchasesEntry = gaqlData?.purchasesByDay.get(date);
      const purchasesByPdEntry = gaqlData?.purchasesByPurchaseDateByDay?.get(date) ?? null;

      const ads = adsValid && spendEntry ? {
        spend_cad: spendEntry.spend_cad,
        clicks: spendEntry.clicks,
        impressions: spendEntry.impressions,
        cpc_cad: spendEntry.clicks > 0 ? Math.round(spendEntry.spend_cad / spendEntry.clicks * 10000) / 10000 : null,
        cpc_store: null, // filled in computeDayFields
      } : {
        spend_cad: null, clicks: null, impressions: null, cpc_cad: null, cpc_store: null,
      };

      const purchases = adsValid && purchasesEntry ? purchasesEntry : {
        conversions: null, value_cad: null, by_action: [],
      };

      // Server Google data
      const serverGoogle = serverGoogleByDay.get(date) || null;

      // Per-day disputes
      const dayDisputes = disputesByDay.get(date) || null;
      const disputesAmountsAvailable = disputesResult?.amounts_available === true;

      // R71 Part E: apply chargeback revenue impact to shop refunds
      const cbImpact = chargebackImpactByDay.get(date) || null;
      let shopForDay = shop;
      if (cbImpact && cbImpact.revenue_subtract !== 0) {
        shopForDay = {
          ...shop,
          refunds: (shop.refunds ?? 0) + cbImpact.revenue_subtract,
          refund_list: [...(shop.refund_list || []), ...(cbImpact.entries || [])],
        };
      }

      const rawDay = {
        date,
        provisional,
        provisional_reason: provisionalReason,
        shop_provisional: shopForDay.shop_provisional ?? false, // R71 Part B
        ads,
        purchases,
        purchases_by_purchase_date: purchasesByPdEntry,
        server_matched: serverMatched,
        server: serverGoogle ? { ...serverGoogle } : null,
        // R71 Part B: emit all shop fields
        shop: {
          gross: shopForDay.gross ?? null,
          refunds: shopForDay.refunds ?? null,
          qty: shopForDay.qty ?? null,
          orders: shopForDay.orders ?? null,
          online: shopForDay.online ?? null,
          shop_app: shopForDay.shop_app ?? null,
          refund_list: shopForDay.refund_list ?? [],
          fetched_at: shopForDay.fetched_at ?? null,
          source: shopForDay._source ?? null,     // R71 F5: stored source
          shop_provisional: shopForDay.shop_provisional ?? false,
        },
        fx: resolvedFx ? { rate: resolvedFx.rate, source: resolvedFx.source } : { rate: null, source: 'missing' },
        true_profit: trueProfit,
        disputes: dayDisputes && disputesAmountsAvailable ? {
          count: dayDisputes.count,
          open_amount: Math.round(dayDisputes.open_amount * 100) / 100,
          lost_amount: Math.round(dayDisputes.lost_amount * 100) / 100,
          fees: Math.round(dayDisputes.fees * 100) / 100,
        } : null,
        chargeback_loss_unknown: (dayDisputes && !disputesAmountsAvailable) ? true : undefined,
        chargeback_impact: cbImpact, // R71 Part E: passed to computeDayFields
        sources: {
          ads: adsValid ? 'google_ads_gaql' : null,
          shop: shopForDay._source || (shopByDay.has(date) ? 'unknown' : null), // R71 F5
          fx: resolvedFx?.source || 'missing',
          server_matched: 'tracking_upload_queue',
          true_profit: trueProfit.available ? 'pnl_true_runs' : null,
        },
        warnings: fxWarn ? [`fx_missing:${date}`] : [],
      };

      const computedDay = computeDayFields(rawDay, cogsPct, cfg);
      // Fill cpc_store
      if (computedDay.ads.clicks > 0 && computedDay.spend_store != null) {
        computedDay.ads.cpc_store = Math.round(computedDay.spend_store / computedDay.ads.clicks * 10000) / 10000;
      }

      // server_roas per day
      if (computedDay.server && computedDay.spend_store != null && computedDay.spend_store > 0) {
        computedDay.server_roas = Math.round((computedDay.server.net_value / computedDay.spend_store) * 10000) / 10000;
      } else {
        computedDay.server_roas = null;
      }

      days.push(computedDay);
    }

    // ── Provisional / final_through ───────────────────────────────────────────
    const finalThrough = [...days].reverse().find((d) => !d.provisional)?.date || null;

    // ── Rollups (computed from all days including internal range) ─────────────
    const rollups = buildRollups(days, fromDate, toDate, finalThrough);

    // Only return days in the requested range to the client
    const requestedDays = days.filter((d) => d.date >= fromDate && d.date <= toDate);

    // Top-level ROAS shortcuts (spec: roas_3d / roas_7d = settled rollups)
    const roas3d = rollups.d3_final?.ratios?.roas_google ?? null;
    const roas7d = rollups.d7_final?.ratios?.roas_google ?? null;
    const roas3d_provisional = rollups.d3?.ratios?.roas_google ?? null;
    const roas7d_provisional = rollups.d7?.ratios?.roas_google ?? null;

    // Server ROAS (no 48h conversion lag, so anchored at `to`)
    const serverRoas1d = rollups.d1?.ratios?.server_roas ?? null;
    const serverRoas3d = rollups.d3?.ratios?.server_roas ?? null;
    const serverRoas7d = rollups.d7?.ratios?.server_roas ?? null;
    const today = dayInZone(nowIso, tz);
    const serverProvisional = toDate >= today || !hasRefundLog;

    if (!hasRefundLog) warnings.push('server_refunds_incomplete');

    // ── R68: Per-channel attribution rollups ────────────────────────────────
    let channels = null;
    try {
      const channelData = channelRollups(db, store, fromDate, toDate, tz);
      // Google spend from GAQL (sum over requested range)
      let googleSpendStore = 0;
      for (const d of days) {
        if (d.date >= fromDate && d.date <= toDate && d.spend_store != null) {
          googleSpendStore += d.spend_store;
        }
      }
      // Meta spend from cache
      const metaRows = loadMetaSpend(db, store, fromDate, toDate);
      // R78: spend_store ?? (same currency ? spend : 0); warn once when FX is missing
      const { total: metaSpendStore, missing: metaFxMissing } = sumMetaSpendStore(metaRows, cfg.currency);
      if (metaFxMissing && !warnings.includes('meta_fx_missing')) warnings.push('meta_fx_missing');
      const roas = channelRoas(channelData, googleSpendStore, metaSpendStore);
      channels = { ...channelData, roas, google_spend: Math.round(googleSpendStore * 100) / 100, meta_spend: Math.round(metaSpendStore * 100) / 100 };
    } catch { /* attribution not available — channels stays null */ }

    // ── Part D: Response honesty — source_status.shop based on requested days only ──
    {
      const requestedDates = dateRange(fromDate, toDate);
      const missingRequestedShopDates = requestedDates.filter(
        (d) => !shopByDay.has(d) || shopByDay.get(d).gross === null,
      );
      const missingLookbackDates = dateRange(computeFrom, dateAdd(fromDate, -1)).filter(
        (d) => !shopByDay.has(d),
      );
      const provisionalDays = requestedDays.filter((d) => d.shop_provisional).map((d) => d.date);
      if (missingRequestedShopDates.length > 0) {
        sourceStatus.shop = { status: 'error', missing: missingRequestedShopDates, provisional_days: provisionalDays };
      } else if (provisionalDays.length > 0) {
        sourceStatus.shop = { status: 'partial', missing: [], provisional_days: provisionalDays };
      } else {
        sourceStatus.shop = { status: 'ok', missing: [], provisional_days: provisionalDays };
      }
      if (missingLookbackDates.length > 0) {
        // Lookback gaps are informational only — not errors
        sourceStatus.shop_lookback_missing = missingLookbackDates;
      }
    }

    // F9: complete = all requested days have FX + shop ok + ads ok + no disputes error
    const complete = sourceStatus.google_ads?.status === 'ok' &&
      requestedDays.every((d) => d.fx.source !== 'missing') &&
      (sourceStatus.shop?.status === 'ok' || !sourceStatus.shop) &&
      !disputesResult?.error;

    // ── Build report (Reed quick-reference) ──────────────────────────────────
    const reportDate = toDate;
    const reportDay = requestedDays.find((d) => d.date === reportDate) || days.find((d) => d.date === reportDate);
    const trackingCfg = db.prepare('SELECT enabled, live FROM tracking_config WHERE store_slug = ?').get(store);
    const reconRow = db.prepare('SELECT * FROM tracking_recon_daily WHERE store_slug = ? AND date = ? ORDER BY created_at DESC LIMIT 1').get(store, reportDate);

    const reportFlags = [];
    if (reportDay?.provisional) reportFlags.push('google_provisional');
    if (!hasRefundLog) reportFlags.push('server_refunds_incomplete');
    const capPct = rollups.d1?.ratios?.server_capture_pct ?? null;
    if (capPct != null && capPct < 90) reportFlags.push('low_capture');
    if (reconRow && reconRow.missing_from_tracker > 0) reportFlags.push('shopify_orders_missing_from_tracker');
    if (!reportDay || reportDay.shop?.gross == null) reportFlags.push('shop_data_unavailable');
    if (sourceStatus.google_ads?.status !== 'ok') reportFlags.push('google_unavailable');
    if (trackingCfg && !trackingCfg.live) reportFlags.push('live_uploads_off');

    const report = {
      store,
      date: reportDate,
      currency: cfg.currency,
      revenue_net: reportDay?.shop?.net_revenue ?? null,
      returns: reportDay?.shop?.refunds ?? null,
      google_roas_1d: rollups.d1?.ratios?.roas_google ?? null,
      google_roas_3d: roas3d_provisional,
      google_roas_7d: roas7d_provisional,
      google_roas_3d_settled: roas3d,
      google_roas_7d_settled: roas7d,
      server_roas_1d: serverRoas1d,
      server_roas_3d: serverRoas3d,
      server_roas_7d: serverRoas7d,
      server_orders: rollups.d1?.sums?.server_orders ?? null,
      google_conversions: rollups.d1?.sums?.purchases_conversions ?? null,
      shopify_orders: reportDay?.shop?.orders ?? null,
      capture_pct: capPct,
      recon: reconRow ? {
        status: reconRow.status,
        shopify: reconRow.shopify_orders,
        tracker: reconRow.tracker_orders,
        with_click: reconRow.with_click,
        missing: reconRow.missing_from_tracker,
      } : null,
      flags: reportFlags,
    };

    // Build disputes summary for top-level field (R67/R70) — never null
    const _dList = disputesResult?.list || disputesResult?.disputes || [];
    {
      const openStatuses = new Set(['UNDER_REVIEW', 'NEEDS_RESPONSE', 'CHARGE_REFUNDED']);
      const lostStatuses = new Set(['LOST', 'ACCEPTED']);
      let openAmount = 0, lostAmount = 0, wonAmount = 0, fees = 0, totalAmount = 0;
      for (const d of _dList) {
        fees += d.fee ?? 0;
        const amt = d.amount ?? 0;
        totalAmount += amt;
        if (openStatuses.has(d.status)) openAmount += amt;
        else if (lostStatuses.has(d.status)) lostAmount += amt;
        else if (d.status === 'WON') wonAmount += amt;
      }
      if (disputesResult?.warning) warnings.push(disputesResult.warning);
    }
    // Rebuild summary from list
    const _buildDisputesSummary = () => {
      const openStatuses = new Set(['UNDER_REVIEW', 'NEEDS_RESPONSE', 'CHARGE_REFUNDED']);
      const lostStatuses = new Set(['LOST', 'ACCEPTED']);
      let openAmount = 0, lostAmount = 0, wonAmount = 0, fees = 0, totalAmount = 0;
      for (const d of _dList) {
        fees += d.fee ?? 0;
        const amt = d.amount ?? 0;
        totalAmount += amt;
        if (openStatuses.has(d.status)) openAmount += amt;
        else if (lostStatuses.has(d.status)) lostAmount += amt;
        else if (d.status === 'WON') wonAmount += amt;
      }
      const amtsAvail = disputesResult?.amounts_available ?? false;
      return {
        count: disputesResult?.count ?? (disputesResult?.error ? null : _dList.length),
        amounts_available: amtsAvail,
        amounts_source: disputesResult?.amounts_source ?? (amtsAvail ? 'shopify_payments_disputes' : 'unavailable'), // R71
        amount: Math.round(totalAmount * 100) / 100,
        open_amount: Math.round(openAmount * 100) / 100,
        lost_amount: Math.round(lostAmount * 100) / 100,
        won_amount: Math.round(wonAmount * 100) / 100,
        fees: Math.round(fees * 100) / 100,
        missing_scope: disputesResult?.missing_scope || false,
        ...(disputesResult?.error ? { error: disputesResult.error } : {}),
        list: _dList,
      };
    };
    const disputesSummary = _buildDisputesSummary();

    res.json({
      store,
      store_currency: cfg.currency,
      ads_currency: account?.ads_currency || 'CAD',
      timezone: tz,
      shop_day_tz: shopTz,   // R67: explicit shop timezone
      ads_day_tz: adsTz,     // R67: explicit ads timezone
      from: fromDate,
      to: toDate,
      generated_at: nowIso,
      basis: 'Google click date; shop net is Online Store only (Shop channel excluded); refunds by refund date; Google value in CAD',
      source_status: sourceStatus,
      complete,
      final_through: finalThrough,
      roas_3d: roas3d,
      roas_7d: roas7d,
      roas_3d_provisional: roas3d_provisional,
      roas_7d_provisional: roas7d_provisional,
      server_roas_1d: serverRoas1d,
      server_roas_3d: serverRoas3d,
      server_roas_7d: serverRoas7d,
      server_provisional: serverProvisional,
      disputes: disputesSummary,  // R67: chargebacks/disputes field
      channels,  // R68: per-channel attribution rollups
      report,
      days: requestedDays,
      rollups,
      totals: rollups.range,
      warnings: [...new Set(warnings)],
    });
  });

}
