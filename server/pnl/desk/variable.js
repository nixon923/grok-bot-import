// R111 variable costs: money that goes out because orders happen, but is not ad
// spend, COGS or a payment fee. chargeback.io alerts (auto-refund + US$15),
// AI image credits, phone top-ups, samples, contractors…
//
//   once        a dated bill: amount × qty on that day (chargeback.io bill, Kie top-up)
//   per_order   amount × orders (Online Store + Shop) each day
//   per_refund  amount × refunds each day (the order ledger counts them)
//   pct         share of revenue + Shop each day (amount 0.01 = 1%)
//
// The Shopify chargeback fee is already inside Fees (per-store dispute fee); it is
// shown next to these so every per-order cost is in one place, never added twice.
// Pure maths + SQLite reads/writes. No network.
import { fxRate } from './fx.js';
import { getStoreConfig } from '../config.js';
export { dayVariable } from './grid.js';

export const VAR_KINDS = ['once', 'per_order', 'per_refund', 'pct'];
export const VAR_CATEGORIES = ['chargebacks', 'apps', 'ai', 'phone', 'shipping', 'samples', 'contractors', 'other'];
const MONTH = /^\d{4}-\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);

function tableOk(db) {
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pnl_variable_costs'").get()); } catch { return false; }
}

export function listVariableCosts(db, slug) {
  if (!tableOk(db)) return [];
  return db.prepare("SELECT * FROM pnl_variable_costs WHERE store_slug = ? ORDER BY CASE kind WHEN 'once' THEN 1 ELSE 0 END, date DESC, id DESC").all(slug);
}

/** Validate one item → row, or { error }. */
export function variableRow(c = {}, currency = 'USD') {
  const name = String(c.name || '').trim().slice(0, 60);
  const kind = VAR_KINDS.includes(c.kind) ? c.kind : 'once';
  const amount = Number(c.amount);
  if (!name) return { error: 'name is required' };
  if (!Number.isFinite(amount) || amount < 0 || amount > 1e6) return { error: 'amount must be a non-negative number' };
  if (kind === 'pct' && amount > 1) return { error: 'pct is a share: 0.01 = 1%' };
  const qty = c.qty == null || c.qty === '' ? 1 : Number(c.qty);
  if (!(qty > 0) || qty > 10000) return { error: 'qty must be positive' };
  const date = DATE.test(String(c.date || '')) ? String(c.date) : '';
  if (kind === 'once' && !date) return { error: 'a one-off cost needs date YYYY-MM-DD' };
  const m = (v) => (MONTH.test(String(v || '')) ? String(v) : '');
  return {
    name, kind, amount, qty: kind === 'once' ? qty : 1,
    category: VAR_CATEGORIES.includes(c.category) ? c.category : '',
    currency: String(c.currency || currency || 'USD').toUpperCase().slice(0, 3),
    date: kind === 'once' ? date : '',
    start_month: kind === 'once' ? '' : m(c.start_month),
    end_month: kind === 'once' ? '' : m(c.end_month),
    note: String(c.note || '').slice(0, 200),
    ext_id: String(c.ext_id || '').slice(0, 80),
  };
}

/**
 * Add or update variable costs. Match: id → ext_id → same name (+ same date for one-offs).
 * Returns { added, updated, errors, ids }.
 */
