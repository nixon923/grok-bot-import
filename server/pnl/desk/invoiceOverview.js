// R114 invoice overview. One supplier invoice next to the Shopify orders it bills:
// what each order sold for, the cost the P&L had estimated before the bill
// (Shopify unit cost, else the COGS target %), the true cost on the bill, fees,
// refunds and profit before ads. Then per product: true cost per unit, COGS % at
// today's Shopify price and a code-only price verdict (charm price, never AI).
//
// SQLite only. Changing a price stays a separate, explicit click (products/apply).
import { getStoreConfig } from '../config.js';
import { getSettings } from './settings.js';
import { getInvoice } from './invoices.js';
import { orderCogs, orderFee, orderKey } from './ledger.js';
import { readCatalog, suggestPrice, unitEconomics } from './products.js';

const r2 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 100) / 100);
const r4 = (n) => (n == null || !Number.isFinite(Number(n)) ? null : Math.round(Number(n) * 10000) / 10000);

/**
 * Pure. invoiceLines: this invoice's lines; orders: Map(orderKey → ledger order);
 * lines: Map(order_id → pnl_order_lines); refunds: Map(order_id → amount);
 * otherInvoices: Map(orderKey → cost on other invoices); catalog: Map(product_id → row).
 */
export function buildInvoiceOverview({ invoiceLines = [], orders = new Map(), lines = new Map(), refunds = new Map(), otherInvoices = new Map(), catalog = new Map(), settings = {}, cfg = {}, metrics = {} }) {
  const target = Number(settings.cogs_target_pct) || 0;
  const priceTarget = Number(settings.price_target_pct) || target || 0.33;
  const low = Number(settings.cogs_low_pct) || 0.3;
  const high = Number(settings.cogs_high_pct) || 0.33;
  const mb = Number(metrics.mb_pct) || 0;

  // One bill can list an order on several lines (split shipments): sum per order.
  const billed = new Map();
  for (const l of invoiceLines) {
    const k = orderKey(l.order_name);
    if (!k) continue;
    const e = billed.get(k) || { name: l.order_name, cost: 0, product_cost: 0, ship: 0, duty: 0, split: false };
    e.cost += Number(l.amount_store) || 0;
    // Product / ship+fee / duty are in the invoice currency; keep the split as shares.
    e.product_cost += Number(l.product_cost) || 0;
    e.ship += Number(l.service_fee) || 0;
    e.duty += Number(l.duty) || 0;
    billed.set(k, e);
  }

  const rows = [];
  const unmatched = [];
  const products = new Map();
  const t = { orders: 0, revenue: 0, refunds: 0, fees: 0, est_cost: 0, true_cost: 0, profit: 0, cancelled: 0, refunded: 0, double_billed: 0, est_from_target: 0 };
  let splitP = 0; let splitS = 0; let splitD = 0;
  for (const [k, b] of billed) {
    const o = orders.get(k);
    if (!o) { unmatched.push({ order: b.name, cost: r2(b.cost) }); continue; }
    const refunded = refunds.get(o.order_id) || 0;
    const cancelled = Boolean(o.cancelled_at);
    const revenue = cancelled ? 0 : Number(o.net) || 0;
    const refund = cancelled ? 0 : refunded;
    const fee = orderFee(o, settings, cfg)?.fee || 0;
    // What the P&L used before this bill arrived.
    const est = orderCogs({ ...o, fulfilled_at: o.fulfilled_at || 'billed' }, undefined, refunded, target);
    const trueCost = b.cost + (otherInvoices.get(k) || 0);
    const profit = revenue - refund - fee - trueCost;
    const status = cancelled ? 'cancelled' : refunded > 0 && refunded >= revenue * 0.99 ? 'refunded' : refunded > 0 ? 'partly_refunded' : 'paid';
    const ls = (lines.get(o.order_id) || []).filter((l) => Number(l.qty) > 0);
    rows.push({
      order: o.name, day: o.day, created_at: o.created_at || '', status,
      items: ls.map((l) => ({
        product_id: l.product_id || '', title: catalog.get(l.product_id)?.title || l.product_title || l.sku || '', variant: l.variant_title || '', qty: Number(l.qty),
        sold: r2(Number(l.gross) || 0), unit_cost: Number(l.unit_cost) > 0 ? Number(l.unit_cost) : null, image: catalog.get(l.product_id)?.image || '',
      })),
      revenue: r2(revenue), refunds: r2(refund), fees: r2(fee),
      est_cost: r2(est.cogs), est_source: est.kind, // shopify | est
      true_cost: r2(trueCost), diff: r2(trueCost - est.cogs),
      other_invoices: r2(otherInvoices.get(k) || 0) || 0,
      cogs_pct: revenue > 0 ? r4(trueCost / revenue) : null,
      profit: r2(profit),
      max_cpa: r2(profit), // ad spend this order could carry and still break even
    });
    t.orders += 1;
    t.revenue += revenue; t.refunds += refund; t.fees += fee;
    t.est_cost += est.cogs; t.true_cost += trueCost; t.profit += profit;
    if (est.kind === 'est') t.est_from_target += 1;
    if (cancelled) t.cancelled += 1;
    if (status === 'refunded') t.refunded += 1;
    if (otherInvoices.get(k)) t.double_billed += 1;
    splitP += b.product_cost; splitS += b.ship; splitD += b.duty;
    if (cancelled || !ls.length) continue;

    // Split the bill across the order's products: by Shopify cost, else by line value.
    const grossSum = ls.reduce((s, l) => s + (Number(l.gross) || 0), 0);
    const netScale = grossSum > 0 ? (Number(o.net) || 0) / grossSum : 1;
    const costed = ls.every((l) => Number(l.unit_cost) > 0);
    const shopTotal = ls.reduce((s, l) => s + (Number(l.unit_cost) || 0) * Number(l.qty), 0);
    for (const l of ls) {
      const qty = Number(l.qty);
      const share = costed && shopTotal > 0 ? (Number(l.unit_cost) * qty) / shopTotal : grossSum > 0 ? (Number(l.gross) || 0) / grossSum : 1 / ls.length;
      const id = l.product_id || `t:${l.product_title}`;
      const p = products.get(id) || { product_id: l.product_id || '', title: l.product_title || l.sku || '', units: 0, gross: 0, net: 0, true_cost: 0, est_cost: 0, shopify_unit: null };
      p.units += qty;
      p.gross += Number(l.gross) || 0;
      p.net += (Number(l.gross) || 0) * netScale;
      p.true_cost += trueCost * share;
      p.est_cost += est.cogs * share;
      if (Number(l.unit_cost) > 0) p.shopify_unit = Number(l.unit_cost);
      products.set(id, p);
    }
  }

  const prods = [...products.values()].map((p) => {
    const cat = catalog.get(p.product_id) || null;
    const unitTrue = p.units ? p.true_cost / p.units : null;
    const grossUp = p.net > 0 ? p.gross / p.net : 1; // customer price ÷ what we keep (discounts, VAT)
    const soldAt = p.units ? p.gross / p.units : null;
    const priceNow = cat?.price_max > 0 ? Number(cat.price_max) : soldAt;
    const pctSold = p.net > 0 ? p.true_cost / p.net : null;
    const pctNow = unitTrue && priceNow ? unitTrue / (priceNow / grossUp) : pctSold;
    const verdict = pctNow == null ? '' : pctNow > high ? 'raise' : pctNow < low ? 'room' : 'ok';
    const sug = unitTrue ? suggestPrice(unitTrue, priceTarget, grossUp) : null;
    const suggested = sug && priceNow && Math.abs(sug - priceNow) >= 0.5 && ((verdict === 'raise' && sug > priceNow) || (verdict === 'room' && sug < priceNow)) ? sug : null;
    const shopifyNow = cat?.unit_cost > 0 ? Number(cat.unit_cost) : p.shopify_unit;
    const gap = unitTrue != null && shopifyNow ? unitTrue - shopifyNow : null;
    // One sale at today's price, before ads (same formula as the product price check).
    const now = unitEconomics(priceNow, unitTrue, grossUp);
    return {
      product_id: p.product_id, title: cat?.title || p.title, status: cat?.status || '', image: cat?.image || '',
      units: p.units, sold_at: r2(soldAt), price_now: r2(priceNow),
      est_unit: p.units ? r2(p.est_cost / p.units) : null, true_unit: r2(unitTrue),
      shopify_cost_now: r2(shopifyNow),
      cost_update: unitTrue && (shopifyNow == null || Math.abs(gap) >= Math.max(0.5, shopifyNow * 0.05)) ? r2(unitTrue) : null,
      cogs_pct_sold: r4(pctSold), cogs_pct_now: r4(pctNow),
      profit_before_ads: now?.profit ?? null,
      be_roas: now?.be_roas ?? null,
      verdict, suggested_price: suggested,
      suggested_pct: suggested && unitTrue ? r4(unitTrue / (suggested / grossUp)) : null,
    };
  }).sort((a, b) => ({ raise: 0, room: 1, ok: 2, '': 3 }[a.verdict] - { raise: 0, room: 1, ok: 2, '': 3 }[b.verdict]) || b.units - a.units);

  // Newest order first.
  rows.sort((a, b) => String(b.day).localeCompare(String(a.day)) || String(b.created_at).localeCompare(String(a.created_at)) || String(b.order).localeCompare(String(a.order)));
  const live = t.revenue;
  const be = t.profit > 0 && live > 0 ? r2((live * (1 + mb)) / t.profit) : null;
  const roasNow = Number(metrics.roas) > 0 ? r2(metrics.roas) : null;
  const splitSum = splitP + splitS + splitD;
  const summary = {
    orders: t.orders,
    lines: invoiceLines.length,
    unmatched: unmatched.length,
    unmatched_cost: r2(unmatched.reduce((s, u) => s + u.cost, 0)),
    cancelled: t.cancelled,
    refunded: t.refunded,
    double_billed: t.double_billed,
    est_from_target: t.est_from_target,
    revenue: r2(t.revenue),
    refunds: r2(t.refunds),
    fees: r2(t.fees),
    est_cost: r2(t.est_cost),
    true_cost: r2(t.true_cost),
    diff: r2(t.true_cost - t.est_cost), // + = the bill is more than the P&L estimated
    over: rows.filter((r) => r.diff >= 0.5).length,
    under: rows.filter((r) => r.diff <= -0.5).length,
    diff_pct: t.est_cost > 0 ? r4((t.true_cost - t.est_cost) / t.est_cost) : null,
    cogs_pct_est: live > 0 ? r4(t.est_cost / live) : null,
    cogs_pct_true: live > 0 ? r4(t.true_cost / live) : null,
    cogs_target: r4(priceTarget),
    profit_before_ads: r2(t.profit),
    profit_per_order: t.orders ? r2(t.profit / t.orders) : null,
    avg_order: t.orders ? r2(t.revenue / t.orders) : null,
    be_roas: be,
    roas_now: roasNow,
    cost_split: splitSum > 0 ? { product: r4(splitP / splitSum), ship: r4(splitS / splitSum), duty: r4(splitD / splitSum) } : null,
    raise: prods.filter((p) => p.verdict === 'raise').length,
    room: prods.filter((p) => p.verdict === 'room').length,
  };
  summary.verdict = verdictText(summary);
  return { summary, orders: rows, products: prods, unmatched };
}

