// R111 invoice ↔ order match. "Orders" are what customers bought (Shopify order
// ledger). "Invoices" are what the supplier charged to buy and ship each order.
// Every invoice line names an order: the order's COGS becomes the invoice amount
// (exact), and the order's products (at the price they sold for, before order
// discounts) get that cost per unit — which feeds the product price check.
//
// Per order: invoiced, missing (shipped, no invoice yet), waiting (not shipped),
// cancelled. Invoice lines with no order in the ledger are listed to fix.
// SQLite only.
import { orderCogs, orderKey } from './ledger.js';
import { readCatalog } from './products.js';
import { getSettings } from './settings.js';

const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000);

/** Lines saved before their order reached the ledger: attach the order day now. Returns rows changed. */
export function rematchInvoiceLines(db, slug) {
  try {
    const rows = db.prepare("SELECT id, order_name FROM pnl_cogs_invoice_lines WHERE store_slug = ? AND date_source != 'order'").all(slug);
    if (!rows.length) return 0;
    const day = db.prepare('SELECT day FROM pnl_orders WHERE store_slug = ? AND name_key = ? LIMIT 1');
    const up = db.prepare("UPDATE pnl_cogs_invoice_lines SET order_date = ?, date_source = 'order' WHERE id = ?");
    let n = 0;
    for (const r of rows) {
      const d = day.get(slug, orderKey(r.order_name))?.day;
      if (d) { up.run(d, r.id); n += 1; }
    }
    return n;
  } catch { return 0; }
}

function linesByOrder(db, slug, orderIds) {
  const out = new Map();
  if (!orderIds.length) return out;
  const q = db.prepare('SELECT * FROM pnl_order_lines WHERE store_slug = ? AND order_id = ? ORDER BY idx');
  for (const id of orderIds) out.set(id, q.all(slug, id));
  return out;
}

function invoiceByOrder(db, slug) {
  const out = new Map();
  try {
    for (const r of db.prepare('SELECT l.order_name, l.amount_store, l.product, i.ref, i.id invoice_id FROM pnl_cogs_invoice_lines l JOIN pnl_cogs_invoices i ON i.id = l.invoice_id WHERE l.store_slug = ?').all(slug)) {
      const k = orderKey(r.order_name);
      const cur = out.get(k) || { amount: 0, refs: new Set(), invoice_id: r.invoice_id, product: '' };
      cur.amount += Number(r.amount_store) || 0;
      if (r.ref) cur.refs.add(r.ref);
      if (r.product && !cur.product) cur.product = r.product;
      out.set(k, cur);
    }
  } catch { /* none */ }
  return out;
}

/** One order against its invoice. Pure. target: COGS % the P&L uses when Shopify has no cost. */
export function orderMatch(o, lines = [], inv = null, refunded = 0, catalog = new Map(), target = 0) {
  const items = lines.filter((l) => Number(l.qty) > 0).map((l) => ({
    product_id: l.product_id, title: l.product_title || l.sku || '', variant: l.variant_title || '', qty: Number(l.qty),
    sold: r2(Number(l.gross) || 0), unit_cost: l.unit_cost > 0 ? Number(l.unit_cost) : null,
    status: catalog.get(l.product_id)?.status || '', image: catalog.get(l.product_id)?.image || '',
  }));
  const costed = items.length && items.every((i) => i.unit_cost != null);
  const shopifyCost = costed ? r2(items.reduce((s, i) => s + i.unit_cost * i.qty, 0)) : (o.unit_cost != null ? r2(Number(o.unit_cost)) : null);
  const sold = r2(items.reduce((s, i) => s + i.sold, 0));
  const invoice = inv ? r2(inv.amount) : null;
  const net = Number(o.net) || 0;
  let state;
  if (o.cancelled_at) state = invoice != null ? 'cancelled_shipped' : 'cancelled';
  else if (invoice != null) state = 'invoiced';
  else if (o.fulfilled_at) state = 'missing';
  else if (refunded >= net * 0.99 && refunded > 0) state = 'refunded';
  else state = 'waiting';
  const gap = invoice != null && shopifyCost != null ? r2(invoice - shopifyCost) : null;
  // What the P&L counted before the bill: Shopify's unit cost, else the COGS target %.
  const est = orderCogs({ ...o, fulfilled_at: o.fulfilled_at || 'est' }, undefined, refunded, target);
  const estCost = est.kind === 'none' ? null : r2(est.cogs);
  return {
    order_id: o.order_id, name: o.name, day: o.day, created_at: o.created_at || '', channel: o.channel, net: r2(net), sold, items,
    est_cost: estCost, est_source: est.kind, // shopify | est (target %)
    diff: invoice != null && estCost != null ? r2(invoice - estCost) : null, // + paid more than estimated
    invoice, invoice_ref: inv ? [...inv.refs].join(', ') : '', invoices: inv?.refs?.size || 0, shopify_cost: shopifyCost, gap,
    gap_flag: gap != null && Math.abs(gap) >= Math.max(2, (shopifyCost || 0) * 0.2),
    cogs_pct: invoice != null && net > 0 ? r4(invoice / net) : null, state,
    fulfilled_at: o.fulfilled_at || '', refunded: r2(refunded) || 0,
  };
}

