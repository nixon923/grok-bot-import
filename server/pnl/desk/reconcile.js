// Order reconciliation: every Shopify order in a period, line by line against the
// supplier invoices. Shopify gives revenue, refunds and real processing fees by API
// (no statement needed); the supplier (WinWin / BuckyDrop) has no API, so its
// settlement PDFs dropped on the P&L page are what make each order's COGS exact.
//
// Pure SQLite reads + maths. Nothing here writes or calls an API.
import { getStoreConfig } from '../config.js';
import { getSettings } from './settings.js';
import { orderCogs, orderFee, orderKey } from './ledger.js';

const r2 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 100) / 100);
const DAY_MS = 86400000;

export const CHECKS = {
  shipped_no_invoice: 'Shipped 3+ days ago, no supplier invoice line',
  invoice_on_cancelled: 'Supplier billed a cancelled order: ask the supplier for credit',
  double_invoice: 'Order billed on more than one invoice',
  cost_gap: 'Invoiced cost is far from the Shopify unit cost',
  loss: 'Order loses money before ads',
  unmatched_line: 'Invoice line with no Shopify order',
};

/** Pure: ledger orders + refunds + invoice lines → per-order rows, checks and totals. */
export function reconcile({ orders = [], refunds = [], invoiceLines = [], settings = {}, cfg = {}, now = Date.now() }) {
  const target = Number(settings.cogs_target_pct) || 0;
  const gapPct = Number(settings.reconcile_cost_gap_pct ?? 0.25);
  const back = new Map();
  for (const r of refunds) back.set(r.order_id, (back.get(r.order_id) || 0) + Number(r.amount || 0));
  const inv = new Map();
  for (const l of invoiceLines) {
    const k = orderKey(l.order_name);
    if (!k) continue;
    const e = inv.get(k) || { cost: 0, invoices: new Set(), refs: new Set() };
    e.cost += Number(l.amount_store) || 0;
    e.invoices.add(l.invoice_id);
    if (l.ref) e.refs.add(l.ref);
    inv.set(k, e);
  }
  const rows = [];
  const tot = { orders: 0, revenue: 0, refunds: 0, fees: 0, fees_est: 0, cogs: 0, cogs_invoice: 0, cogs_shopify: 0, cogs_est: 0, profit: 0, invoiced: 0, shipped: 0, cancelled: 0 };
  for (const o of orders) {
    if (o.test) continue;
    const key = o.name_key || orderKey(o.name);
    const e = inv.get(key);
    const refunded = back.get(o.order_id) || 0;
    const fee = orderFee(o, settings, cfg);
    const c = orderCogs(o, e ? e.cost : undefined, refunded, target);
    const cancelled = Boolean(o.cancelled_at);
    const revenue = cancelled ? 0 : Number(o.net) || 0;
    const refund = cancelled ? 0 : refunded;
    const profit = revenue - refund - (fee?.fee || 0) - c.cogs;
    const checks = [];
    const shippedAgo = o.fulfilled_at ? (now - Date.parse(o.fulfilled_at)) / DAY_MS : 0;
    if (o.fulfilled_at && !e && !cancelled && shippedAgo >= 3) checks.push('shipped_no_invoice');
    if (e && cancelled) checks.push('invoice_on_cancelled');
    if (e && e.invoices.size > 1) checks.push('double_invoice');
    if (e && o.unit_cost > 0) {
      const gap = e.cost - Number(o.unit_cost);
      if (Math.abs(gap) >= 3 && Math.abs(gap) / Number(o.unit_cost) > gapPct) checks.push('cost_gap');
    }
    if (!cancelled && revenue > 0 && profit < 0) checks.push('loss');
    const status = cancelled ? 'cancelled' : refunded >= (Number(o.net) || 0) * 0.99 && refunded > 0 ? 'refunded' : refunded > 0 ? 'partly_refunded' : 'paid';
    rows.push({
      order: o.name,
      day: o.day,
      channel: o.channel,
      status,
      shipped: Boolean(o.fulfilled_at),
      revenue: r2(revenue),
      refunds: r2(refund),
      fees: r2(fee?.fee || 0),
      fees_exact: fee ? !fee.est : true,
      cogs: r2(c.cogs),
      cogs_source: c.kind, // invoice | shopify | est | none
      invoice_cost: e ? r2(e.cost) : null,
      invoice_refs: e ? [...e.refs].join(' ') : '',
      shopify_cost: o.unit_cost != null ? r2(o.unit_cost) : null,
      cogs_pct: revenue > 0 ? Math.round((c.cogs / revenue) * 10000) / 10000 : null,
      profit: r2(profit),
      checks,
    });
    tot.orders += 1;
    tot.revenue += revenue; tot.refunds += refund;
    tot.fees += fee?.fee || 0; if (fee?.est) tot.fees_est += fee.fee;
    tot.cogs += c.cogs;
    if (c.kind === 'invoice') { tot.cogs_invoice += c.cogs; tot.invoiced += 1; }
    else if (c.kind === 'shopify') tot.cogs_shopify += c.cogs;
    else if (c.kind === 'est') tot.cogs_est += c.cogs;
    if (o.fulfilled_at) tot.shipped += 1;
    if (cancelled) tot.cancelled += 1;
    tot.profit += profit;
  }
  for (const k of Object.keys(tot)) tot[k] = Number.isInteger(tot[k]) ? tot[k] : r2(tot[k]);
  return { rows, totals: tot };
}

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows, unmatched = []) {
  const head = ['order', 'day', 'channel', 'status', 'shipped', 'revenue', 'refunds', 'fees', 'fees_exact', 'cogs', 'cogs_source', 'invoice_cost', 'invoice_refs', 'shopify_cost', 'cogs_pct', 'profit', 'checks'];
  const out = [head.join(',')];
  for (const r of rows) out.push(head.map((h) => csvCell(Array.isArray(r[h]) ? r[h].join(' ') : r[h])).join(','));
  for (const u of unmatched) out.push(head.map((h) => csvCell({ order: u.order, invoice_cost: u.amount, invoice_refs: u.ref, checks: 'unmatched_line' }[h])).join(','));
  return `${out.join('\n')}\n`;
}

