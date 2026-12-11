// Data fetchers for the metrics API.
// All reads are offline-safe with injected fakes; no Shopify writes.
import { searchGaql } from '../ads/composio.js';
import { ensureFx, getRates } from '../ads/fx.js';
import { dayInZone } from '../ads/shopify.js';

// ── GAQL in-memory cache ──────────────────────────────────────────────────────

const gaqlCache = new Map();

function gaqlCacheKey(slug, from, to) {
  return `${slug}::${from}::${to}`;
}

function gaqlCacheClear(slug, from, to) {
  gaqlCache.delete(gaqlCacheKey(slug, from, to));
}

export { gaqlCacheClear };

const METRICS_CACHE_SECONDS = Number(process.env.METRICS_CACHE_SECONDS) || 300;

function gaqlCacheGet(slug, from, to) {
  const key = gaqlCacheKey(slug, from, to);
  const entry = gaqlCache.get(key);
  if (!entry) return null;
  const age = (Date.now() - entry.ts) / 1000;
  if (age > METRICS_CACHE_SECONDS) {
    gaqlCache.delete(key);
    return null;
  }
  return entry.data;
}

function gaqlCacheSet(slug, from, to, data) {
  gaqlCache.set(gaqlCacheKey(slug, from, to), { ts: Date.now(), data });
}

// ── Google Ads GAQL fetchers ──────────────────────────────────────────────────

/**
 * Fetch all three GAQL queries for a date range.
 * Returns { spendByDay, purchasesByDay, purchasesByPurchaseDateByDay, warnings, queryCount }
 *
 * @param {object} account  - ads_accounts row
 * @param {string} from     - 'YYYY-MM-DD' (internal start, may be from−8)
 * @param {string} to       - 'YYYY-MM-DD'
 * @param {object} opts
 * @param {boolean} [opts.nocache]
 * @param {Function} [opts.fetchImpl]
 */
