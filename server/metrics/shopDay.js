/**
 * server/metrics/shopDay.js — R70
 *
 * Per-day shop revenue computation with schema_v=2 caching.
 * Provides:
 *   computeShopDay(graphql, date, shopTz, opts)
 *   refreshShopDays(db, { slug, from, to, force })
 *   mountMetricsAdmin(api, db)
 *   startShopBackfillJob(db)
 */

import { dayInZone } from '../ads/shopify.js';
import { runShopifyQL, fetchDayRevenueAdmin } from '../pnl/shopify.js';
import { getStores, findStoreConfig } from '../pnl/config.js';

// ── Date helpers ──────────────────────────────────────────────────────────────

function dateAdd(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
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

/** True if the day ended >= 60 min ago (day+1 midnight in shopTz < now - 60min). */
function isDayFinal(date, shopTz) {
  try {
    // Find UTC ms when date+1 midnight starts in shopTz
    const nextDay = dateAdd(date, 1);
    const dtf = new Intl.DateTimeFormat('en-CA', {
      timeZone: shopTz || 'UTC',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    });
    let utcMs = new Date(`${nextDay}T00:00:00Z`).getTime();
    for (let i = 0; i < 4; i++) {
      const parts = dtf.formatToParts(new Date(utcMs));
      const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
      const localMidnight = new Date(`${p.year}-${p.month}-${p.day}T00:00:00Z`).getTime();
      const diff = utcMs - localMidnight;
      utcMs = new Date(`${nextDay}T00:00:00Z`).getTime() + diff;
    }
    // Day is final if the shop day ended >= 60 min ago
    return (Date.now() - utcMs) >= 60 * 60 * 1000;
  } catch {
    // Fallback: check if date is at least 2 days ago
    const d = new Date(`${date}T00:00:00Z`);
    return (Date.now() - d.getTime()) >= 2 * 86400 * 1000;
  }
}

/** Returns yesterday in shopTz. */
function yesterdayIn(shopTz) {
  const now = new Date();
  return dayInZone(new Date(now.getTime() - 86400000).toISOString(), shopTz || 'UTC');
}

// ── computeShopDay ─────────────────────────────────────────────────────────────

/**
 * Compute shop revenue for a single day using ShopifyQL (final) or Admin API (live).
 *
 * @param {Function} graphql - makeGraphql result for the store
 * @param {string} date      - 'YYYY-MM-DD' in shopTz
 * @param {string} shopTz    - Shopify store timezone
 * @param {object} opts
 * @param {string} [opts.mode] - 'final' | 'live' | 'auto' (default: auto)
 * @returns {Promise<{online, shop_app, refund_list, source}>}
 */
export async function computeShopDay(graphql, date, shopTz, opts = {}) {
  const autoFinal = isDayFinal(date, shopTz);
  const mode = opts.mode || (autoFinal ? 'final' : 'live');

  if (mode === 'final') {
    // Use ShopifyQL for final settled data
    const ql = await runShopifyQL(graphql, date);

    // Build refund list from Admin API
    let refundList = [];
    try {
      const refundListResult = await _fetchRefundList(graphql, date, shopTz);
      refundList = refundListResult;
    } catch (err) {
      console.warn(`[metrics/shopDay] refund list fetch failed ${date}:`, err?.message || err);
    }

    // R71 fix (F1): store online_gross = after-discount gross (= net + refunds).
    // gross_sales_pre_discount = ShopifyQL gross_sales (before discounts).
    // discounts = ShopifyQL discounts value (normally negative).
    return {
      online: {
        gross_sales: ql.onlineNet + ql.onlineReturns, // after-discount gross (before refunds)
        gross_sales_pre_discount: ql.onlineGross,     // ShopifyQL gross_sales (pre-discount)
        discounts: ql.onlineDiscounts,                // ShopifyQL sign (normally negative)
        refunds: ql.onlineReturns,
        net: ql.onlineNet,
        orders: ql.onlineOrders,
      },
      shop_app: {
        gross_sales: ql.shopGross,
        discounts: ql.shopDiscounts,
        refunds: ql.shopReturns,
        net: ql.shopNet,
        orders: ql.shopOrders,
      },
      refund_list: refundList,
      source: 'shopifyql_final',
    };
  } else {
    // Live mode: use Admin API
    const rev = await fetchDayRevenueAdmin(graphql, date, shopTz);
    return {
      online: {
        gross_sales: rev.onlineGross,
        discounts: null,
        refunds: rev.onlineReturns,
        net: rev.onlineNet,
        orders: rev.onlineOrders,
      },
      shop_app: {
        gross_sales: rev.shopGross,
        refunds: rev.shopReturns,
        net: Math.max(0, (rev.shopGross || 0) - (rev.shopReturns || 0)),
        orders: rev.shopOrders,
      },
      refund_list: [],
      source: 'admin_live',
    };
  }
}

/** Fetch refund list for a day from Admin API. */
async function _fetchRefundList(graphql, date, shopTz) {
  const [y, m, d] = date.split('-').map(Number);
  const dayBefore = new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
  const dayAfter = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);

  const REFUND_ORDERS_QUERY = `
  query RefundOrders($cursor: String, $q: String!) {
    orders(first: 50, after: $cursor, query: $q) {
      pageInfo { hasNextPage endCursor }
      nodes {
        name
        sourceName
        app { name }
        refunds {
          createdAt
          note
          totalRefundedSet { shopMoney { amount } }
        }
      }
    }
  }`;

  const q = `updated_at:>='${dayBefore}T00:00:00Z' updated_at:<='${dayAfter}T23:59:59Z' test:false`;
  const list = [];
  let cursor = null;
  let page = 0;

  do {
    page++;
    if (page > 20) break;
    const data = await graphql(REFUND_ORDERS_QUERY, { cursor, q });
    const conn = data.orders;
    for (const order of conn.nodes || []) {
      for (const refund of order.refunds || []) {
        const refundDay = dayInZone(refund.createdAt, shopTz);
        if (refundDay !== date) continue;
        const amount = parseFloat(refund.totalRefundedSet?.shopMoney?.amount ?? 0) || 0;
        if (amount === 0) continue;
        list.push({
          order: order.name,
          refund_created_at: refund.createdAt,
          amount,
          channel: order.sourceName || 'web',
          note: refund.note || null,
        });
      }
    }
    cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (cursor);

  return list;
}

// ── refreshShopDays ────────────────────────────────────────────────────────────

/**
 * Idempotent backfill: compute and cache metrics_shop_daily (schema_v=2) for a date range.
 *
 * @param {object} db
 * @param {object} opts
 * @param {string} opts.slug   - store slug
 * @param {string} opts.from   - 'YYYY-MM-DD'
 * @param {string} opts.to     - 'YYYY-MM-DD'
 * @param {boolean} [opts.force] - recompute even if finalized
 * @returns {Promise<{processed, skipped, errors}>}
 */
export async function refreshShopDays(db, { slug, from, to, force = false }) {
  const stats = { processed: 0, skipped: 0, errors: 0 };

  // Find store row + config
  const { getStore: getStoreFn } = await import('../db.js');
  const { makeGraphql } = await import('../ads/shopify.js');

  const storeRow = getStoreFn(db, slug);
  if (!storeRow) {
    console.warn(`[metrics/backfill] ${slug}: store not connected`);
    return stats;
  }

  const storeCfg = findStoreConfig(slug, db);
  const shopTz = storeCfg?.timezone || storeRow.timezone || 'UTC';
  const graphql = makeGraphql(db, storeRow);

  const dates = dateRange(from, to);

  for (const date of dates) {
    // Check if already finalized (skip unless force)
    if (!force) {
      const existing = db.prepare(
        `SELECT schema_v, finalized FROM metrics_shop_daily WHERE store_slug = ? AND date = ?`,
      ).get(slug, date);
      if (existing?.schema_v === 2 && existing?.finalized === 1) {
        stats.skipped++;
        continue;
      }
    }

    try {
      const isFinal = isDayFinal(date, shopTz);
      const mode = isFinal ? 'final' : 'live';
      const result = await computeShopDay(graphql, date, shopTz, { mode });

      const fetchedAt = new Date().toISOString();
      db.prepare(
        `INSERT OR REPLACE INTO metrics_shop_daily
         (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at,
          schema_v, discounts, shop_gross, shop_refunds, shop_orders, refund_list_json,
          finalized, shop_provisional, gross_sales_pre_discount)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        slug,
        date,
        result.online.net,
        result.online.gross_sales,       // R71: after-discount gross (= net + refunds)
        result.online.refunds,
        result.online.orders,
        result.source,
        fetchedAt,
        result.online.discounts ?? null,
        result.shop_app.gross_sales,
        result.shop_app.refunds,
        result.shop_app.orders,
        JSON.stringify(result.refund_list || []),
        isFinal ? 1 : 0,
        isFinal ? 0 : 1,
        result.online.gross_sales_pre_discount ?? null, // R71: ShopifyQL gross_sales
      );

      console.log(`[metrics/backfill] ${slug} ${date} ${mode} ok (online_net=${result.online.net?.toFixed(2)})`);
      stats.processed++;
    } catch (err) {
      console.error(`[metrics/backfill] ${slug} ${date} error:`, err?.message || err);
      stats.errors++;
    }

    // Throttle: 500ms between days to avoid overwhelming the API
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  return stats;
}

// ── mountMetricsAdmin ─────────────────────────────────────────────────────────

/**
 * Register admin-only backfill routes on the api (admin-password-protected) router.
 *
 * POST /api/metrics/shop-backfill  { store?, from?, to?, force? }
 * GET  /api/metrics/shop-backfill  returns backfill state
 */
export function mountMetricsAdmin(api, db) {
  // POST /api/metrics/shop-backfill
  api.post('/metrics/shop-backfill', async (req, res) => {
    const { store, from, to, force = false } = req.body || {};
    const nowIso = new Date().toISOString();

    const slugs = store
      ? [store]
      : getStores(db).map((s) => s.slug);

    const yesterday = (() => {
      const d = new Date(Date.now() - 86400000);
      return d.toISOString().slice(0, 10);
    })();

    const fromDate = from || '2026-11-01';
    const toDate = to || yesterday;

    // Validate dates
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) {
      return res.status(400).json({ error: 'from and to must be YYYY-MM-DD' });
    }

    // Run async
    res.json({ status: 'started', from: fromDate, to: toDate, stores: slugs, started_at: nowIso });

    // Fire and forget
    (async () => {
      for (const slug of slugs) {
        try {
          const stats = await refreshShopDays(db, { slug, from: fromDate, to: toDate, force: Boolean(force) });
          console.log(`[metrics/admin] backfill ${slug} done:`, stats);
        } catch (err) {
          console.error(`[metrics/admin] backfill ${slug} failed:`, err?.message || err);
        }
      }
      // Update state marker
      db.prepare(
        `INSERT OR REPLACE INTO metrics_backfill_state (key, done_at, detail) VALUES (?, ?, ?)`,
      ).run('shop_v2_manual', nowIso, JSON.stringify({ from: fromDate, to: toDate, stores: slugs }));
    })().catch(() => {});
  });

  // GET /api/metrics/shop-backfill
  api.get('/metrics/shop-backfill', (req, res) => {
    const state = db.prepare(
      `SELECT key, done_at, detail FROM metrics_backfill_state`,
    ).all();

    // Count finalized rows per store
    const storeSummary = getStores(db).map((cfg) => {
      const finalRow = db.prepare(
        `SELECT COUNT(*) as cnt FROM metrics_shop_daily WHERE store_slug = ? AND schema_v = 2 AND finalized = 1`,
      ).get(cfg.slug);
      const provisionalRow = db.prepare(
        `SELECT COUNT(*) as cnt FROM metrics_shop_daily WHERE store_slug = ? AND schema_v = 2 AND shop_provisional = 1`,
      ).get(cfg.slug);
      return {
        slug: cfg.slug,
        days_final: finalRow?.cnt ?? 0,
        days_provisional: provisionalRow?.cnt ?? 0,
      };
    });

    res.json({ state, stores: storeSummary });
  });
}

// ── startShopBackfillJob ───────────────────────────────────────────────────────

/**
 * Boot-time backfill job. Runs once after 120s delay.
 * Env:
 *   METRICS_SHOP_BACKFILL=0  → disable
 *   METRICS_SHOP_BACKFILL=force → ignore marker, force=true
 */
export function startShopBackfillJob(db) {
  if (process.env.NODE_ENV === 'test') return;
  if (process.env.METRICS_SHOP_BACKFILL === '0') return;

  const force = process.env.METRICS_SHOP_BACKFILL === 'force';

  const timer = setTimeout(async () => {
    // Check marker (unless force)
    if (!force) {
      const marker = db.prepare(
        `SELECT key FROM metrics_backfill_state WHERE key = 'shop_v2'`,
      ).get();
      if (marker) {
        console.log('[metrics/backfill] boot job: already done, skipping');
        return;
      }
    }

    console.log('[metrics/backfill] boot job: starting');
    const yesterday = (() => {
      const d = new Date(Date.now() - 86400000);
      return d.toISOString().slice(0, 10);
    })();

    for (const cfg of getStores(db)) {
      try {
        const stats = await refreshShopDays(db, {
          slug: cfg.slug,
          from: '2026-11-01',
          to: yesterday,
          force,
        });
        console.log(`[metrics/backfill] boot job ${cfg.slug} done:`, stats);
      } catch (err) {
        console.error(`[metrics/backfill] boot job ${cfg.slug} failed:`, err?.message || err);
      }
    }

    // Write marker
    db.prepare(
      `INSERT OR REPLACE INTO metrics_backfill_state (key, done_at, detail) VALUES (?, ?, ?)`,
    ).run('shop_v2', new Date().toISOString(), JSON.stringify({ from: '2026-11-01', to: yesterday }));

    console.log('[metrics/backfill] boot job: done');
  }, 120_000);

  timer.unref?.();
}
