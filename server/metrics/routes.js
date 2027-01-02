// Metrics API — read-only, auth-gated, no Shopify writes.
// Mounted at app level (not inside the /api admin router):
//   mountMetrics(app, db, deps)
// Endpoints:
//   GET /metrics/v1/stores
//   GET /metrics/v1/:store?from=&to=&cogs_pct=&fx=&nocache=&tz=
// Days: shop data by the SHOP's day and ads by the Ads account's day, as always, unless the
// caller passes tz (an IANA zone, or 'reporting' for the desk's one clock): then everything
// sits on that zone's days.
import { keysMatch } from '../crypto.js';
import { getStores, getStoreConfig } from '../pnl/config.js';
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
import { buildStoreDays, dateAdd, daysBetween, dateRange, isProvisional, zonedMidnightToUtc } from './storeDays.js';
import { buildWidgetPayload } from './snapshots.js';
import { loadClockShopData, loadClockSpend } from './clockDays.js';
import { getReportingTz, isValidTz, sameDay } from '../lib/reportingDay.js';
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

/** ?tz= → null (the default days), a zone, or undefined when it is not a zone. */
function clockParam(db, value) {
  const v = String(value ?? '').trim();
  if (!v) return null;
  if (v === 'reporting') return getReportingTz(db);
  return isValidTz(v) ? v : undefined;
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

  // GET /metrics/v1/widget — R92 phone-widget feed (<2 KB, SQLite snapshot only, no external calls)
  app.get('/metrics/v1/widget', (req, res) => {
    noStore(res);
    try {
      const active = req.query?.active_only === '1' || req.query?.active_only === 'true';
      const nowIso = typeof deps.nowIso === 'function' ? deps.nowIso() : (deps.nowIso || new Date().toISOString());
      res.json(buildWidgetPayload(db, { activeOnly: active, nowIso }));
    } catch (err) {
      res.status(500).json({ error: String(err?.message || err).slice(0, 200) });
    }
  });

  // GET /metrics/v1/media-buyer — same payload as the MCP media_buyer_snapshot tool
  // (SQLite only, zero external calls). For any AI media buyer that speaks HTTP.
  app.get('/metrics/v1/media-buyer', async (req, res) => {
    noStore(res);
    try {
      const { mediaBuyerSnapshot } = await import('../ads/mediaBuyer.js');
      const q = req.query || {};
      const flag = (v) => (v == null ? undefined : !(v === '0' || v === 'false'));
      const ids = q.product_ids ? String(q.product_ids).split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const nowIso = typeof deps.nowIso === 'function' ? deps.nowIso() : (deps.nowIso || new Date().toISOString());
      res.json(await mediaBuyerSnapshot(db, {
        store: q.store || undefined,
        days: q.days ? Number(q.days) : undefined,
        to: /^\d{4}-\d{2}-\d{2}$/.test(String(q.to || '')) ? q.to : undefined,
        limit: q.limit ? Number(q.limit) : undefined,
        min_spend: q.min_spend ? Number(q.min_spend) : undefined,
        product_ids: ids,
        active_only: flag(q.active_only),
        daily: flag(q.daily),
        images: flag(q.images),
        nowIso,
      }));
    } catch (err) {
      res.status(/Unknown store/.test(err?.message || '') ? 404 : 500).json({ error: String(err?.message || err).slice(0, 200) });
    }
  });

  // GET /metrics/v1/stores
  app.get('/metrics/v1/stores', (req, res) => {
    noStore(res);
    try {
      const stores = listMetricStores(getStores(db), db);
      res.json(stores);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /metrics/v1/report — declared BEFORE /:store to avoid being caught by the param route
  app.get('/metrics/v1/report', async (req, res) => {
    noStore(res);
    const nowIso = new Date().toISOString();
    const clockTz = clockParam(db, req.query.tz);
    if (clockTz === undefined) return res.status(400).json({ error: 'tz must be an IANA time zone or "reporting"' });
    const storesResult = [];

    for (const cfg of getStores(db)) {
      try {
        const account = getAccount(db, cfg.slug);
        const adsTz = account?.ads_time_zone || cfg.timezone || 'America/Vancouver';
        const tz = clockTz || adsTz;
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

        const shopOpts2 = { deps: { makeGraphql: deps.makeGraphql, fetchImpl: deps.fetchImpl }, storeCfg: cfg };
        const { shopByDay: shopByDay2 } = clockTz
          ? await loadClockShopData(db, cfg.slug, computeFrom2, toDate, clockTz, { ...shopOpts2, nowIso })
          : await loadShopData(db, cfg.slug, computeFrom2, toDate, shopOpts2);
        const moved2 = clockTz ? loadClockSpend(db, cfg.slug, { tz: clockTz, adsTz, shopTz: cfg.timezone || 'UTC', from: computeFrom2, to: toDate, currency: account?.ads_currency }) : new Map();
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
          const trueProfit = (!clockTz || sameDay(date, clockTz, cfg.timezone || 'UTC') ? tp2.get(date) : null) || { available: false };
          const spendEntry = moved2.has(date) && gaqlData2 ? { impressions: 0, ...(gaqlData2.spendByDay.get(date) || {}), ...moved2.get(date) } : gaqlData2?.spendByDay.get(date);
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

    const defaultTz = clockTz || 'America/Vancouver';
    const reportDate = req.query.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : yesterdayIn(defaultTz);
    res.json({ date: reportDate, generated_at: nowIso, ...(clockTz ? { tz: clockTz } : {}), stores: storesResult });
  });

  // GET /metrics/v1/:store
  app.get('/metrics/v1/:store', async (req, res) => {
    noStore(res);
    const { store } = req.params;
    const { from: qFrom, to: qTo, cogs_pct: qCogsPct, fx: qFx, nocache: qNocache } = req.query;

    // Validate store
    let cfg;
    try {
      cfg = getStoreConfig(store, db);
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
    const clockTz = clockParam(db, req.query.tz);
    if (clockTz === undefined) return res.status(400).json({ error: 'tz must be an IANA time zone or "reporting"' });
    const tz = clockTz || adsTz; // used throughout for provisional / server-matched bucketing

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

    const {
      computeFrom, days, requestedDays, rollups, finalThrough, shopByDay, disputesResult,
      hasRefundLog, serverProvisional, warnings, sourceStatus,
    } = await buildStoreDays(db, cfg, { from: fromDate, to: toDate, cogsPct, fxMode, nocache, nowIso, deps, clockTz });

    // Google spend moves to another zone from saved hourly reads. Where a day has none, the
    // spend is still on the Ads account's day: say so instead of naming the wrong zone.
    let adsDayTz = adsTz;
    if (clockTz) {
      const moved = loadClockSpend(db, cfg.slug, { tz: clockTz, adsTz, shopTz, from: fromDate, to: toDate, currency: account?.ads_currency });
      if (dateRange(fromDate, toDate).every((d) => sameDay(d, clockTz, adsTz) || moved.has(d))) adsDayTz = clockTz;
      else warnings.push('ads_spend_on_ads_account_day');
    }

    // Top-level ROAS shortcuts (spec: roas_3d / roas_7d = settled rollups)
    const roas3d = rollups.d3_final?.ratios?.roas_google ?? null;
    const roas7d = rollups.d7_final?.ratios?.roas_google ?? null;
    const roas3d_provisional = rollups.d3?.ratios?.roas_google ?? null;
    const roas7d_provisional = rollups.d7?.ratios?.roas_google ?? null;

    // Server ROAS (no 48h conversion lag, so anchored at `to`)
    const serverRoas1d = rollups.d1?.ratios?.server_roas ?? null;
    const serverRoas3d = rollups.d3?.ratios?.server_roas ?? null;
    const serverRoas7d = rollups.d7?.ratios?.server_roas ?? null;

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
      shop_day_tz: clockTz || shopTz,   // R67: the days shop data is on
      ads_day_tz: adsDayTz,     // R67: the days ads data is on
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