/** One plain sentence on what the bill says about pricing. */
export function verdictText(s) {
  if (!s.orders) return 'No Shopify orders matched this bill yet.';
  const pct = (v) => `${Math.round(v * 1000) / 10}%`;
  const parts = [];
  if (s.cogs_pct_true != null && s.cogs_target) {
    if (s.cogs_pct_true > s.cogs_target + 0.02) parts.push(`Product cost is ${pct(s.cogs_pct_true)} of revenue, above the ${pct(s.cogs_target)} target`);
    else if (s.cogs_pct_true < s.cogs_target - 0.05) parts.push(`Product cost is ${pct(s.cogs_pct_true)} of revenue, well under the ${pct(s.cogs_target)} target`);
    else parts.push(`Product cost is ${pct(s.cogs_pct_true)} of revenue, on target`);
  }
  if (s.diff_pct != null && Math.abs(s.diff_pct) >= 0.05) parts.push(`the bill is ${pct(Math.abs(s.diff_pct))} ${s.diff > 0 ? 'more' : 'less'} than estimated`);
  if (s.be_roas != null && s.roas_now != null) parts.push(s.roas_now >= s.be_roas ? `ROAS ${s.roas_now} covers the ${s.be_roas} break-even` : `ROAS ${s.roas_now} is under the ${s.be_roas} break-even`);
  else if (s.profit_before_ads != null && s.profit_before_ads <= 0) parts.push('these orders lose money before ads');
  let out = parts.join('; ');
  out = out ? `${out[0].toUpperCase()}${out.slice(1)}.` : '';
  if (s.raise) out += ` ${s.raise} product${s.raise === 1 ? '' : 's'} to raise.`;
  else if (s.room) out += ` ${s.room} product${s.room === 1 ? '' : 's'} with room to lower.`;
  return out.trim();
}

