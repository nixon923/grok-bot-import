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

// ── Shop data from pnl_runs → metrics_shop_daily cache → live Shopify → ads_shop_daily ──

/**
 * Load shop revenue data for a range of dates.
 * Source priority per day:
 *   (a) pnl_runs ok row (unchanged)
 *   (b) metrics_shop_daily cache (re-read when fetched_at > 1h for days within 8 of now)
 *   (c) live read-only fetchDayRevenue — max 3 per request, then cache
 *   (d) ads_shop_daily fallback (zero when ads sync covers the day, else null)
 *
 * Returns { shopByDay: Map<date, {gross, refunds, qty, orders}>, warnings, source_status }
 * gross = columnCRev + metaRevShopify (Online Store net sales)
 * refunds = returns (refund date)
 * qty = onlineOrders (units for ads_shop_daily, orders for pnl)
 * orders = paid Online Store orders
 */
export async function loadShopData(db, slug, from, to, { deps = {}, storeCfg = null } = {}) {
  const warnings = [];
  const shopByDay = new Map();
  let sourceStatus = null;

  // (a) pnl_runs first (ShopifyQL, Online Store only, cancelled excluded)
  const pnlRows = db.prepare(
    `SELECT date, row_json FROM pnl_runs WHERE store = ? AND date >= ? AND date <= ? AND status = 'ok' ORDER BY date`,
  ).all(slug, from, to);

  const pnlDates = new Set();
  for (const row of pnlRows) {
    try {
      const r = JSON.parse(row.row_json);
      const gross = (r.columnCRev ?? 0) + (r.metaRevShopify ?? 0);
      const refunds = r.returns ?? 0;
      const qty = r.onlineOrders ?? 0;
      const orders = r.onlineOrders ?? 0;
      shopByDay.set(row.date, { gross, refunds, qty, orders, _source: 'pnl_runs' });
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
    const cached = db.prepare(
      `SELECT online_net, returns, orders, source, fetched_at FROM metrics_shop_daily WHERE store_slug = ? AND date = ?`,
    ).get(slug, date);

    if (cached) {
      const isOld = date > eightDaysAgo; // recent day — may need refresh
      const fetchedAge = cached.fetched_at ? nowMs - new Date(cached.fetched_at).getTime() : Infinity;
      if (isOld && fetchedAge > ONE_HOUR_MS) {
        needLiveRead.push(date);
      } else {
        shopByDay.set(date, {
          gross: cached.online_net ?? 0, refunds: cached.returns ?? 0,
          qty: cached.orders ?? 0, orders: cached.orders ?? 0,
          _source: 'metrics_shop_daily',
        });
      }
    } else {
      needLiveRead.push(date);
    }
  }

  // (c) live Shopify reads — max 3 per request
  let liveReads = 0;
  const liveReadMissing = [];
  if (needLiveRead.length > 0 && deps.makeGraphql) {
    // Sort so we read the most recent days first
    needLiveRead.sort((a, b) => b.localeCompare(a));
    for (const date of needLiveRead) {
      if (liveReads >= 3) {
        liveReadMissing.push(date);
        continue;
      }
      try {
        const { getStore: getStoreFn } = await import('../db.js');
        const storeRow = getStoreFn(db, slug);
        if (!storeRow) throw new Error('Store not connected');
        const graphql = deps.makeGraphql(db, storeRow, { fetchImpl: deps.fetchImpl });
        const shopTz = storeCfg?.timezone || storeRow?.timezone || 'UTC';
        const { fetchDayRevenue: fetchDayRevenueFn } = await import('../pnl/shopify.js');
        const rev = await fetchDayRevenueFn(graphql, date, shopTz);
        const gross = rev.onlineNet ?? 0;
        const refunds = rev.returns ?? 0;
        const orders = rev.onlineOrders ?? 0;

        // Cache it
        const fetchedAt = new Date().toISOString();
        db.prepare(
          `INSERT OR REPLACE INTO metrics_shop_daily (store_slug, date, online_net, returns, orders, source, fetched_at)
           VALUES (?, ?, ?, ?, ?, 'shopify_live', ?)`,
        ).run(slug, date, gross, refunds, orders, fetchedAt);

        shopByDay.set(date, { gross, refunds, qty: orders, orders, _source: 'shopify_live' });
        liveReads++;
      } catch (err) {
        // Live read failed — this date falls through to ads_shop_daily
        liveReadMissing.push(date);
        const errMsg = String(err?.message || err).slice(0, 100);
        if (!warnings.includes('shop_live_read_failed')) warnings.push('shop_live_read_failed');
        sourceStatus = { status: 'error', error: errMsg };
      }
    }
  } else {
    liveReadMissing.push(...needLiveRead);
  }

  if (liveReadMissing.length > 0 && liveReads >= 3) {
    sourceStatus = { status: 'partial', missing: liveReadMissing };
  }

  // (d) ads_shop_daily fallback for still-missing dates
  const adsFallbackDates = liveReadMissing.filter((d) => !shopByDay.has(d));
  if (adsFallbackDates.length > 0) {
    const placeholders = adsFallbackDates.map(() => '?').join(',');
    const adsRows = db.prepare(
      `SELECT date, SUM(revenue) as gross, SUM(refunds) as refunds, SUM(qty) as qty FROM ads_shop_daily WHERE store_slug = ? AND date IN (${placeholders}) GROUP BY date`,
    ).all(slug, ...adsFallbackDates);
    const adsDatesFound = new Set(adsRows.map((r) => r.date));

    for (const row of adsRows) {
      shopByDay.set(row.date, { gross: row.gross ?? 0, refunds: row.refunds ?? 0, qty: row.qty ?? 0, orders: row.qty ?? 0, _source: 'ads_shop_daily' });
    }

    // Check ads sync coverage for dates with no ads rows
    const adsAccount = db.prepare(
      `SELECT last_synced_through FROM ads_accounts WHERE store_slug = ? AND channel = 'google'`,
    ).get(slug);
    const lastSynced = adsAccount?.last_synced_through || '';

    for (const date of adsFallbackDates) {
      if (adsDatesFound.has(date)) continue;
      if (lastSynced && lastSynced >= date) {
        // Ads sync covered this day but no rows → genuine zero-sales day
        shopByDay.set(date, { gross: 0, refunds: 0, qty: 0, orders: 0, _source: 'ads_zero' });
        if (!warnings.includes('shop_data_from_ads_sync')) warnings.push('shop_data_from_ads_sync');
      } else {
        // Ads sync didn't cover this day → null
        if (!sourceStatus) sourceStatus = { status: 'error', error: 'Shopify data unavailable and ads sync does not cover the date' };
      }
    }

    if (adsFallbackDates.some((d) => adsDatesFound.has(d))) {
      if (!warnings.includes('shop_data_from_ads_sync')) warnings.push('shop_data_from_ads_sync');
    }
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

    // Shop synced through = max date in pnl_runs
    const pnlRow = db.prepare(
      `SELECT MAX(date) as d FROM pnl_runs WHERE store = ? AND status = 'ok'`,
    ).get(cfg.slug);

    return {
      slug: cfg.slug,
      store_currency: cfg.currency,
      ads_currency: account?.ads_currency || cfg.adsCurrency || null,
      timezone: cfg.timezone,
      last_ads_sync_through: account?.last_synced_through || null,
      shop_synced_through: pnlRow?.d || null,
      payout_currency: cfg.payoutCurrency || null,
    };
  });
}