/** Orders of a store whose reporting day is in [from, to], reconciled against every invoice line on file. */
export function reconcileOrders(db, slug, from, to, { nowIso = new Date().toISOString() } = {}) {
  const settings = getSettings(db, slug);
  let cfg = {};
  try { cfg = getStoreConfig(slug, db); } catch { /* defaults */ }
  let orders = [];
  let refunds = [];
  let invoiceLines = [];
  let allKeys = new Set();
  try {
    orders = db.prepare('SELECT * FROM pnl_orders WHERE store_slug = ? AND day BETWEEN ? AND ? ORDER BY day, name').all(slug, from, to);
    refunds = db.prepare('SELECT r.* FROM pnl_order_refunds r JOIN pnl_orders o ON o.store_slug = r.store_slug AND o.order_id = r.order_id WHERE r.store_slug = ? AND o.day BETWEEN ? AND ?').all(slug, from, to);
    invoiceLines = db.prepare(`SELECT l.order_name, l.order_date, l.amount_store, l.invoice_id, i.ref FROM pnl_cogs_invoice_lines l
      LEFT JOIN pnl_cogs_invoices i ON i.id = l.invoice_id WHERE l.store_slug = ?`).all(slug);
    allKeys = new Set(db.prepare('SELECT name_key FROM pnl_orders WHERE store_slug = ?').all(slug).map((r) => r.name_key));
  } catch { /* ledger not set up */ }
  const { rows, totals } = reconcile({ orders, refunds, invoiceLines, settings, cfg, now: Date.parse(nowIso) });
  // Invoice lines dated in the period (or undated) whose order the ledger has never seen.
  const unmatched = invoiceLines
    .filter((l) => !allKeys.has(orderKey(l.order_name)) && (!l.order_date || (l.order_date >= from && l.order_date <= to)))
    .map((l) => ({ order: l.order_name, amount: r2(l.amount_store), ref: l.ref || '' }));
  const counts = Object.fromEntries(Object.keys(CHECKS).map((k) => [k, 0]));
  for (const r of rows) for (const c of r.checks) counts[c] += 1;
  counts.unmatched_line = unmatched.length;
  const live = totals.orders - totals.cancelled;
  return {
    store: slug, from, to,
    currency: cfg.currency || '',
    totals: {
      ...totals,
      invoiced_share: live > 0 ? Math.round((totals.invoiced / live) * 1000) / 1000 : null,
      fees_exact_share: totals.fees > 0 ? Math.round((1 - totals.fees_est / totals.fees) * 1000) / 1000 : null,
    },
    checks: Object.entries(CHECKS).map(([code, text]) => ({ code, text, n: counts[code] })).filter((c) => c.n),
    rows,
    exceptions: rows.filter((r) => r.checks.length),
    unmatched,
    sources: {
      shopify: 'Orders, refunds and Shopify Payments fees come from the Admin API on every Refresh. No statement upload needed.',
      supplier: 'Supplier cost has no API: drop the WinWin / BuckyDrop settlement PDFs on the P&L page (or paste lines) and each order becomes exact.',
      payouts: 'Cash: Shopify payouts are synced too (see pnl_payouts); bank deposits are matched in QuickBooks by the CFO routine.',
    },
    csv: toCsv(rows, unmatched),
  };
}