/** Overview for a saved invoice. metrics: store ROAS / fee / refund / MB shares (metricsFromMonth). */
export function invoiceOverview(db, id, { metrics = {} } = {}) {
  const inv = getInvoice(db, Number(id));
  if (!inv) return null;
  const slug = inv.store_slug;
  const settings = getSettings(db, slug);
  let cfg = {};
  try { cfg = getStoreConfig(slug, db); } catch { /* defaults */ }
  const keys = [...new Set(inv.lines.map((l) => orderKey(l.order_name)).filter(Boolean))];
  const orders = new Map();
  const lines = new Map();
  const refunds = new Map();
  const otherInvoices = new Map();
  try {
    const oq = db.prepare('SELECT * FROM pnl_orders WHERE store_slug = ? AND name_key = ? LIMIT 1');
    const lq = db.prepare('SELECT * FROM pnl_order_lines WHERE store_slug = ? AND order_id = ? ORDER BY idx');
    const rq = db.prepare('SELECT SUM(amount) s FROM pnl_order_refunds WHERE store_slug = ? AND order_id = ?');
    for (const k of keys) {
      const o = oq.get(slug, k);
      if (!o || o.test) continue;
      orders.set(k, o);
      lines.set(o.order_id, lq.all(slug, o.order_id));
      refunds.set(o.order_id, Number(rq.get(slug, o.order_id)?.s) || 0);
    }
    for (const r of db.prepare('SELECT order_name, amount_store FROM pnl_cogs_invoice_lines WHERE store_slug = ? AND invoice_id != ?').all(slug, inv.id)) {
      const k = orderKey(r.order_name);
      if (orders.has(k)) otherInvoices.set(k, (otherInvoices.get(k) || 0) + (Number(r.amount_store) || 0));
    }
  } catch { /* ledger not set up */ }
  const out = buildInvoiceOverview({ invoiceLines: inv.lines, orders, lines, refunds, otherInvoices, catalog: readCatalog(db, slug), settings, cfg, metrics });
  return {
    invoice: { id: inv.id, ref: inv.ref, supplier: inv.supplier, invoice_date: inv.invoice_date, currency: inv.currency, total: inv.total, store: slug },
    currency: cfg.currency || '',
    ...out,
  };
}
