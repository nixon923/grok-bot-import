// Metrics API — read-only, auth-gated, no Shopify writes.
// Mounted at app level (not inside the /api admin router):
//   mountMetrics(app, db, deps)
// Endpoints:
//   GET /metrics/v1/stores
//   GET /metrics/v1/:store?from=&to=&cogs_pct=&fx=&nocache=
import { keysMatch } from '../crypto.js';
import { PNL_STORES, getStoreConfig } from '../pnl/config.js';
import { getAccount, yesterdayIn } from '../ads/sync.js';
import { dayInZone } from '../ads/shopify.js';
import {
  fetchGaql,
  fetchFxRates,
  loadShopData,
  loadServerMatched,
  loadServerGoogle,
  loadTrueProfit,
  listMetricStores,
} from './sources.js';
import { computeDayFields, buildRollups } from './compute.js';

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
    const tz = account?.ads_time_zone || cfg.timezone || 'America/Vancouver';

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
      if (cfg.timezone && account.ads_time_zone && account.ads_time_zone !== cfg.timezone) {
        warnings.push(`ads_timezone_mismatch: expected ${cfg.timezone}, got ${account.ads_time_zone}`);
        adsValid = false;
      }
    }

    if (!cfg.timezone) {
      warnings.push('shop_timezone_unconfirmed');
    }

    // Internal range: fetch from−8 days for GAQL so 7-day rollups work for first requested day
    const internalFrom = dateAdd(fromDate, -8);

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
        for (const date of dateRange(fromDate, toDate)) {
          fxMap.set(date, { rate: cfg.cadToStoreFxFallback, source: 'config_fallback' });
        }
      } else {
        fxMap = await fetchFxRates(db, 'CAD', cfg.currency, fromDate, toDate, { fetchImpl: deps.fetchImpl });
      }
    } catch (err) {
      warnings.push(`fx_fetch_failed: ${err.message}`);
    }

    // ── Load shop data ────────────────────────────────────────────────────────
    const { shopByDay, warnings: shopWarnings, source_status: shopSourceStatus } = await loadShopData(db, store, fromDate, toDate, {
      deps: { makeGraphql: deps.makeGraphql, fetchImpl: deps.fetchImpl },
      storeCfg: cfg,
    });
    if (shopWarnings.length) warnings.push(...shopWarnings);
    if (shopSourceStatus) sourceStatus.shop = shopSourceStatus;

    // ── Load server-matched ───────────────────────────────────────────────────
    const serverMatchedByDay = loadServerMatched(db, store, fromDate, toDate, tz);

    // ── Load server Google (click-based ROAS) ────────────────────────────────
    const serverGoogleByDay = loadServerGoogle(db, store, fromDate, toDate, tz);

    // Check if refund log has ever been synced for this store
    const hasRefundLog = db.prepare(
      `SELECT 1 FROM tracking_recon_daily WHERE store_slug = ? LIMIT 1`,
    ).get(store);

    // ── Load true profit ──────────────────────────────────────────────────────
    const trueProfitByDay = loadTrueProfit(db, store, fromDate, toDate);

    // ── Build per-day objects ─────────────────────────────────────────────────
    const days = [];
    const allDates = dateRange(fromDate, toDate);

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

      const rawDay = {
        date,
        provisional,
        provisional_reason: provisionalReason,
        ads,
        purchases,
        purchases_by_purchase_date: purchasesByPdEntry,
        server_matched: serverMatched,
        server: serverGoogle ? { ...serverGoogle } : null,
        shop: { gross: shop.gross ?? null, refunds: shop.refunds ?? null, qty: shop.qty ?? null, orders: shop.orders ?? null },
        fx: resolvedFx ? { rate: resolvedFx.rate, source: resolvedFx.source } : { rate: null, source: 'missing' },
        true_profit: trueProfit,
        sources: {
          ads: adsValid ? 'google_ads_gaql' : null,
          shop: shop._source || (shopByDay.has(date) ? 'unknown' : null),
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

    // ── Rollups ───────────────────────────────────────────────────────────────
    const rollups = buildRollups(days, fromDate, toDate, finalThrough);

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

    const complete = !warnings.some((w) => typeof w === 'string' && w.includes('shop_data_from_ads_sync')) &&
      sourceStatus.google_ads?.status === 'ok' &&
      days.every((d) => d.fx.source !== 'missing');

    res.json({
      store,
      store_currency: cfg.currency,
      ads_currency: account?.ads_currency || 'CAD',
      timezone: tz,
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
      days,
      rollups,
      totals: rollups.range,
      warnings: [...new Set(warnings)],
    });
  });
}