/** The month's orders matched against supplier invoices. */
export function invoiceMatch(db, slug, month) {
  const rematched = rematchInvoiceLines(db, slug);
  let orders = [];
  // Newest first.
  try { orders = db.prepare("SELECT * FROM pnl_orders WHERE store_slug = ? AND day LIKE ? AND test = 0 ORDER BY day DESC, created_at DESC, name DESC").all(slug, `${month}%`); } catch { orders = []; }
  const target = Number(getSettings(db, slug).cogs_target_pct) || 0;
  const lines = linesByOrder(db, slug, orders.map((o) => o.order_id));
  const invs = invoiceByOrder(db, slug);
  const catalog = readCatalog(db, slug);
  const refunds = new Map();
  try {
    for (const r of db.prepare('SELECT order_id, SUM(amount) s FROM pnl_order_refunds WHERE store_slug = ? GROUP BY order_id').all(slug)) refunds.set(r.order_id, Number(r.s) || 0);
  } catch { /* none */ }
  const rows = orders.map((o) => orderMatch(o, lines.get(o.order_id) || [], invs.get(o.name_key || orderKey(o.name)) || null, refunds.get(o.order_id) || 0, catalog, target));

  // Invoice lines whose order is not in the ledger (typo, other store, or not synced yet).
  let unmatched = [];
  try {
    const known = new Set(db.prepare('SELECT name_key FROM pnl_orders WHERE store_slug = ?').all(slug).map((r) => r.name_key));
    unmatched = db.prepare(`SELECT l.id, l.order_name, l.amount_store amount, l.order_date, l.product, i.ref, i.invoice_date FROM pnl_cogs_invoice_lines l
      JOIN pnl_cogs_invoices i ON i.id = l.invoice_id WHERE l.store_slug = ? AND (l.order_date LIKE ? OR (l.order_date = '' AND i.invoice_date LIKE ?))`)
      .all(slug, `${month}%`, `${month}%`).filter((l) => !known.has(orderKey(l.order_name))).map((l) => ({ ...l, amount: r2(l.amount) }));
  } catch { unmatched = []; }

  const count = (s) => rows.filter((r) => r.state === s).length;
  const inv = rows.filter((r) => r.invoice != null && !r.state.startsWith('cancelled'));
  const invCost = inv.reduce((s, r) => s + r.invoice, 0);
  const invNet = inv.reduce((s, r) => s + r.net, 0);
  const invShop = inv.filter((r) => r.shopify_cost != null);
  const billed = inv.filter((r) => r.est_cost != null);
  const billedEst = billed.reduce((s, r) => s + r.est_cost, 0);
  const billedAct = billed.reduce((s, r) => s + r.invoice, 0);
  return {
    month,
    rematched,
    summary: {
      orders: rows.length,
      invoiced: count('invoiced'),
      missing: count('missing'),
      waiting: count('waiting'),
      refunded: count('refunded'),
      cancelled: count('cancelled') + count('cancelled_shipped'),
      cancelled_shipped: count('cancelled_shipped'),
      unmatched: unmatched.length,
      invoiced_cost: r2(invCost),
      invoiced_revenue: r2(invNet),
      cogs_pct: invNet > 0 ? r4(invCost / invNet) : null,
      shopify_cost: r2(invShop.reduce((s, r) => s + r.shopify_cost, 0)),
      invoice_vs_shopify: r2(invShop.reduce((s, r) => s + r.invoice - r.shopify_cost, 0)),
      gaps: rows.filter((r) => r.gap_flag).length,
      // Billed orders: what the P&L estimated vs what the supplier charged (+ = paid more).
      billed_est: r2(billedEst),
      billed_actual: r2(billedAct),
      billed_diff: r2(billedAct - billedEst),
      billed_diff_pct: billedEst > 0 ? r4((billedAct - billedEst) / billedEst) : null,
      over: billed.filter((r) => r.diff >= 0.5).length,
      under: billed.filter((r) => r.diff <= -0.5).length,
    },
    orders: rows,
    unmatched,
  };
}

/** One saved invoice with each line's order (products, sold price, Shopify cost). */
export function enrichInvoice(db, slug, invoice) {
  if (!invoice) return invoice;
  const byKey = db.prepare('SELECT * FROM pnl_orders WHERE store_slug = ? AND name_key = ? LIMIT 1');
  const lineQ = db.prepare('SELECT * FROM pnl_order_lines WHERE store_slug = ? AND order_id = ? ORDER BY idx');
  const catalog = readCatalog(db, slug);
  const lines = invoice.lines.map((l) => {
    const o = byKey.get(slug, orderKey(l.order_name));
    if (!o) return { ...l, match: null };
    const m = orderMatch(o, lineQ.all(slug, o.order_id), { amount: Number(l.amount_store) || 0, refs: new Set() }, 0, catalog, Number(getSettings(db, slug).cogs_target_pct) || 0);
    return { ...l, match: { day: m.day, net: m.net, sold: m.sold, items: m.items, shopify_cost: m.shopify_cost, gap: m.gap, gap_flag: m.gap_flag, cogs_pct: m.cogs_pct, cancelled: Boolean(o.cancelled_at) } };
  });
  return { ...invoice, lines, matched: lines.filter((l) => l.match).length };
}
