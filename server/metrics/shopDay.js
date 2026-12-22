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
import { fetchRefundsForDay } from './refunds.js';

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

/**
 * UTC ms of the start of `date` (local midnight) in shopTz. R105: uses the full local
 * wall clock (date, hour, minute, second) so zones behind UTC are correct.
 */
export function startOfDayMs(date, shopTz) {
  const dtf = new Intl.DateTimeFormat('en-CA', {
    timeZone: shopTz || 'UTC',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  });
  const target = new Date(`${date}T00:00:00Z`).getTime(); // wanted wall clock, as UTC ms
  let utcMs = target;
  for (let i = 0; i < 4; i++) {
    const p = Object.fromEntries(dtf.formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
    const wall = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
    const diff = wall - target;
    if (diff === 0) break;
    utcMs -= diff;
  }
  return utcMs;
}

/** True if the day ended >= 60 min ago (next local midnight in shopTz < now - 60min). */
export function isDayFinal(date, shopTz, now = Date.now()) {
  try {
    const endMs = startOfDayMs(dateAdd(date, 1), shopTz);
    return (now - endMs) >= 60 * 60 * 1000;
  } catch {
    const d = new Date(`${date}T00:00:00Z`);
    return (now - d.getTime()) >= 2 * 86400 * 1000;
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

  // R105: one refund source for live and final days. On failure keep the old values.
  let refunds = null;
  try {
    refunds = await fetchRefundsForDay(graphql, date, shopTz);
  } catch (err) {
    console.warn(`[metrics/shopDay] refund fetch failed ${date}:`, err?.message || err);
  }
  const prevList = Array.isArray(opts.previousRefundList) ? opts.previousRefundList : [];
  const refundList = refunds ? refunds.online : prevList;

  if (mode === 'final') {
    // ShopifyQL for gross, discounts, net and orders; refunds from the Admin API.
    const ql = await runShopifyQL(graphql, date);

    // gross = after-discount, before refunds (R71) — unchanged by the refund source.
    const grossAfterDiscount = ql.onlineNet + ql.onlineReturns;
    const onlineRefunds = refunds ? refunds.online_total : ql.onlineReturns;
    const onlineNet = refunds ? Math.max(0, grossAfterDiscount - onlineRefunds) : ql.onlineNet;

    return {
      online: {
        gross_sales: grossAfterDiscount,
        gross_sales_pre_discount: ql.onlineGross,
        discounts: ql.onlineDiscounts,
        refunds: onlineRefunds,
        net: onlineNet,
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
      refund_source: refunds ? 'admin' : 'fallback',
      source: 'shopifyql_final',
    };
  }

  // Live mode: Admin API
  const rev = await fetchDayRevenueAdmin(graphql, date, shopTz);
  const grossAfterDiscount = (rev.onlineNet ?? 0) + (rev.onlineReturns ?? 0);
  const onlineRefunds = refunds ? refunds.online_total : rev.onlineReturns;
  const onlineNet = refunds ? Math.max(0, grossAfterDiscount - onlineRefunds) : rev.onlineNet;
  return {
    online: {
      gross_sales: refunds ? grossAfterDiscount : rev.onlineGross,
      discounts: null,
      refunds: onlineRefunds,
      net: onlineNet,
      orders: rev.onlineOrders,
    },
    shop_app: {
      gross_sales: rev.shopGross,
      refunds: rev.shopReturns,
      net: Math.max(0, (rev.shopGross || 0) - (rev.shopReturns || 0)),
      orders: rev.shopOrders,
    },
    refund_list: refundList,
    refund_source: refunds ? 'admin' : 'fallback',
    source: 'admin_live',
  };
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
      let previousRefundList = [];
      try {
        const prev = db.prepare(
          `SELECT refund_list_json FROM metrics_shop_daily WHERE store_slug = ? AND date = ?`,
        ).get(slug, date);
        previousRefundList = JSON.parse(prev?.refund_list_json || '[]');
      } catch { /* none */ }
      const result = await computeShopDay(graphql, date, shopTz, { mode, previousRefundList });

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

// ── R105 refund backfill (one-time, after deploy) ──────────────────────────────

export const REFUNDS_BACKFILL_KEY = 'shop_refunds_r105';

/**
 * Forced re-fetch of Nov 1 → yesterday for every store with the Admin refund source.
 * Writes the marker only if no store had errors. deps: { refreshShopDays, stores, now }.
 */
export async function runRefundsBackfill(db, deps = {}) {
  const refresh = deps.refreshShopDays || refreshShopDays;
  const stores = deps.stores || getStores(db);
  const marker = db.prepare(`SELECT key FROM metrics_backfill_state WHERE key = ?`).get(REFUNDS_BACKFILL_KEY);
  if (marker) return { skipped: true };

  const yesterday = new Date((deps.now ?? Date.now()) - 86400000).toISOString().slice(0, 10);
  let failed = false;
  for (const cfg of stores) {
    try {
      const stats = await refresh(db, { slug: cfg.slug, from: '2026-11-01', to: yesterday, force: true });
      console.log(`[metrics/backfill] R105 ${cfg.slug} done:`, stats);
      if (stats?.errors > 0) failed = true;
    } catch (err) {
      failed = true;
      console.error(`[metrics/backfill] R105 ${cfg.slug} failed:`, err?.message || err);
    }
  }
  if (failed) return { skipped: false, ok: false };
  db.prepare(
    `INSERT OR REPLACE INTO metrics_backfill_state (key, done_at, detail) VALUES (?, ?, ?)`,
  ).run(REFUNDS_BACKFILL_KEY, new Date().toISOString(), JSON.stringify({ from: '2026-11-01', to: yesterday }));
  return { skipped: false, ok: true };
}

export function startRefundsBackfillJob(db) {
  if (process.env.NODE_ENV === 'test') return;
  if (process.env.METRICS_SHOP_BACKFILL === '0') return;
  const timer = setTimeout(() => {
    runRefundsBackfill(db).catch((err) =>
      console.error('[metrics/backfill] R105 job error:', err?.message || err));
  }, 120_000);
  timer.unref?.();
}