export async function fetchGaql(account, from, to, opts = {}) {
  const { nocache = false, fetchImpl = fetch } = opts;
  const slug = account.store_slug;

  if (!nocache) {
    const cached = gaqlCacheGet(slug, from, to);
    if (cached) return { ...cached, fromCache: true };
  }

  const warnings = [];
  let queryCount = 0;

  // ── Query 1: spend/clicks/impressions ─────────────────────────────────────
  const q1 = `SELECT segments.date, metrics.cost_micros, metrics.clicks, metrics.impressions ` +
    `FROM customer WHERE segments.date BETWEEN '${from}' AND '${to}'`;

  let q1Rows = [];
  try {
    q1Rows = await searchGaql(q1, account, fetchImpl);
    queryCount++;
  } catch (err) {
    throw Object.assign(new Error(`Google Ads query 1 failed: ${err.message}`), { code: 'ADS_QUERY_FAILED', cause: err });
  }

  // ── Query 2: purchases by action name/category ────────────────────────────
  const q2 = `SELECT segments.date, segments.conversion_action_name, segments.conversion_action_category, ` +
    `metrics.conversions, metrics.conversions_value, metrics.all_conversions, metrics.all_conversions_value ` +
    `FROM customer WHERE segments.date BETWEEN '${from}' AND '${to}'`;

  let q2Rows = [];
  try {
    q2Rows = await searchGaql(q2, account, fetchImpl);
    queryCount++;
  } catch (err) {
    throw Object.assign(new Error(`Google Ads query 2 failed: ${err.message}`), { code: 'ADS_QUERY_FAILED', cause: err });
  }

  // ── Query 3: conversions by purchase date (optional) ─────────────────────
  const q3 = `SELECT segments.date, metrics.conversions_by_conversion_date, ` +
    `metrics.conversions_value_by_conversion_date ` +
    `FROM customer WHERE segments.date BETWEEN '${from}' AND '${to}'`;

  let q3Rows = null;
  try {
    q3Rows = await searchGaql(q3, account, fetchImpl);
    queryCount++;
  } catch (err) {
    warnings.push('purchase_date_metrics_unavailable');
    q3Rows = null;
  }

  // ── Parse Q1 → spendByDay ─────────────────────────────────────────────────
  const spendByDay = new Map();
  for (const row of q1Rows) {
    const seg = row.segments || {};
    const met = row.metrics || {};
    const date = String(seg.date || seg.segments_date || '');
    if (!date) continue;
    const existing = spendByDay.get(date) || { spend_cad: 0, clicks: 0, impressions: 0 };
    const costMicros = Number(met.costMicros ?? met.cost_micros ?? 0) || 0;
    existing.spend_cad += costMicros / 1e6;
    existing.clicks += Number(met.clicks ?? 0) || 0;
    existing.impressions += Number(met.impressions ?? 0) || 0;
    spendByDay.set(date, existing);
  }
  // Round
  for (const [date, v] of spendByDay) {
    spendByDay.set(date, {
      spend_cad: Math.round(v.spend_cad * 100) / 100,
      clicks: v.clicks,
      impressions: v.impressions,
    });
  }

  // ── Parse Q2 → purchasesByDay ─────────────────────────────────────────────
  // Keep only PURCHASE category rows for primary conversions.
  // by_action includes all actions (using all_conversions).
  const purchasesByDay = new Map();
  for (const row of q2Rows) {
    const seg = row.segments || {};
    const met = row.metrics || {};
    const date = String(seg.date || seg.segments_date || '');
    if (!date) continue;
    const category = String(seg.conversionActionCategory ?? seg.conversion_action_category ?? '').toUpperCase();
    const name = String(seg.conversionActionName ?? seg.conversion_action_name ?? '');
    const conv = Number(met.conversions ?? 0) || 0;
    const valueCad = Number(met.conversionsValue ?? met.conversions_value ?? 0) || 0;
    const allConv = Number(met.allConversions ?? met.all_conversions ?? 0) || 0;
    const allValueCad = Number(met.allConversionsValue ?? met.all_conversions_value ?? 0) || 0;

    const existing = purchasesByDay.get(date) || { conversions: 0, value_cad: 0, by_action: [] };

    // Only PURCHASE category counts toward primary conversions totals
    if (category === 'PURCHASE') {
      existing.conversions += conv;
      existing.value_cad += valueCad;
    }

    // All actions go in by_action
    const actionIdx = existing.by_action.findIndex((a) => a.name === name);
    if (actionIdx >= 0) {
      existing.by_action[actionIdx].conversions += conv;
      existing.by_action[actionIdx].value_cad += valueCad;
      existing.by_action[actionIdx].all_conversions += allConv;
      existing.by_action[actionIdx].all_value_cad += allValueCad;
    } else {
      existing.by_action.push({ name, category, conversions: conv, value_cad: valueCad, all_conversions: allConv, all_value_cad: allValueCad });
    }

    purchasesByDay.set(date, existing);
  }
  // Round
  for (const [date, v] of purchasesByDay) {
    purchasesByDay.set(date, {
      conversions: Math.round(v.conversions * 100) / 100,
      value_cad: Math.round(v.value_cad * 100) / 100,
      by_action: v.by_action.map((a) => ({
        ...a,
        conversions: Math.round(a.conversions * 100) / 100,
        value_cad: Math.round(a.value_cad * 100) / 100,
        all_conversions: Math.round(a.all_conversions * 100) / 100,
        all_value_cad: Math.round(a.all_value_cad * 100) / 100,
      })),
    });
  }

  // ── Parse Q3 → purchasesByPurchaseDateByDay ───────────────────────────────
  let purchasesByPurchaseDateByDay = null;
  if (q3Rows != null) {
    purchasesByPurchaseDateByDay = new Map();
    for (const row of q3Rows) {
      const seg = row.segments || {};
      const met = row.metrics || {};
      const date = String(seg.date || seg.segments_date || '');
      if (!date) continue;
      const existing = purchasesByPurchaseDateByDay.get(date) || { conversions: 0, value_cad: 0 };
      existing.conversions += Number(met.conversionsByConversionDate ?? met.conversions_by_conversion_date ?? 0) || 0;
      existing.value_cad += Number(met.conversionsValueByConversionDate ?? met.conversions_value_by_conversion_date ?? 0) || 0;
      purchasesByPurchaseDateByDay.set(date, existing);
    }
    for (const [date, v] of purchasesByPurchaseDateByDay) {
      purchasesByPurchaseDateByDay.set(date, {
        conversions: Math.round(v.conversions * 100) / 100,
        value_cad: Math.round(v.value_cad * 100) / 100,
      });
    }
  }

  const result = { spendByDay, purchasesByDay, purchasesByPurchaseDateByDay, warnings, queryCount };
  if (!nocache) {
    gaqlCacheSet(slug, from, to, result);
  }
  return result;
}