export function upsertVariableCosts(db, slug, items = [], { source = 'desk' } = {}) {
  const cfg = getStoreConfig(slug, db);
  const now = new Date().toISOString();
  const res = { added: 0, updated: 0, errors: [], ids: [] };
  for (const [i, c] of (items || []).entries()) {
    const row = variableRow(c, cfg.currency);
    if (row.error) { res.errors.push({ i, error: row.error }); continue; }
    let found = null;
    if (c.id) found = db.prepare('SELECT id FROM pnl_variable_costs WHERE id = ? AND store_slug = ?').get(Number(c.id), slug);
    if (!found && row.ext_id) found = db.prepare('SELECT id FROM pnl_variable_costs WHERE store_slug = ? AND ext_id = ?').get(slug, row.ext_id);
    if (!found && !c.id) found = db.prepare('SELECT id FROM pnl_variable_costs WHERE store_slug = ? AND lower(name) = lower(?) AND kind = ? AND date = ?').get(slug, row.name, row.kind, row.date);
    const vals = [row.name, row.category, row.kind, row.amount, row.qty, row.currency, row.date, row.start_month, row.end_month, row.note, row.ext_id, source];
    if (found) {
      db.prepare('UPDATE pnl_variable_costs SET name = ?, category = ?, kind = ?, amount = ?, qty = ?, currency = ?, date = ?, start_month = ?, end_month = ?, note = ?, ext_id = ?, source = ? WHERE id = ?').run(...vals, found.id);
      res.updated += 1; res.ids.push(found.id);
    } else {
      const info = db.prepare('INSERT INTO pnl_variable_costs (name, category, kind, amount, qty, currency, date, start_month, end_month, note, ext_id, source, store_slug, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(...vals, slug, now);
      res.added += 1; res.ids.push(Number(info.lastInsertRowid));
    }
  }
  return res;
}

export function deleteVariableCost(db, slug, id) {
  if (!tableOk(db)) return false;
  return db.prepare('DELETE FROM pnl_variable_costs WHERE id = ? AND store_slug = ?').run(Number(id), slug).changes > 0;
}

const activeIn = (c, month) => (!c.start_month || month >= c.start_month) && (!c.end_month || month <= c.end_month);

/**
 * Day inputs for [from, to]: Map(date → { once, rules: [{ id, kind, amount }] }), amounts in store currency.
 * resolveDay turns rules into money with that day's orders / refunds / revenue.
 */
export function variableInputs(db, slug, from, to, currency) {
  const out = new Map();
  const costs = listVariableCosts(db, slug);
  if (!costs.length) return out;
  const get = (d) => { if (!out.has(d)) out.set(d, { once: 0, rules: [] }); return out.get(d); };
  const rate = new Map();
  const fx = (cur, month) => {
    const k = `${cur}|${month}`;
    if (!rate.has(k)) rate.set(k, cur === currency ? 1 : fxRate(db, cur, currency, month));
    return rate.get(k);
  };
  for (const c of costs) {
    if (c.kind === 'once') {
      if (c.date >= from && c.date <= to) get(c.date).once += Number(c.amount) * (Number(c.qty) || 1) * fx(c.currency, c.date.slice(0, 7));
      continue;
    }
    for (let d = from; d <= to; d = next(d)) {
      const m = d.slice(0, 7);
      if (!activeIn(c, m)) continue;
      get(d).rules.push({ id: c.id, kind: c.kind, amount: c.kind === 'pct' ? Number(c.amount) : Number(c.amount) * fx(c.currency, m) });
    }
  }
  return out;
}

/**
 * The month's variable costs in store currency, biggest first:
 * [{ id, name, category, kind, amount, qty, currency, monthly, basis, auto? }].
 * total: the month's resolved totals (orders, shop_orders, refund_count, revenue, shop_rev, cb_fees, va, other).
 */
export function variableBreakdown(db, slug, month, currency, total = {}, { disputeFee = 15 } = {}) {
  const orders = (total.orders || 0) + (total.shop_orders || 0);
  const refunds = total.refund_count || 0;
  const gross = (total.revenue || 0) + (total.shop_rev || 0);
  const out = [];
  for (const c of listVariableCosts(db, slug)) {
    let monthly = 0;
    let basis = '';
    const f = c.currency === currency ? 1 : fxRate(db, c.currency, currency, c.kind === 'once' ? c.date.slice(0, 7) : month);
    if (c.kind === 'once') {
      if (c.date.slice(0, 7) !== month) continue;
      monthly = Number(c.amount) * (Number(c.qty) || 1) * f;
      basis = (Number(c.qty) || 1) !== 1 ? `${+c.qty} × ${r2(Number(c.amount) * f)}` : c.date;
    } else {
      if (!activeIn(c, month)) continue;
      if (c.kind === 'per_order') { monthly = Number(c.amount) * f * orders; basis = `${orders} orders`; }
      else if (c.kind === 'per_refund') { monthly = Number(c.amount) * f * refunds; basis = `${refunds} refunds`; }
      else if (c.kind === 'pct') { monthly = Number(c.amount) * gross; basis = `${r2(Number(c.amount) * 100)}% of revenue`; }
    }
    out.push({ id: c.id, name: c.name, category: c.category || '', kind: c.kind, amount: c.amount, qty: c.qty, currency: c.currency, date: c.date, source: c.source, note: c.note, monthly: r2(monthly) || 0, basis });
  }
  if (total.va) out.push({ id: 'va', name: 'VA', category: 'contractors', kind: 'typed', monthly: r2(total.va), basis: 'typed in the sheet', auto: true });
  if (total.other) out.push({ id: 'other', name: 'Other (typed)', category: 'other', kind: 'typed', monthly: r2(total.other), basis: 'typed in the sheet', auto: true });
  // Already in Fees — shown so the owner sees it, never added to the total twice.
  if (total.cb_fees) {
    const n = disputeFee > 0 ? Math.round(total.cb_fees / disputeFee) : null;
    out.push({ id: 'cb_fees', name: 'Shopify chargeback fee', category: 'chargebacks', kind: 'auto', monthly: r2(total.cb_fees), basis: n ? `${n} × ${disputeFee} · in Fees` : 'in Fees', auto: true, in_fees: true });
  }
  return out.sort((a, b) => b.monthly - a.monthly);
}

function next(d) { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); }
