// Shop sales and Google spend for a calendar day on ANY clock (the reporting zone, or a
// store's own zone for "Store time"). Shopify's settled day totals (metrics_shop_daily)
// only exist per shop day, so a day on another clock is counted order by order.
//
// Order of sources for one day:
//   1. Shopify's settled shop day, when that day is the same hours on both clocks
//   2. the P&L order ledger (every order and refund with its exact time; no API calls)
//   3. live Admin reads (newest days first, a few per run)
//   4. Shopify's row for the same date (its shop day): close, and never a missing day
import { dayOf, dayRange, sameDay, shiftDay } from '../lib/reportingDay.js';
import { ledgerState } from '../pnl/desk/ledger.js';
import { loadShopData } from './sources.js';

const LIVE_READS = 3;
const FRESH_MS = 30 * 60_000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** The moment the ledger is complete up to, in ms (0 = not usable). */
export function ledgerFreshMs(state) {
  if (!state?.ready) return 0;
  // A one-time re-read walks old orders again: newer orders wait until it catches up.
  const at = state.reread_until ? state.since : state.last_run;
  return Date.parse(at || '') || 0;
}

/**
 * Online Store and Shop app totals per day in `tz`, from the order ledger. Same meaning as
 * Shopify's own day: sales on the order's day (after discounts, before tax), refunds on the
 * day the money went back, a cancelled order keeps only what was refunded.
 */
export function ledgerShopDays(db, slug, from, to, tz) {
  const out = new Map();
  const get = (d) => {
    if (!out.has(d)) out.set(d, { gross: 0, orders: 0, refunds: 0, appGross: 0, appOrders: 0, appRefunds: 0, list: [] });
    return out.get(d);
  };
  // `day` is a calendar day in some zone, so it is at most one day off in any other.
  const lo = shiftDay(from, -1);
  const hi = shiftDay(to, 1);
  const orders = db.prepare('SELECT order_id, day, created_at, channel, net, cancelled_at FROM pnl_orders WHERE store_slug = ? AND test = 0 AND day BETWEEN ? AND ?').all(slug, lo, hi);
  const refunds = db.prepare(`SELECT r.order_id, r.day, r.amount, r.created_at, o.name, o.channel FROM pnl_order_refunds r
    JOIN pnl_orders o ON o.store_slug = r.store_slug AND o.order_id = r.order_id
    WHERE r.store_slug = ? AND o.test = 0 AND r.day BETWEEN ? AND ?`).all(slug, lo, hi);
  const paidBack = db.prepare('SELECT COALESCE(SUM(amount), 0) s FROM pnl_order_refunds WHERE store_slug = ? AND order_id = ?');
  for (const o of orders) {
    const d = dayOf(o.created_at, tz) || o.day;
    if (d < from || d > to) continue;
    const e = get(d);
    const app = o.channel === 'shop';
    const sale = o.cancelled_at ? Math.min(Number(o.net) || 0, paidBack.get(slug, o.order_id).s) : Number(o.net) || 0;
    if (app) { e.appGross += sale; if (!o.cancelled_at) e.appOrders += 1; }
    else { e.gross += sale; if (!o.cancelled_at) e.orders += 1; }
  }
  for (const r of refunds) {
    const d = dayOf(r.created_at, tz) || r.day;
    if (d < from || d > to) continue;
    const e = get(d);
    if (r.channel === 'shop') { e.appRefunds += r.amount; continue; }
    e.refunds += r.amount;
    e.list.push({ order: r.name, refund_created_at: r.created_at || null, amount: r2(r.amount), channel: 'web', note: null });
  }
  return out;
}

function entry({ gross, orders, refunds, appGross, appOrders, appRefunds, list, discounts = null, source, fetchedAt }) {
  const g = r2(gross); const r = r2(refunds);
  const ag = r2(appGross); const ar = r2(appRefunds);
  return {
    gross: g, refunds: r, qty: orders, orders,
    _source: source, fetched_at: fetchedAt, shop_provisional: false,
    online: { gross_sales: g, gross_sales_pre_discount: null, discounts, refunds: r, net: r2(g - r), orders },
    shop_app: { gross: ag, refunds: ar, net: Math.max(0, r2(ag - ar)), orders: appOrders },
    refund_list: list || [],
  };
}

async function liveDay(db, slug, date, tz, deps) {
  const { getStore } = await import('../db.js');
  const row = getStore(db, slug);
  if (!row) throw new Error('Store not connected');
  const { computeShopDay } = await import('./shopDay.js');
  const d = await computeShopDay(deps.makeGraphql(db, row, { fetchImpl: deps.fetchImpl }), date, tz, { mode: 'live' });
  return entry({
    gross: d.online.gross_sales, orders: d.online.orders ?? 0, refunds: d.online.refunds ?? 0,
    appGross: d.shop_app.gross_sales ?? 0, appOrders: d.shop_app.orders ?? 0, appRefunds: d.shop_app.refunds ?? 0,
    list: d.refund_list, source: 'admin_live', fetchedAt: new Date().toISOString(),
  });
}