// ── FX fetcher ────────────────────────────────────────────────────────────────

/**
 * Fetch FX rates for a date range, filling gaps from fx_daily.
 * Returns Map<date, { rate, source }> for base→quote.
 */
export async function fetchFxRates(db, base, quote, from, to, opts = {}) {
  const { fetchImpl = fetch } = opts;

  if (base === quote) {
    const map = new Map();
    const cursor = new Date(`${from}T00:00:00Z`);
    const end = new Date(`${to}T00:00:00Z`);
    while (cursor <= end) {
      const d = cursor.toISOString().slice(0, 10);
      map.set(d, { rate: 1, source: 'same_currency' });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return map;
  }

  // Try to fill any missing days via ensureFx
  try {
    await ensureFx(db, { from, to, base, quote, fetchImpl });
  } catch {
    // Best-effort; carry-forward handles gaps below
  }

  const rows = getRates(db, base, quote, from, to);
  const map = new Map();
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  let lastRate = null;
  let lastSource = 'carry';

  while (cursor <= end) {
    const d = cursor.toISOString().slice(0, 10);
    if (rows.has(d)) {
      lastRate = rows.get(d);
      lastSource = 'ecb';
      map.set(d, { rate: lastRate, source: 'ecb' });
    } else if (lastRate != null) {
      map.set(d, { rate: lastRate, source: 'carry' });
    }
    // else: no rate at all — will be missing from map
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  return map;
}

// ── Shop data from pnl_runs → metrics_shop_daily cache → live Admin API ───────

/**
 * Load shop revenue data for a range of dates.
 * Source priority per day:
 *   (a) pnl_runs ok row (ShopifyQL, Online Store only)
 *   (b) metrics_shop_daily cache (re-read when fetched_at > 1h for days within 8 of now)
 *   (c) live Admin API read (fetchDayRevenueAdmin) — real-time, no ShopifyQL lag, max 8/request
 *   (d) null (shop_data_unavailable) — ads_shop_daily fallback removed (R67: had channel bugs)
 *
 * R67 fixes:
 *   - gross = onlineNet + onlineReturns (before returns), so net = gross - refunds = onlineNet ✓
 *   - refunds = onlineReturns (Online Store only, NOT all channels)
 *   - live read uses Admin API (fetchDayRevenueAdmin) for real-time data
 *   - cap increased from 3 to 8 live reads per request
 *
 * Returns { shopByDay: Map<date, {gross, refunds, qty, orders}>, warnings, source_status }
 * gross = onlineNet + onlineReturns (Online Store, before returns)
 * refunds = onlineReturns (Online Store refund date bucketed)
 * qty = onlineOrders
 * orders = onlineOrders
 */
export async function loadShopData(db, slug, from, to, { deps = {}, storeCfg = null } = {}) {
  const warnings = [];
  const shopByDay = new Map();
  let sourceStatus = null;

  // (a) pnl_runs first (ShopifyQL, Online Store only, cancelled excluded)
  // R67: select finished_at for provisional detection
  const pnlRows = db.prepare(
    `SELECT date, row_json, finished_at FROM pnl_runs WHERE store = ? AND date >= ? AND date <= ? AND status = 'ok' ORDER BY date`,
  ).all(slug, from, to);

  const pnlDates = new Set();
  for (const row of pnlRows) {
    try {
      const r = JSON.parse(row.row_json);
      // R70 fix (F4): skip legacy rows without channel-split onlineReturns
      // (r.returns includes shop channel — wrong for online-only net)
      if (r.onlineReturns == null) {
        // Legacy row without channel-split refunds — skip, let shopDay handle it
        continue;
      }
      // R67 fix: gross = onlineNet + onlineReturns (before returns), so net = onlineNet ✓
      const columnCRev = r.columnCRev ?? 0;
      const metaRev = r.metaRevShopify ?? 0;
      const onlineReturns = r.onlineReturns; // R70: no r.returns fallback (F4)
      const gross = columnCRev + metaRev + onlineReturns;
      const refunds = onlineReturns;
      const qty = r.onlineOrders ?? 0;
      const orders = r.onlineOrders ?? 0;
      shopByDay.set(row.date, {
        gross, refunds, qty, orders, _source: 'pnl_runs',
        shop_provisional: Boolean(r.shop_provisional),
        fetched_at: row.finished_at || null,
      });
      pnlDates.add(row.date);
    } catch {
      // skip malformed row
    }
  }

  // Find dates missing from pnl_runs
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  const missingFromPnl = [];
  while (cursor <= end) {
    const d = cursor.toISOString().slice(0, 10);
    if (!pnlDates.has(d)) missingFromPnl.push(d);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  if (missingFromPnl.length === 0) return { shopByDay, warnings, source_status: sourceStatus };

  // (b) metrics_shop_daily cache check
  const nowMs = Date.now();
  const eightDaysAgo = new Date(nowMs - 8 * 86400000).toISOString().slice(0, 10);
  const ONE_HOUR_MS = 3600000;
  const needLiveRead = []; // dates that need a fresh Shopify read
  const stillMissing = []; // dates not covered by cache

  for (const date of missingFromPnl) {
    // R67: also read online_gross from cache
    const cached = db.prepare(
      `SELECT online_net, online_gross, returns, orders, source, fetched_at FROM metrics_shop_daily WHERE store_slug = ? AND date = ?`,
    ).get(slug, date);

    if (cached) {
      const isRecent = date > eightDaysAgo; // recent day — may need refresh
      const fetchedAge = cached.fetched_at ? nowMs - new Date(cached.fetched_at).getTime() : Infinity;
      if (isRecent && fetchedAge > ONE_HOUR_MS) {
        needLiveRead.push(date);
      } else {
        // R67 fix: reconstruct gross = onlineNet + returns (online_gross preferred if stored)
        const onlineNet = cached.online_net ?? 0;
        const returns = cached.returns ?? 0;
        const onlineGross = cached.online_gross ?? (onlineNet + returns);
        shopByDay.set(date, {
          gross: onlineGross,
          refunds: returns,
          qty: cached.orders ?? 0,
          orders: cached.orders ?? 0,
          _source: 'metrics_shop_daily',
          fetched_at: cached.fetched_at || null,
        });
      }
    } else {
      needLiveRead.push(date);
    }
  }

  // (c) live Admin API reads — R67: increased cap from 3 to 8
  let liveReads = 0;
  const liveReadMissing = [];
  if (needLiveRead.length > 0 && deps.makeGraphql) {
    // Sort so we read the most recent days first
    needLiveRead.sort((a, b) => b.localeCompare(a));
    for (const date of needLiveRead) {
      if (liveReads >= 8) {
        liveReadMissing.push(date);
        continue;
      }
      try {
        const { getStore: getStoreFn } = await import('../db.js');
        const storeRow = getStoreFn(db, slug);
        if (!storeRow) throw new Error('Store not connected');
        const graphql = deps.makeGraphql(db, storeRow, { fetchImpl: deps.fetchImpl });
        // R67: use shopTz from storeCfg (cfg.timezone = shop tz, separate from ads tz)
        const shopTz = storeCfg?.shopTz || storeCfg?.timezone || storeRow?.timezone || 'UTC';
        // R67: use Admin API (real-time) instead of fetchDayRevenue (ShopifyQL, lags ~1h)
        const { fetchDayRevenueAdmin } = await import('../pnl/shopify.js');
        const rev = await fetchDayRevenueAdmin(graphql, date, shopTz);

        // R67 fix: gross = onlineNet + onlineReturns (before returns); net = gross - refunds = onlineNet ✓
        const onlineReturns = rev.onlineReturns ?? 0;
        const gross = (rev.onlineNet ?? 0) + onlineReturns;
        const refunds = onlineReturns;
        const orders = rev.onlineOrders ?? 0;

        // Cache it — store both online_net and online_gross
        const fetchedAt = new Date().toISOString();
        db.prepare(
          `INSERT OR REPLACE INTO metrics_shop_daily (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at)
           VALUES (?, ?, ?, ?, ?, ?, 'shopify_admin_live', ?)`,
        ).run(slug, date, rev.onlineNet, rev.onlineGross, refunds, orders, fetchedAt);

        shopByDay.set(date, {
          gross, refunds, qty: orders, orders,
          _source: 'shopify_admin_live',
          fetched_at: fetchedAt,
        });
        liveReads++;
      } catch (err) {
        // Live read failed — this date gets no data (shop_data_unavailable)
        liveReadMissing.push(date);
        const errMsg = String(err?.message || err).slice(0, 100);
        if (!warnings.includes('shop_live_read_failed')) warnings.push('shop_live_read_failed');
        sourceStatus = { status: 'error', error: errMsg };
      }
    }
  } else {
    liveReadMissing.push(...needLiveRead);
  }

  if (liveReadMissing.length > 0 && liveReads >= 8) {
    sourceStatus = { status: 'partial', missing: liveReadMissing };
  }

  // (d) R67: NO ads_shop_daily fallback for revenue (had channel bugs — Shop included, refunds wrong)
  // Dates still missing → shop_data_unavailable
  const stillMissingDates = liveReadMissing.filter((d) => !shopByDay.has(d));
  if (stillMissingDates.length > 0) {
    if (!sourceStatus) {
      sourceStatus = { status: 'error', error: 'Shopify data unavailable', missing: stillMissingDates };
    }
    if (!warnings.includes('shop_data_unavailable')) warnings.push('shop_data_unavailable');
  }

  return { shopByDay, warnings, source_status: sourceStatus };
}

// ── Server-matched orders (tracking_upload_queue) ─────────────────────────────

/**
 * Load server-matched order data bucketed by day in the ads timezone.
 * B1 fix: only count event_type='conversion' rows (not restatements).
 * B2 fix: widen SQL window by ±1 day, then filter in JS by dayInZone(order_created_at, adsTz).
 * Returns Map<date, { orders_paid, orders_with_click, value, refunded_orders, capture_rate_pct, by_status }>
 */
export function loadServerMatched(db, slug, from, to, timezone) {
  const adsTz = timezone || 'UTC';

  // B2 fix: widen SQL window by ±1 day to catch evening orders
  const wideBefore = new Date(new Date(`${from}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
  const wideAfter = new Date(new Date(`${to}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);

  // B1 fix: only fetch conversion rows (not restatement — those double-count orders)
  const rows = db.prepare(
    `SELECT value, currency, click_id, click_id_type, status, order_id, order_created_at, conversion_time
     FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'conversion'
     AND date(COALESCE(order_created_at, conversion_time)) >= ? AND date(COALESCE(order_created_at, conversion_time)) <= ?`,
  ).all(slug, wideBefore, wideAfter);

  // Also fetch retractions to cancel out
  const retractions = db.prepare(
    `SELECT order_id FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'retraction'`,
  ).all(slug);
  const retractedOrderIds = new Set(retractions.map((r) => r.order_id));

  // Build per-day map
  const byDay = new Map();

  for (const row of rows) {
    // Skip retracted orders
    if (retractedOrderIds.has(row.order_id)) continue;

    // B2 fix: bucket by order day in ads timezone (prefer order_created_at)
    const ts = row.order_created_at || row.conversion_time;
    if (!ts) continue;
    const date = dayInZone(ts, adsTz);

    if (date < from || date > to) continue;

    const existing = byDay.get(date) || {
      orders_paid: 0,
      orders_with_click: 0,
      value: 0,
      refunded_orders: 0,
      by_status: {},
    };

    const val = parseFloat(row.value ?? 0) || 0;
    existing.orders_paid++;
    existing.value += val;
    if (row.click_id && row.click_id !== '') existing.orders_with_click++;

    const status = row.status || 'unknown';
    existing.by_status[status] = (existing.by_status[status] || 0) + 1;

    byDay.set(date, existing);
  }

  // Compute capture_rate_pct
  for (const [date, v] of byDay) {
    const captureRate = v.orders_paid > 0 ? Math.round((v.orders_with_click / v.orders_paid) * 10000) / 100 : 0;
    byDay.set(date, { ...v, value: Math.round(v.value * 100) / 100, capture_rate_pct: captureRate });
  }

  return byDay;
}

// ── Server Google ROAS — click-based value from tracker ──────────────────────

/**
 * server_value for a day = Σ value of conversion rows with click_id != ''
 * bucketed by order day in ads tz, minus Σ refund-log amount bucketed by refund day.
 * server_orders = count of those orders.
 * server_roas = server_value / spend_store.
 *
 * Returns Map<date, { orders, value, refunds, net_value, orders_by_status, with_click,
 *   paid_likely, paid_likely_with_click, capture_pct, email_only_uploaded }>
 */
export function loadServerGoogle(db, slug, from, to, timezone) {
  const adsTz = timezone || 'UTC';
  const wideBefore = new Date(new Date(`${from}T00:00:00Z`).getTime() - 86400000).toISOString().slice(0, 10);
  const wideAfter = new Date(new Date(`${to}T00:00:00Z`).getTime() + 86400000).toISOString().slice(0, 10);

  // All conversion rows (any status — our measurement, not just uploaded)
  const rows = db.prepare(
    `SELECT value, click_id, click_source, status, order_id, order_created_at, conversion_time, paid_likely
     FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'conversion'
     AND date(COALESCE(order_created_at, conversion_time)) >= ? AND date(COALESCE(order_created_at, conversion_time)) <= ?`,
  ).all(slug, wideBefore, wideAfter);

  const retractedIds = new Set(
    db.prepare(`SELECT order_id FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'retraction'`).all(slug).map((r) => r.order_id),
  );

  const byDay = new Map();

  for (const row of rows) {
    if (retractedIds.has(row.order_id)) continue;
    const ts = row.order_created_at || row.conversion_time;
    if (!ts) continue;
    const date = dayInZone(ts, adsTz);
    if (date < from || date > to) continue;

    const existing = byDay.get(date) || {
      orders: 0, value: 0, refunds: 0, net_value: 0,
      orders_by_status: {}, with_click: 0,
      paid_likely: 0, paid_likely_with_click: 0,
      email_only_uploaded: 0,
    };

    const hasClick = row.click_id && row.click_id !== '';
    const isEmailOnly = row.click_source === 'email_only';
    const val = parseFloat(row.value ?? 0) || 0;

    if (isEmailOnly) {
      existing.email_only_uploaded++;
    } else if (hasClick) {
      // Only click-id orders count toward server ROAS
      existing.orders++;
      existing.value += val;
      existing.with_click++;
    }

    if (row.paid_likely) existing.paid_likely++;
    if (row.paid_likely && hasClick) existing.paid_likely_with_click++;

    const st = row.status || 'unknown';
    existing.orders_by_status[st] = (existing.orders_by_status[st] || 0) + 1;

    byDay.set(date, existing);
  }

  // Load refund log amounts bucketed by refund day
  const refundRows = db.prepare(
    `SELECT refunded_at, amount FROM tracking_refund_log WHERE store_slug = ?
     AND refunded_at >= ? AND refunded_at <= ?`,
  ).all(slug, wideBefore + 'T00:00:00Z', wideAfter + 'T23:59:59Z');

  for (const r of refundRows) {
    if (!r.refunded_at) continue;
    const date = dayInZone(r.refunded_at, adsTz);
    if (date < from || date > to) continue;
    const existing = byDay.get(date) || {
      orders: 0, value: 0, refunds: 0, net_value: 0,
      orders_by_status: {}, with_click: 0,
      paid_likely: 0, paid_likely_with_click: 0,
      email_only_uploaded: 0,
    };
    existing.refunds += parseFloat(r.amount ?? 0) || 0;
    byDay.set(date, existing);
  }

  // Compute net_value and capture_pct
  for (const [date, v] of byDay) {
    v.value = Math.round(v.value * 100) / 100;
    v.refunds = Math.round(v.refunds * 100) / 100;
    v.net_value = Math.round((v.value - v.refunds) * 100) / 100;
    v.capture_pct = v.paid_likely > 0
      ? Math.round((v.paid_likely_with_click / v.paid_likely) * 10000) / 100
      : null;
  }

  return byDay;
}

// ── True profit lookup ─────────────────────────────────────────────────────────

/**
 * Load pnl_true_runs rows for a date range.
 * Returns Map<date, { available: true, row, source }>
 */
export function loadTrueProfit(db, slug, from, to) {
  // pnl_true_runs is created by the pnl-true layer; it may not exist on all instances
  const tableExists = db.prepare(
    `SELECT name FROM sqlite_master WHERE type='table' AND name='pnl_true_runs'`,
  ).get();
  if (!tableExists) return new Map();

  const rows = db.prepare(
    `SELECT date, row_json FROM pnl_true_runs WHERE store = ? AND date >= ? AND date <= ? AND status = 'ok' ORDER BY date`,
  ).all(slug, from, to);

  const map = new Map();
  for (const r of rows) {
    try {
      const row = JSON.parse(r.row_json);
      map.set(r.date, { available: true, row, source: 'pnl_true_runs' });
    } catch {
      map.set(r.date, { available: false });
    }
  }
  return map;
}

// ── Disputes (chargebacks) loader ─────────────────────────────────────────────

import { getStoreConfig } from '../pnl/config.js';

const CACHE_EMPTY_MARKER = '_cache_empty_';

/**
 * Load disputes for a store from the Shopify Payments disputes API.
 * Falls back to order-level disputes if the payments scope is missing.
 * Caches in store_disputes for 5 minutes (including empty results via marker).
 *
 * Returns { list: [...], amounts_available: bool, missing_scope: bool, warning?: string, count: number }
 * Never returns null — always returns a valid object with at least count/list.
 */
export async function loadDisputesForStore(db, slug, deps = {}) {
  if (!deps.makeGraphql) {
    return { count: null, amounts_available: false, error: 'disputes_unavailable', list: [], missing_scope: false };
  }

  // Check cache (5 min) — including empty marker
  const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const cached = db.prepare(
    `SELECT dispute_id, order_name, status, type, amount, fee, initiated_at, evidence_due_by, finalized_on, amounts_available
     FROM store_disputes WHERE store_slug = ? AND fetched_at > ?`,
  ).all(slug, fiveMinAgo);

  if (cached.length > 0) {
    // Filter out the empty marker
    const realCached = cached.filter((r) => r.dispute_id !== CACHE_EMPTY_MARKER);
    if (realCached.length > 0 || cached.some((r) => r.dispute_id === CACHE_EMPTY_MARKER)) {
      return {
        list: realCached,
        amounts_available: realCached[0]?.amounts_available === 1,
        missing_scope: realCached[0]?.amounts_available !== 1,
        from_cache: true,
        count: realCached.length,
      };
    }
  }

  try {
    const { getStore: getStoreFn } = await import('../db.js');
    const storeRow = getStoreFn(db, slug);
    if (!storeRow) {
      return { count: null, amounts_available: false, error: 'disputes_unavailable', list: [], missing_scope: false };
    }

    // Get store config for fee estimate
    let disputeFeeEstimate = 15;
    try {
      const cfg = getStoreConfig(slug);
      disputeFeeEstimate = cfg.disputeFee ?? 15;
    } catch { /* unknown store — use default */ }

    const { makeGraphqlWithErrors } = await import('../ads/shopify.js');
    const graphqlWithErrors = makeGraphqlWithErrors(db, storeRow, { fetchImpl: deps.fetchImpl });

    // F2: Fixed query with valid fields only
    const PAYMENTS_DISPUTES_QUERY = `query {
      shopifyPaymentsAccount {
        disputes(first: 100) {
          nodes {
            id
            status
            type
            amount { amount currencyCode }
            initiatedAt
            evidenceDueBy
            finalizedOn
            order { name }
          }
        }
      }
    }`;

    const { data: pData, errors: pErrors } = await graphqlWithErrors(PAYMENTS_DISPUTES_QUERY);

    // F7: Only flag missing_scope for ACCESS_DENIED or specific message match
    const isAccessDenied = pErrors?.some(
      (e) => e?.extensions?.code === 'ACCESS_DENIED' ||
             /access denied|read_shopify_payments/i.test(e?.message || ''),
    );
    const hasOtherErrors = pErrors?.length > 0 && !isAccessDenied;

    let disputes = [];
    let amountsAvailable = false;
    let missingScopeFlag = false;
    let warningMsg = null;

    if (!isAccessDenied && !hasOtherErrors && pData?.shopifyPaymentsAccount?.disputes?.nodes) {
      amountsAvailable = true;
      disputes = pData.shopifyPaymentsAccount.disputes.nodes.map((d) => ({
        dispute_id: String(d.id).replace('gid://shopify/ShopifyPaymentsDispute/', ''),
        order_name: d.order?.name || null,
        status: d.status || null,
        type: d.type || null,          // F2: was initiatedAs (invalid field)
        amount: parseFloat(d.amount?.amount ?? 0) || null,
        fee: disputeFeeEstimate,       // F2: estimate (disputeFee field removed)
        initiated_at: d.initiatedAt || null,  // F2: was issuedAt (invalid field)
        evidence_due_by: d.evidenceDueBy || null,
        finalized_on: d.finalizedOn || null,
      }));
    } else if (isAccessDenied) {
      // Missing scope — fall back to order-level disputes (no amounts)
      missingScopeFlag = true;
      warningMsg = 'missing_scope: read_shopify_payments_disputes — amounts unavailable';

      const graphql = deps.makeGraphql(db, storeRow, { fetchImpl: deps.fetchImpl });
      const ORDERS_DISPUTES_QUERY = `
        query OrderDisputes($cursor: String) {
          orders(first: 50, after: $cursor, query: "chargeback_status:needs_response OR chargeback_status:under_review OR chargeback_status:accepted OR chargeback_status:lost OR chargeback_status:won OR chargeback_status:charge_refunded", sortKey: CREATED_AT, reverse: true) {
            pageInfo { hasNextPage endCursor }
            nodes {
              name
              createdAt
              totalPriceSet { shopMoney { amount } }
              disputes { status initiatedAs }
            }
          }
        }`;

      let cursor = null;
      let page = 0;
      do {
        page++;
        if (page > 20) break;
        const data = await graphql(ORDERS_DISPUTES_QUERY, { cursor });
        const conn = data.orders;
        for (const order of conn.nodes || []) {
          for (const dispute of order.disputes || []) {
            disputes.push({
              dispute_id: `order_${order.name}_${dispute.status}`,
              order_name: order.name,
              status: dispute.status || null,
              type: dispute.initiatedAs || null,
              amount: null,       // amounts_available: false
              fee: disputeFeeEstimate,
              initiated_at: null, // no per-dispute initiated_at from orders API
              evidence_due_by: null,
              finalized_on: null,
              order_total: parseFloat(order.totalPriceSet?.shopMoney?.amount ?? 0) || null,
              order_created_at: order.createdAt || null,
              amounts_available: 0,
            });
          }
        }
        cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
      } while (cursor);
    } else {
      // Other errors — log warning, fall through with empty list
      warningMsg = 'disputes_query_failed';
      console.warn(`[metrics/sources] loadDisputesForStore ${slug}: graphql errors`, pErrors);
    }

    // Cache results — write marker if empty
    const fetchedAt = new Date().toISOString();
    const upsert = db.prepare(
      `INSERT OR REPLACE INTO store_disputes
       (store_slug, dispute_id, order_name, status, type, amount, fee, initiated_at, evidence_due_by, finalized_on, amounts_available, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    if (disputes.length === 0) {
      // Write empty marker so cache hit returns empty immediately
      upsert.run(slug, CACHE_EMPTY_MARKER, null, null, null, null, null, null, null, null, amountsAvailable ? 1 : 0, fetchedAt);
    } else {
      for (const d of disputes) {
        upsert.run(
          slug, d.dispute_id, d.order_name, d.status, d.type,
          d.amount, d.fee, d.initiated_at, d.evidence_due_by, d.finalized_on,
          amountsAvailable ? 1 : 0, fetchedAt,
        );
      }
    }

    return {
      list: disputes,
      amounts_available: amountsAvailable,
      missing_scope: missingScopeFlag,
      warning: warningMsg,
      count: disputes.length,
    };
  } catch (err) {
    console.warn(`[metrics/sources] loadDisputesForStore ${slug}:`, err?.message || err);
    return { count: null, amounts_available: false, error: 'disputes_unavailable', list: [], missing_scope: false };
  }
}

// ── Stores listing ────────────────────────────────────────────────────────────

/**
 * Build the /metrics/v1/stores listing.
 * @param {object[]} pnlStores - PNL_STORES config array
 * @param {object} db          - SQLite DB
 */
export function listMetricStores(pnlStores, db) {
  return pnlStores.map((cfg) => {
    const account = db.prepare(
      `SELECT ads_currency, ads_time_zone, last_synced_through FROM ads_accounts WHERE store_slug = ? AND channel = 'google'`,
    ).get(cfg.slug);

    // Shop synced through = max date in pnl_runs; also include the timestamp
    const pnlRow = db.prepare(
      `SELECT MAX(date) as d, MAX(finished_at) as synced_at FROM pnl_runs WHERE store = ? AND status = 'ok'`,
    ).get(cfg.slug);

    return {
      slug: cfg.slug,
      store_currency: cfg.currency,
      ads_currency: account?.ads_currency || cfg.adsCurrency || null,
      timezone: cfg.timezone,
      last_ads_sync_through: account?.last_synced_through || null,
      shop_synced_through: pnlRow?.d || null,
      shop_synced_at: pnlRow?.synced_at || null, // R67: add timestamp
      payout_currency: cfg.payoutCurrency || null,
    };
  });
}
