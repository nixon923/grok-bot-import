// R113: what happened to Shopify's medium-risk orders. For a month and the month
// before: how many turned into a chargeback, a return / refund after shipping, or
// were cancelled before shipping, against the store's other orders.
//
// SQLite only. Risk level comes from the order ledger (pnl_orders.risk_level, read on
// Refresh) plus the support desk's order checks (cs_order_checks). Chargebacks come
// from the Shopify Payments disputes cache (store_disputes, refreshed with the
// snapshots). Card chargebacks can arrive up to 120 days after the order, so a month
// is only final once its last order is 120 days old.
import { dayInZone } from '../../ads/shopify.js';
import { getStoreConfig } from '../config.js';
import { addDays, monthDays } from './grid.js';
import { orderKey } from './ledger.js';

export const CHARGEBACK_WINDOW_DAYS = 120;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const share = (a, b) => (b ? Math.round((a / b) * 10000) / 10000 : null);

function prevMonth(m) {
  const [y, mm] = m.split('-').map(Number);
  return new Date(Date.UTC(y, mm - 2, 1)).toISOString().slice(0, 7);
}

function safeAll(db, sql, args) {
  try { return db.prepare(sql).all(...args); } catch { return []; }
}

/** Disputes per order key. */
function disputesByOrder(db, slug) {
  const out = new Map();
  for (const d of safeAll(db, `SELECT order_name, status, type, amount, initiated_at FROM store_disputes
    WHERE store_slug = ? AND dispute_id != '_cache_empty_' AND order_name IS NOT NULL`, [slug])) {
    const k = orderKey(d.order_name);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(d);
  }
  return out;
}

/** cs_order_checks rows for the store, by order id. */
function orderChecks(db, slug) {
  const out = new Map();
  for (const c of safeAll(db, 'SELECT order_id, risk_level, status FROM cs_order_checks WHERE store_slug = ?', [slug])) out.set(String(c.order_id), c);
  return out;
}

/**
 * Outcome of one order. Priority: chargeback > returned > cancelled > clean.
 * returned  = money given back after the order shipped (return / refund)
 * cancelled = cancelled, or refunded before it shipped
 */
export function orderOutcome(o, refunds = [], disputes = []) {
  if (disputes.length) return 'chargeback';
  const refunded = refunds.reduce((a, r) => a + (r.amount || 0), 0);
  if (o.cancelled_at) return 'cancelled';
  if (refunded > 0) {
    const shipped = o.fulfilled_at && refunds.some((r) => !r.created_at || r.created_at >= o.fulfilled_at);
    return shipped ? 'returned' : 'cancelled';
  }
  return 'clean';
}

function emptyStats() {
  return { orders: 0, revenue: 0, chargeback: 0, chargeback_amount: 0, returned: 0, refunded_amount: 0, cancelled: 0, clean: 0 };
}

function addTo(s, o, outcome, refundAmt, disputeAmt) {
  s.orders += 1;
  s.revenue += o.net || 0;
  s[outcome] += 1;
  if (outcome === 'chargeback') s.chargeback_amount += disputeAmt;
  if (outcome === 'returned' || outcome === 'chargeback') s.refunded_amount += refundAmt;
}

function finish(s) {
  return {
    ...s,
    revenue: r2(s.revenue),
    chargeback_amount: r2(s.chargeback_amount),
    refunded_amount: r2(s.refunded_amount),
    chargeback_rate: share(s.chargeback, s.orders),
    returned_rate: share(s.returned, s.orders),
    bad_rate: share(s.chargeback + s.returned, s.orders),
  };
}

/** One month for one store. */
export function riskMonth(db, slug, month, { today, disputes, checks } = {}) {
  const days = monthDays(month);
  const from = days[0];
  const to = days[days.length - 1];
  const orders = safeAll(db, `SELECT order_id, name, name_key, day, created_at, net, cancelled_at, fulfilled_at, risk_level
    FROM pnl_orders WHERE store_slug = ? AND day >= ? AND day <= ? AND test = 0 ORDER BY day, created_at`, [slug, from, to]);
  const refunds = new Map();
  for (const r of safeAll(db, `SELECT r.order_id, r.amount, r.created_at FROM pnl_order_refunds r
    JOIN pnl_orders o ON o.store_slug = r.store_slug AND o.order_id = r.order_id
    WHERE r.store_slug = ? AND o.day >= ? AND o.day <= ?`, [slug, from, to])) {
    if (!refunds.has(r.order_id)) refunds.set(r.order_id, []);
    refunds.get(r.order_id).push(r);
  }
  const medium = emptyStats();
  const other = emptyStats();
  const list = [];
  let known = 0;
  for (const o of orders) {
    const check = checks.get(String(o.order_id));
    const level = o.risk_level || (check?.risk_level ? String(check.risk_level) : '');
    if (level) known += 1;
    const rs = refunds.get(o.order_id) || [];
    const ds = disputes.get(o.name_key || orderKey(o.name)) || [];
    const outcome = orderOutcome(o, rs, ds);
    const refundAmt = rs.reduce((a, r) => a + (r.amount || 0), 0);
    const disputeAmt = ds.reduce((a, d) => a + (Number(d.amount) || 0), 0);
    if (level === 'medium') {
      addTo(medium, o, outcome, refundAmt, disputeAmt);
      list.push({
        order: o.name, day: o.day, revenue: r2(o.net), outcome,
        refunded: r2(refundAmt),
        dispute: ds.length ? { amount: r2(disputeAmt) || null, status: String(ds[0].status || '').toLowerCase(), type: String(ds[0].type || '').toLowerCase() } : null,
        check: check?.status || '',
        window_ends: addDays(o.day, CHARGEBACK_WINDOW_DAYS),
      });
    } else if (level) addTo(other, o, outcome, refundAmt, disputeAmt);
  }
  const windowEnds = addDays(to, CHARGEBACK_WINDOW_DAYS);
  const open = list.filter((x) => x.window_ends > today).length;
  return {
    month,
    from,
    to,
    orders: orders.length,
    risk_known: known,
    medium: finish(medium),
    other: finish(other),
    // Card chargebacks can come up to 120 days after the order.
    window_ends: windowEnds,
    window_open: windowEnds > today,
    medium_in_window: open,
    list: list.sort((a, b) => (a.outcome === 'clean') - (b.outcome === 'clean') || a.day.localeCompare(b.day)),
  };
}

/** The month and the month before. */
export function riskOutcomes(db, slug, month, { nowIso = new Date().toISOString() } = {}) {
  const cfg = getStoreConfig(slug, db);
  const today = dayInZone(nowIso, cfg.timezone || 'UTC');
  const disputes = disputesByOrder(db, slug);
  const checks = orderChecks(db, slug);
  const fetched = safeAll(db, 'SELECT MAX(fetched_at) AS at, MAX(amounts_available) AS amounts FROM store_disputes WHERE store_slug = ?', [slug])[0] || {};
  const months = [month, prevMonth(month)].map((m) => riskMonth(db, slug, m, { today, disputes, checks }));
  return {
    store: slug,
    currency: cfg.currency,
    today,
    window_days: CHARGEBACK_WINDOW_DAYS,
    disputes_synced_at: fetched.at || null,
    disputes_amounts: fetched.at ? Boolean(fetched.amounts) : null,
    months,
  };
}