/** loadShopData() for days on `tz`. Same return shape. */
export async function loadClockShopData(db, slug, from, to, tz, { deps = {}, storeCfg = {}, maxAgeMs, nowIso = new Date().toISOString() } = {}) {
  const shopTz = storeCfg.shopTz || storeCfg.timezone || 'UTC';
  const dates = [];
  for (let d = from; d <= to; d = shiftDay(d, 1)) dates.push(d);
  const same = new Set(dates.filter((d) => sameDay(d, shopTz, tz)));

  // Shopify's shop days: the answer where the clocks agree, the last resort elsewhere.
  // Live reads stay on for the agreeing days only.
  const base = await loadShopData(db, slug, from, to, {
    deps: same.size ? deps : {}, storeCfg: { ...storeCfg, shopTz }, ...(maxAgeMs ? { maxAgeMs } : {}),
  });
  if (!same.size) base.warnings = base.warnings.filter((w) => w !== 'shop_data_unavailable');
  const settled = new Set();
  try {
    for (const r of db.prepare('SELECT date FROM metrics_shop_daily WHERE store_slug = ? AND date BETWEEN ? AND ? AND schema_v = 2 AND finalized = 1').all(slug, from, to)) settled.add(r.date);
  } catch { /* table missing */ }

  const out = new Map();
  const nowMs = Date.parse(nowIso);
  let state = { ready: false };
  let ledger = new Map();
  try { state = ledgerState(db, slug); if (state.ready) ledger = ledgerShopDays(db, slug, from, to, tz); } catch { state = { ready: false }; }
  const fresh = ledgerFreshMs(state);
  const empty = { gross: 0, orders: 0, refunds: 0, appGross: 0, appOrders: 0, appRefunds: 0, list: [] };
  const fromLedger = (d) => entry({
    ...(ledger.get(d) || empty),
    // The ledger holds sales after discounts only. The day's discounts are a memo line
    // (they never change net sales): take Shopify's for the same date.
    discounts: base.shopByDay.get(d)?.online?.discounts ?? null,
    source: 'order_ledger', fetchedAt: new Date(Math.min(fresh, nowMs)).toISOString(),
  });
  const wait = [];
  for (const d of dates) {
    if (same.has(d) && settled.has(d) && base.shopByDay.has(d)) { out.set(d, base.shopByDay.get(d)); continue; }
    const { startMs, endMs } = dayRange(d, tz);
    const covered = state.ready && d >= state.covered_from && fresh > startMs;
    if (covered && fresh >= Math.min(endMs, nowMs - FRESH_MS)) { out.set(d, fromLedger(d)); continue; }
    if (same.has(d) && base.shopByDay.has(d)) { out.set(d, base.shopByDay.get(d)); continue; }
    wait.push({ d, covered, started: startMs <= nowMs });
  }
  let live = 0;
  for (const { d, covered, started } of wait.sort((a, b) => (a.d < b.d ? 1 : -1))) {
    if (started && !same.has(d) && deps.makeGraphql && live < LIVE_READS) {
      live += 1;
      try { out.set(d, await liveDay(db, slug, d, tz, deps)); continue; } catch (err) {
        if (!base.warnings.includes('shop_live_read_failed')) base.warnings.push('shop_live_read_failed');
        console.warn(`[metrics/clock] ${slug} ${d}: live read failed:`, err?.message || err);
      }
    }
    if (covered) { out.set(d, fromLedger(d)); continue; }
    if (base.shopByDay.has(d)) {
      out.set(d, { ...base.shopByDay.get(d), _source: `${base.shopByDay.get(d)._source || 'metrics_shop_daily'}:shop_day`, shop_provisional: true });
      continue;
    }
    if (!base.warnings.includes('shop_data_unavailable')) base.warnings.push('shop_data_unavailable');
  }
  return { shopByDay: out, warnings: base.warnings, source_status: base.source_status };
}

/**
 * Google spend per day on `tz` for an Ads account that keeps another zone, saved by the sync
 * (googleSync.js, one hourly query). Map(date → { spend_cad, clicks }); only days that differ.
 */
export function loadClockSpend(db, slug, { tz, adsTz, shopTz, from, to, currency = '' }) {
  const out = new Map();
  if (!adsTz || tz === adsTz) return out;
  const take = (rows) => {
    for (const r of rows) {
      if (currency && r.ads_currency && String(r.ads_currency).toUpperCase() !== String(currency).toUpperCase()) continue;
      if (!sameDay(r.date, tz, adsTz)) out.set(r.date, { spend_cad: Number(r.spend_ads) || 0, clicks: Number(r.clicks) || 0 });
    }
  };
  try {
    if (tz === shopTz) take(db.prepare("SELECT date, spend_ads, clicks, ads_currency FROM pnl_ads_shopday WHERE store_slug = ? AND channel = 'google' AND complete = 1 AND date BETWEEN ? AND ?").all(slug, from, to));
  } catch { /* table missing */ }
  try {
    take(db.prepare("SELECT date, spend_ads, clicks, ads_currency FROM ads_clock_daily WHERE store_slug = ? AND channel = 'google' AND tz = ? AND date BETWEEN ? AND ?").all(slug, tz, from, to));
  } catch { /* table missing */ }
  return out;
}
