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
 * Source priority per day (R71):
 *   (a) metrics_shop_daily with schema_v=2 (R71: checked FIRST — settled, with discounts)
 *   (b) pnl_runs ok row (ShopifyQL, Online Store only, only if no schema_v=2 row)
 *   (c) metrics_shop_daily cache (non-v2 rows) + live Admin API
 *   (d) null (shop_data_unavailable)
 *
 * R71 fixes (F1):
 *   - schema_v=2 rows read BEFORE pnl_runs (pnl_runs never overwrites a v2 row)
 *   - gross = online_net + returns (never online_gross, which may be pre-discount in old rows)
 *   - live on-demand write uses ON CONFLICT DO UPDATE to preserve schema_v=2 columns
 *
 * Returns { shopByDay: Map<date, {gross, refunds, qty, orders, online, shop_app, refund_list, ...}> }
 * gross = online_net + returns (after-discount, before refunds)
 * refunds = onlineReturns (Online Store refund date bucketed)
 */
export async function loadShopData(db, slug, from, to, { deps = {}, storeCfg = null, maxAgeMs = 3600000 } = {}) {
  const warnings = [];
  // Recent, unsettled days older than maxAgeMs are re-read live (when a Shopify client is given),
  // so a Refresh shows orders placed since the last read.
  const nowMs = Date.now();
  const eightDaysAgo = new Date(nowMs - 8 * 86400000).toISOString().slice(0, 10);
  const staleLive = (date, fetchedAt, finalized) => Boolean(deps.makeGraphql) && finalized !== 1 && date > eightDaysAgo
    && (!fetchedAt || nowMs - new Date(fetchedAt).getTime() > maxAgeMs);
  const forceLive = new Set();
  const shopByDay = new Map();
  let sourceStatus = null;

  // Helper: build a full shopByDay entry from a cached/pnl row
  function buildShopEntry({ onlineNet, returns, orders, source, fetchedAt, shopProvisional,
    discounts, shopGross, shopRefunds, shopOrders, refundListJson, grossSalesPreDiscount }) {
    const r = returns ?? 0;
    const net = onlineNet ?? 0;
    const gross = net + r; // R71: always net + returns, never raw online_gross
    let refundList = [];
    try { refundList = JSON.parse(refundListJson || '[]'); } catch {}
    return {
      gross,
      refunds: r,
      qty: orders ?? 0,
      orders: orders ?? 0,
      _source: source || 'metrics_shop_daily',
      fetched_at: fetchedAt || null,
      shop_provisional: Boolean(shopProvisional),
      online: {
        gross_sales: gross,
        gross_sales_pre_discount: grossSalesPreDiscount ?? null,
        discounts: discounts ?? null,
        refunds: r,
        net,
        orders: orders ?? 0,
      },
      shop_app: {
        gross: shopGross ?? null,
        refunds: shopRefunds ?? null,
        net: shopGross != null && shopRefunds != null
          ? Math.max(0, shopGross - shopRefunds) : null,
        orders: shopOrders ?? null,
      },
      refund_list: refundList,
    };
  }

  // (a) R71: metrics_shop_daily schema_v=2 rows FIRST
  const v2Rows = db.prepare(
    `SELECT date, online_net, online_gross, returns, orders, source, fetched_at,
            discounts, shop_gross, shop_refunds, shop_orders, refund_list_json,
            shop_provisional, gross_sales_pre_discount, finalized
     FROM metrics_shop_daily
     WHERE store_slug = ? AND date >= ? AND date <= ? AND schema_v = 2
     ORDER BY date`,
  ).all(slug, from, to);

  const v2Dates = new Set();
  for (const row of v2Rows) {
    if (staleLive(row.date, row.fetched_at, row.finalized)) { forceLive.add(row.date); continue; }
    shopByDay.set(row.date, buildShopEntry({
      onlineNet: row.online_net,
      returns: row.returns,
      orders: row.orders,
      source: row.source,
      fetchedAt: row.fetched_at,
      shopProvisional: row.shop_provisional,
      discounts: row.discounts,
      shopGross: row.shop_gross,
      shopRefunds: row.shop_refunds,
      shopOrders: row.shop_orders,
      refundListJson: row.refund_list_json,
      grossSalesPreDiscount: row.gross_sales_pre_discount,
    }));
    v2Dates.add(row.date);
  }

  // Build list of dates missing from schema_v=2
  const cursor0 = new Date(`${from}T00:00:00Z`);
  const end0 = new Date(`${to}T00:00:00Z`);
  const missingFromV2 = [];
  while (cursor0 <= end0) {
    const d = cursor0.toISOString().slice(0, 10);
    if (!v2Dates.has(d)) missingFromV2.push(d);
    cursor0.setUTCDate(cursor0.getUTCDate() + 1);
  }

  if (missingFromV2.length === 0) return { shopByDay, warnings, source_status: sourceStatus };

  // (b) pnl_runs — only for dates without schema_v=2
  const pnlRows = db.prepare(
    `SELECT date, row_json, finished_at FROM pnl_runs WHERE store = ? AND date >= ? AND date <= ? AND status = 'ok' ORDER BY date`,
  ).all(slug, from, to);

  const pnlDates = new Set();
  for (const row of pnlRows) {
    if (v2Dates.has(row.date) || forceLive.has(row.date)) continue; // R71: schema_v=2 wins
    try {
      const r = JSON.parse(row.row_json);
      // R70 fix (F4): skip legacy rows without channel-split onlineReturns
      if (r.onlineReturns == null) continue;
      const columnCRev = r.columnCRev ?? 0;
      const metaRev = r.metaRevShopify ?? 0;
      const onlineReturns = r.onlineReturns;
      const onlineNet = columnCRev + metaRev;
      shopByDay.set(row.date, buildShopEntry({
        onlineNet,
        returns: onlineReturns,
        orders: r.onlineOrders ?? 0,
        source: 'pnl_runs',
        fetchedAt: row.finished_at || null,
        shopProvisional: Boolean(r.shop_provisional),
        discounts: null,
        shopGross: r.shopNet != null ? (r.shopNet + (r.shopReturns ?? 0)) : null,
        shopRefunds: r.shopReturns ?? null,
        shopOrders: r.shopOrders ?? null,
        refundListJson: null,
        grossSalesPreDiscount: null,
      }));
      pnlDates.add(row.date);
    } catch {
      // skip malformed row
    }
  }

  // Dates still missing after v2 + pnl_runs
  const missingFromPnl = missingFromV2.filter((d) => !pnlDates.has(d));

  if (missingFromPnl.length === 0) return { shopByDay, warnings, source_status: sourceStatus };

  // (c) metrics_shop_daily cache (any schema_v) + live reads
  const needLiveRead = [];

  for (const date of missingFromPnl) {
    if (forceLive.has(date)) { needLiveRead.push(date); continue; }
    const cached = db.prepare(
      `SELECT online_net, online_gross, returns, orders, source, fetched_at,
              schema_v, discounts, shop_gross, shop_refunds, shop_orders, refund_list_json,
              shop_provisional, gross_sales_pre_discount
       FROM metrics_shop_daily WHERE store_slug = ? AND date = ?`,
    ).get(slug, date);

    if (cached) {
      const isRecent = date > eightDaysAgo;
      const fetchedAge = cached.fetched_at ? nowMs - new Date(cached.fetched_at).getTime() : Infinity;
      if (isRecent && fetchedAge > maxAgeMs) {
        needLiveRead.push(date);
      } else {
        shopByDay.set(date, buildShopEntry({
          onlineNet: cached.online_net,
          returns: cached.returns,
          orders: cached.orders,
          source: cached.source,
          fetchedAt: cached.fetched_at,
          shopProvisional: cached.shop_provisional,
          discounts: cached.discounts,
          shopGross: cached.shop_gross,
          shopRefunds: cached.shop_refunds,
          shopOrders: cached.shop_orders,
          refundListJson: cached.refund_list_json,
          grossSalesPreDiscount: cached.gross_sales_pre_discount,
        }));
      }
    } else {
      needLiveRead.push(date);
    }
  }

  // (d) live Admin API reads — R67: cap 8 per request
  let liveReads = 0;
  const liveReadMissing = [];
  if (needLiveRead.length > 0 && deps.makeGraphql) {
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
        const shopTz = storeCfg?.shopTz || storeCfg?.timezone || storeRow?.timezone || 'UTC';
        const { fetchDayRevenueAdmin } = await import('../pnl/shopify.js');
        const rev = await fetchDayRevenueAdmin(graphql, date, shopTz);

        // R105: refunds from the Admin refund source (amount-only + Ethoca included).
        let refundsRes = null;
        try {
          const { fetchRefundsForDay } = await import('./refunds.js');
          refundsRes = await fetchRefundsForDay(graphql, date, shopTz);
        } catch (err) {
          console.warn(`[metrics/sources] refund fetch failed ${date}:`, err?.message || err);
        }
        const grossAfterDiscount = (rev.onlineNet ?? 0) + (rev.onlineReturns ?? 0);
        const onlineReturns = refundsRes ? refundsRes.online_total : (rev.onlineReturns ?? 0);
        const onlineNet = refundsRes ? Math.max(0, grossAfterDiscount - onlineReturns) : (rev.onlineNet ?? 0);
        const orders = rev.onlineOrders ?? 0;
        const fetchedAt = new Date().toISOString();
        const refundListJson = refundsRes ? JSON.stringify(refundsRes.online) : null;

        const appGross = rev.shopGross != null ? (rev.shopGross + (rev.shopReturns ?? 0)) : null;
        // R71 fix: ON CONFLICT DO UPDATE preserves schema_v=2 rows and their extra columns
        db.prepare(
          `INSERT INTO metrics_shop_daily
             (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at, schema_v, refund_list_json,
              shop_gross, shop_refunds, shop_orders)
           VALUES (?, ?, ?, ?, ?, ?, 'admin_live', ?, 1, ?, ?, ?, ?)
           ON CONFLICT(store_slug, date) DO UPDATE SET
             online_net    = excluded.online_net,
             online_gross  = excluded.online_gross,
             returns       = excluded.returns,
             orders        = excluded.orders,
             source        = excluded.source,
             fetched_at    = excluded.fetched_at,
             refund_list_json = COALESCE(excluded.refund_list_json, refund_list_json),
             shop_gross    = COALESCE(excluded.shop_gross, shop_gross),
             shop_refunds  = COALESCE(excluded.shop_refunds, shop_refunds),
             shop_orders   = COALESCE(excluded.shop_orders, shop_orders),
             schema_v      = CASE WHEN schema_v = 2 THEN 2 ELSE excluded.schema_v END`,
        ).run(slug, date, onlineNet, refundsRes ? grossAfterDiscount : rev.onlineGross, onlineReturns, orders, fetchedAt, refundListJson,
          appGross, rev.shopReturns ?? null, rev.shopOrders ?? null);

        shopByDay.set(date, buildShopEntry({
          onlineNet,
          returns: onlineReturns,
          orders,
          source: 'admin_live',
          fetchedAt,
          shopProvisional: false,
          discounts: null,
          shopGross: appGross,
          shopRefunds: rev.shopReturns ?? null,
          shopOrders: rev.shopOrders ?? null,
          refundListJson,
          grossSalesPreDiscount: null,
        }));
        liveReads++;
      } catch (err) {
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
  // Check cache (5 min) — including empty marker
  const fiveMinAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const cached = db.prepare(
    `SELECT dispute_id, order_name, status, type, amount, fee, initiated_at, evidence_due_by, finalized_on,
            amounts_available, currency, order_total, order_currency, order_refunded_amount
     FROM store_disputes WHERE store_slug = ? AND fetched_at > ?`,
  ).all(slug, fiveMinAgo);

  if (cached.length > 0) {
    // Filter out the empty marker
    const realCached = cached.filter((r) => r.dispute_id !== CACHE_EMPTY_MARKER);
    if (realCached.length > 0 || cached.some((r) => r.dispute_id === CACHE_EMPTY_MARKER)) {
      const amountsAvailableCached = realCached[0]?.amounts_available === 1;
      return {
        list: realCached.map((r) => ({
          ...r,
          partial: r.order_total != null && r.amount != null && r.amount < r.order_total - 0.005,
        })),
        amounts_available: amountsAvailableCached,
        amounts_source: amountsAvailableCached ? 'shopify_payments_disputes' : 'unavailable',
        missing_scope: !amountsAvailableCached,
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
      const cfg = getStoreConfig(slug, db);
      disputeFeeEstimate = cfg.disputeFee ?? 15;
    } catch { /* unknown store — use default */ }

    // R73: always use a {data, errors} client for the disputes query.
    // Prefer deps.makeGraphqlWithErrors, fall back to deps.makeGraphql (wrapped defensively),
    // then import makeGraphqlWithErrors directly.
    let graphqlWithErrors;
    if (deps.makeGraphqlWithErrors) {
      graphqlWithErrors = deps.makeGraphqlWithErrors(db, storeRow, { fetchImpl: deps.fetchImpl });
    } else if (deps.makeGraphql) {
      // Backward compat: wrap plain-data client so { data, errors } destructuring works.
      const rawFn = deps.makeGraphql(db, storeRow, { fetchImpl: deps.fetchImpl });
      graphqlWithErrors = async (q, v) => {
        const result = await rawFn(q, v);
        if (result && ('data' in result || 'errors' in result)) return result;
        return { data: result, errors: undefined };
      };
    } else {
      const { makeGraphqlWithErrors } = await import('../ads/shopify.js');
      graphqlWithErrors = makeGraphqlWithErrors(db, storeRow, { fetchImpl: deps.fetchImpl });
    }

    // R71: query includes order total + currency for partial-chargeback detection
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
            order {
              id
              name
              totalPriceSet { shopMoney { amount currencyCode } }
            }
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
      disputes = pData.shopifyPaymentsAccount.disputes.nodes.map((d) => {
        const dispAmount = parseFloat(d.amount?.amount ?? 0) || null;
        const orderTotal = parseFloat(d.order?.totalPriceSet?.shopMoney?.amount ?? 0) || null;
        const orderCurrency = d.order?.totalPriceSet?.shopMoney?.currencyCode || null;
        const dispCurrency = d.amount?.currencyCode || null;
        return {
          dispute_id: String(d.id).replace('gid://shopify/ShopifyPaymentsDispute/', ''),
          order_id: d.order?.id || null,              // R73: needed for totalRefundedSet fetch
          order_name: d.order?.name || null,
          status: d.status || null,
          type: d.type || null,
          amount: dispAmount,
          currency: dispCurrency,                     // R71: dispute currency
          order_total: orderTotal,                    // R71: order total for partial detection
          order_currency: orderCurrency,              // R71: order currency
          partial: orderTotal != null && dispAmount != null && dispAmount < orderTotal - 0.005, // R71
          fee: disputeFeeEstimate,
          initiated_at: d.initiatedAt || null,
          evidence_due_by: d.evidenceDueBy || null,
          finalized_on: d.finalizedOn || null,
          order_refunded_amount: null,                // R73: filled below by order refund fetch
        };
      });
      // R71: warn on currency mismatch per dispute
      let storeCfgForWarning = null;
      try { storeCfgForWarning = getStoreConfig(slug, db); } catch {}
      if (storeCfgForWarning) {
        for (const disp of disputes) {
          if (disp.currency && disp.currency !== storeCfgForWarning.currency) {
            if (!warningMsg) warningMsg = `dispute_currency_mismatch:${disp.order_name || disp.dispute_id}`;
          }
        }
      }

      // R73: fetch each order's total refunded amount independently (not range-limited).
      // This fixes the bug where a Nov 29 refund is invisible when querying Dec 9 only.
      const ORD_REFUND_QUERY = `query OrderRefund($id: ID!) {
        order(id: $id) { totalRefundedSet { shopMoney { amount currencyCode } } }
      }`;
      for (const disp of disputes) {
        if (!disp.order_id) continue;
        try {
          const refResult = await graphqlWithErrors(ORD_REFUND_QUERY, { id: disp.order_id });
          const refData = refResult?.data ?? (refResult && !('errors' in refResult) ? refResult : null);
          const refAmt = parseFloat(refData?.order?.totalRefundedSet?.shopMoney?.amount ?? 0) || 0;
          disp.order_refunded_amount = refAmt;
        } catch { /* best-effort — null means fallback to range-limited refunds */ }
      }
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

    // R73: only cache successful responses — do not cache a failed query as "no disputes"
    const cacheSuccess = warningMsg !== 'disputes_query_failed';
    if (cacheSuccess) {
    // Cache results — write marker if empty
    const fetchedAt = new Date().toISOString();
    const upsert = db.prepare(
      `INSERT OR REPLACE INTO store_disputes
       (store_slug, dispute_id, order_name, status, type, amount, fee,
        initiated_at, evidence_due_by, finalized_on, amounts_available, fetched_at,
        currency, order_total, order_currency, order_refunded_amount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    if (disputes.length === 0) {
      upsert.run(slug, CACHE_EMPTY_MARKER, null, null, null, null, null, null, null, null,
        amountsAvailable ? 1 : 0, fetchedAt, null, null, null, null);
    } else {
      for (const d of disputes) {
        upsert.run(
          slug, d.dispute_id, d.order_name, d.status, d.type,
          d.amount, d.fee, d.initiated_at, d.evidence_due_by, d.finalized_on,
          amountsAvailable ? 1 : 0, fetchedAt,
          d.currency ?? null, d.order_total ?? null, d.order_currency ?? null,
          d.order_refunded_amount ?? null,
        );
      }
    }
    } // end cacheSuccess

    return {
      list: disputes,
      amounts_available: amountsAvailable,
      amounts_source: amountsAvailable ? 'shopify_payments_disputes' : 'unavailable', // R71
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

    // R71: backfill state from metrics_backfill_state (key shop_v2)
    let shopBackfill = null;
    try {
      const bfState = db.prepare(
        `SELECT done_at FROM metrics_backfill_state WHERE key = 'shop_v2'`,
      ).get();
      const v2Final = db.prepare(
        `SELECT COUNT(*) as cnt FROM metrics_shop_daily WHERE store_slug = ? AND schema_v = 2 AND finalized = 1`,
      ).get(cfg.slug);
      const v2Provisional = db.prepare(
        `SELECT COUNT(*) as cnt FROM metrics_shop_daily WHERE store_slug = ? AND schema_v = 2 AND shop_provisional = 1`,
      ).get(cfg.slug);
      shopBackfill = {
        done_at: bfState?.done_at || null,
        days_final: v2Final?.cnt ?? 0,
        days_provisional: v2Provisional?.cnt ?? 0,
      };
    } catch { /* non-fatal */ }

    return {
      slug: cfg.slug,
      store_currency: cfg.currency,
      ads_currency: account?.ads_currency || cfg.adsCurrency || null,
      timezone: cfg.timezone,
      last_ads_sync_through: account?.last_synced_through || null,
      shop_synced_through: pnlRow?.d || null,
      shop_synced_at: pnlRow?.synced_at || null,
      payout_currency: cfg.payoutCurrency || null,
      shop_backfill: shopBackfill, // R71
    };
  });
}
