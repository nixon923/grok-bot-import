// R108 order ledger. One row per Shopify order, synced incrementally by
// updated_at (sorted ascending, so a capped run resumes where it stopped).
// A normal refresh is one Admin GraphQL call; the first run backfills.
//
// Everything the P&L needs per order lives here: Online Store vs Shop channel,
// net revenue (after discounts, ex tax), refunds by refund day, cancellation and
// fulfilment (for "cancelled before ship = no COGS"), Shopify unit cost and real
// Shopify Payments fees.
//
// `day` is the order's (or refund's) day on the reporting clock (server/lib/reportingDay.js);
// desk/clock.js recomputes it from created_at when that time zone changes.
import { dayInZone, makeGraphql } from '../../ads/shopify.js';
import { dayOf, dayStart, firstFullDay, getReportingTz } from '../../lib/reportingDay.js';
import { getStore } from '../../db.js';
import { getStoreConfig } from '../config.js';
import { ensureSavedDays } from './clock.js';

export const LEDGER_START = '2026-08-01T00:00:00Z';
const PAGE_SIZE = 20; // query cost stays under Shopify's 1000-point cap
const DEFAULT_MAX_PAGES = 25;

const num = (v) => { const n = parseFloat(v ?? 0); return Number.isFinite(n) ? n : 0; };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** "#ABAY 2588" / "abay2588" → "ABAY2588" (join key for invoices and attribution). */
export function orderKey(name) {
  return String(name || '').toUpperCase().replace(/[#\s]/g, '');
}

// TransactionFee: `amount` is the whole fee (rate × amount + flat). There is no
// `rateFee` field — asking for it failed the query and silently switched every
// store to estimates (fixed in R109). Payout / local-currency conversion fees are
// separate fee rows, so real fees are exact and nothing is added on top.
const FEES = 'fees { type rateName amount { amount currencyCode } flatFee { amount currencyCode } taxAmount { amount currencyCode } }';
/** Bump to re-read every order once (new fields or a fixed fee read). */
// v3 (R110): tax lines, so Canadian GST/HST collected is known per order.
// v4 (R113): Shopify's fraud risk level per order (medium-risk outcomes box).
export const LEDGER_VERSION = 4;
const RISK = 'risk { recommendation assessments { riskLevel } }';
export function ledgerQuery(withFees = true, withRisk = true) {
  return `query PnlLedger($cursor: String, $q: String!) {
  orders(first: ${PAGE_SIZE}, after: $cursor, query: $q, sortKey: UPDATED_AT) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id name createdAt updatedAt cancelledAt test sourceName taxesIncluded presentmentCurrencyCode
      app { name }
      subtotalPriceSet { shopMoney { amount } }
      totalPriceSet { shopMoney { amount } }
      totalTaxSet { shopMoney { amount } }
      taxLines { title rate priceSet { shopMoney { amount } } }
      fulfillments(first: 2) { createdAt }
      lineItems(first: 6) { nodes { quantity title sku discountedTotalSet { shopMoney { amount } } variant { id title product { id title } inventoryItem { id unitCost { amount } } } } }
      refunds { id createdAt totalRefundedSet { shopMoney { amount } } }
      transactions(first: 4) { kind status gateway ${withFees ? FEES : ''} }
      ${withRisk ? RISK : ''}
    }
  }
}`;
}

/** One TransactionFee → its total in the fee currency (incl. tax on the fee). */
export function feeAmount(f) {
  const total = f?.amount?.amount != null ? num(f.amount.amount) : num(f?.flatFee?.amount);
  return total + num(f?.taxAmount?.amount);
}
/** Payout or local-currency conversion fee row (international_currency_payout_fee, currency_conversion_fee…). */
export function isFxFee(f) {
  return /conversion|payout|currency/i.test(`${f?.type || ''} ${f?.rateName || ''}`);
}

/**
 * Canadian sales tax on one order, in shop currency (R110, for the GST34).
 * gst = GST + HST (federal, what the GST return reports); pst = PST / QST / RST
 * (provincial, filed separately or not at all). Other countries' tax is ignored.
 */
export function canadaTax(taxLines = []) {
  let gst = 0;
  let pst = 0;
  for (const t of taxLines || []) {
    const title = String(t?.title || '');
    const amt = num(t?.priceSet?.shopMoney?.amount);
    if (/\b(GST|HST)\b/i.test(title)) gst += amt;
    else if (/\b(PST|QST|RST|TVQ)\b/i.test(title)) pst += amt;
  }
  return { gst: r2(gst), pst: r2(pst) };
}

/**
 * Shopify's fraud analysis → 'high' | 'medium' | 'low', or '' when the order
 * was read without risk (old token, or not re-read yet).
 */
export function orderRiskLevel(order) {
  const risk = order?.risk;
  if (!risk) return '';
  if (!(risk.assessments || []).length && !['CANCEL', 'INVESTIGATE'].includes(String(risk.recommendation || '').toUpperCase())) return ''; // not assessed yet
  const levels = (risk.assessments || []).map((a) => String(a?.riskLevel || '').toUpperCase());
  const rec = String(risk.recommendation || '').toUpperCase();
  if (levels.includes('HIGH') || rec === 'CANCEL') return 'high';
  if (levels.includes('MEDIUM') || rec === 'INVESTIGATE') return 'medium';
  return 'low';
}

/** Shop app vs everything else (Online Store, draft orders, …). */
export function channelOf(order) {
  const app = String(order?.app?.name || '').toLowerCase();
  const src = String(order?.sourceName || '').toLowerCase();
  if (src === 'shop_app' || app === 'shop' || app.includes('shop app')) return 'shop';
  return 'online';
}

/** Pure: one GraphQL order → ledger row + refunds. */
export function orderRow(order, { tz = 'UTC', currency = 'USD' } = {}) {
  const subtotal = num(order.subtotalPriceSet?.shopMoney?.amount);
  const tax = num(order.totalTaxSet?.shopMoney?.amount);
  const net = r2(order.taxesIncluded ? Math.max(0, subtotal - tax) : subtotal);
  let unitCost = 0;
  let missing = 0;
  let anyCost = false;
  const lines = [];
  for (const li of order.lineItems?.nodes || []) {
    const c = li.variant?.inventoryItem?.unitCost?.amount;
    const qty = Number(li.quantity) || 0;
    if (c != null && num(c) > 0) { unitCost += qty * num(c); anyCost = true; }
    else missing += num(li.discountedTotalSet?.shopMoney?.amount);
    lines.push({
      product_id: String(li.variant?.product?.id || ''),
      product_title: String(li.variant?.product?.title || li.title || '').slice(0, 160),
      variant_id: String(li.variant?.id || ''),
      variant_title: String(li.variant?.title || '').slice(0, 80),
      inventory_item_id: String(li.variant?.inventoryItem?.id || ''),
      sku: String(li.sku || '').slice(0, 60),
      qty,
      gross: r2(num(li.discountedTotalSet?.shopMoney?.amount)),
      unit_cost: c != null && num(c) > 0 ? r2(num(c)) : null,
    });
  }
  let fees = 0;
  let feesKnown = false;
  let fxFee = false;
  let gateway = '';
  for (const t of order.transactions || []) {
    const kind = String(t.kind || '').toUpperCase();
    if (!['SALE', 'CAPTURE'].includes(kind) || String(t.status || '').toUpperCase() !== 'SUCCESS') continue;
    gateway = gateway || String(t.gateway || '');
    for (const f of t.fees || []) {
      const cur = f.amount?.currencyCode || f.flatFee?.currencyCode;
      if (cur && cur !== currency) continue; // other settlement currency: estimate instead
      fees += feeAmount(f);
      feesKnown = true;
      if (isFxFee(f)) fxFee = true;
    }
  }
  const ca = canadaTax(order.taxLines);
  const fulfilled = (order.fulfillments || []).map((f) => f.createdAt).filter(Boolean).sort()[0] || '';
  const row = {
    order_id: String(order.id || ''),
    name: String(order.name || ''),
    name_key: orderKey(order.name),
    day: order.createdAt ? dayInZone(order.createdAt, tz) : '',
    created_at: String(order.createdAt || ''),
    updated_at: String(order.updatedAt || ''),
    channel: channelOf(order),
    net,
    total: r2(num(order.totalPriceSet?.shopMoney?.amount)),
    tax: r2(tax),
    cancelled_at: String(order.cancelledAt || ''),
    fulfilled_at: fulfilled,
    unit_cost: anyCost ? r2(unitCost) : null,
    cost_missing_value: r2(missing),
    fees_real: feesKnown ? r2(fees) : null,
    fx_fee_real: fxFee ? 1 : 0,
    gateway,
    test: order.test ? 1 : 0,
    presentment: String(order.presentmentCurrencyCode || currency),
    gst: ca.gst,
    pst: ca.pst,
    risk_level: orderRiskLevel(order),
  };
  const refunds = (order.refunds || []).map((r) => ({
    refund_id: String(r.id || ''),
    order_id: row.order_id,
    day: r.createdAt ? dayInZone(r.createdAt, tz) : '',
    amount: r2(num(r.totalRefundedSet?.shopMoney?.amount)),
    created_at: String(r.createdAt || ''),
  })).filter((r) => r.refund_id && r.amount > 0);
  return { row, refunds, lines };
}

function readState(db, slug) {
  try {
    const r = db.prepare('SELECT value FROM pnl_desk_state WHERE key = ?').get(`ledger:${slug}`);
    return r ? JSON.parse(r.value || '{}') : {};
  } catch { return {}; }
}
function writeState(db, slug, state) {
  db.prepare('INSERT OR REPLACE INTO pnl_desk_state (key, value, updated_at) VALUES (?, ?, ?)')
    .run(`ledger:${slug}`, JSON.stringify(state), new Date().toISOString());
}

/** { synced, covered_from, since, last_run } — covered_from is the first day the ledger is complete for. */
export function ledgerState(db, slug) {
  const s = readState(db, slug);
  return { ...s, ready: Boolean(s.backfill_done && s.covered_from) };
}

/**
 * Incremental sync. Reads orders updated since the last run (first run: since
 * LEDGER_START). Returns { status, pages, orders, refunds, done }.
 * opts: { graphql, maxPages, nowIso }
 */
export async function syncLedger(db, slug, opts = {}) {
  const cfg = getStoreConfig(slug, db);
  const tz = getReportingTz(db);
  ensureSavedDays(db); // every saved day on one clock before new ones are added
  let graphql = opts.graphql;
  if (!graphql) {
    const store = getStore(db, slug);
    if (!store?.shopify_domain) return { status: 'skipped', reason: 'no_shopify', pages: 0 };
    graphql = makeGraphql(db, store, { fetchImpl: opts.fetchImpl });
  }
  const state = readState(db, slug);
  // R109: re-read every order once — real fees (the old query failed on a
  // field that does not exist) and line items for per-product COGS.
  if ((state.version || 1) < LEDGER_VERSION) {
    if (state.since) state.reread_until = state.since;
    state.since = '';
    state.no_fees = false;
    state.no_risk = false;
    state.version = LEDGER_VERSION;
  }
  const since = state.since || LEDGER_START;
  const maxPages = opts.maxPages ?? DEFAULT_MAX_PAGES;
  // Re-read the last 2 minutes so orders written in the same second are not lost.
  const sinceQ = state.since ? new Date(Date.parse(since) - 120_000).toISOString() : since;
  const q = `updated_at:>='${sinceQ}'`;
  let withFees = state.no_fees ? false : true;
  let withRisk = state.no_risk ? false : true;
  const upOrder = db.prepare(`INSERT OR REPLACE INTO pnl_orders (store_slug, order_id, name, name_key, day, created_at, updated_at, channel, net, total, tax,
    cancelled_at, fulfilled_at, unit_cost, cost_missing_value, fees_real, fx_fee_real, gateway, test, synced_at, presentment, gst, pst, risk_level)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const delLines = db.prepare('DELETE FROM pnl_order_lines WHERE store_slug = ? AND order_id = ?');
  const upLine = db.prepare(`INSERT INTO pnl_order_lines (store_slug, order_id, idx, product_id, product_title, variant_id, variant_title, inventory_item_id, sku, qty, gross, unit_cost)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const upRefund = db.prepare('INSERT OR REPLACE INTO pnl_order_refunds (store_slug, refund_id, order_id, day, amount, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const now = opts.nowIso || new Date().toISOString();
  let cursor = null;
  let pages = 0;
  let orders = 0;
  let refunds = 0;
  let lastUpdated = since;
  let earliestDay = state.earliest_day || '';
  let more = false;
  do {
    let data;
    try {
      data = await graphql(ledgerQuery(withFees, withRisk), { cursor, q });
    } catch (err) {
      const msg = String(err?.message || '');
      // An API version or token that cannot read order risk: drop it once (risk stays unknown).
      if (withRisk && /risk/i.test(msg)) {
        withRisk = false; state.no_risk = true;
        try { data = await graphql(ledgerQuery(withFees, false), { cursor, q }); } catch (err2) {
          if (withFees && /fee|access|permission/i.test(String(err2?.message || ''))) {
            withFees = false; state.no_fees = true;
            data = await graphql(ledgerQuery(false, false), { cursor, q });
          } else throw err2;
        }
      // Some tokens cannot read transaction fees: drop them once, estimate instead.
      } else if (withFees && /fee|access|permission/i.test(msg)) {
        withFees = false; state.no_fees = true;
        data = await graphql(ledgerQuery(false, withRisk), { cursor, q });
      } else throw err;
    }
    pages += 1;
    const conn = data.orders || { nodes: [], pageInfo: {} };
    db.exec('BEGIN');
    try {
      for (const node of conn.nodes || []) {
        const { row, refunds: rs, lines } = orderRow(node, { tz, currency: cfg.currency });
        if (!row.order_id) continue;
        upOrder.run(slug, row.order_id, row.name, row.name_key, row.day, row.created_at, row.updated_at, row.channel, row.net, row.total, row.tax,
          row.cancelled_at, row.fulfilled_at, row.unit_cost, row.cost_missing_value, row.fees_real, row.fx_fee_real, row.gateway, row.test, now, row.presentment, row.gst, row.pst, row.risk_level);
        delLines.run(slug, row.order_id);
        lines.forEach((l, i) => upLine.run(slug, row.order_id, i, l.product_id, l.product_title, l.variant_id, l.variant_title, l.inventory_item_id, l.sku, l.qty, l.gross, l.unit_cost));
        for (const r of rs) { upRefund.run(slug, r.refund_id, r.order_id, r.day, r.amount, r.created_at); refunds += 1; }
        orders += 1;
        if (row.updated_at > lastUpdated) lastUpdated = row.updated_at;
        if (row.day && (!earliestDay || row.day < earliestDay)) earliestDay = row.day;
      }
      db.exec('COMMIT');
    } catch (err) { db.exec('ROLLBACK'); throw err; }
    more = Boolean(conn.pageInfo?.hasNextPage);
    cursor = more ? conn.pageInfo.endCursor : null;
  } while (cursor && pages < maxPages);

  const done = !more;
  const next = { ...state, since: lastUpdated, earliest_day: earliestDay, last_run: now };
  if (next.reread_until && lastUpdated >= next.reread_until) delete next.reread_until;
  if (done && !state.backfill_done) {
    next.backfill_done = true;
    // Orders older than Shopify lets this token read (60 days without read_all_orders)
    // never arrive: trust the ledger only from the first day it actually holds.
    const start = firstFullDay(LEDGER_START, tz);
    next.covered_from = earliestDay && earliestDay > start ? earliestDay : start;
    next.covered_at = new Date(dayStart(next.covered_from, tz)).toISOString();
  }
  writeState(db, slug, next);
  return { status: 'ok', pages, orders, refunds, done, backfill: !next.backfill_done ? 'in_progress' : (next.reread_until ? 'rereading' : 'done'), fees: withFees ? 'real' : 'estimate' };
}

/** Invoice COGS per order key, in store currency. */
export function invoiceCostByOrder(db, slug) {
  const out = new Map();
  try {
    for (const r of db.prepare('SELECT order_name, SUM(amount_store) s FROM pnl_cogs_invoice_lines WHERE store_slug = ? GROUP BY upper(order_name)').all(slug)) {
      const k = orderKey(r.order_name);
      out.set(k, (out.get(k) || 0) + Number(r.s || 0));
    }
  } catch { /* none */ }
  return out;
}

/** Order key → last paid channel (google / meta / …) from the attribution table. */
export function paidChannelByOrder(db, slug) {
  const out = new Map();
  try {
    // Paid click wins; otherwise an email / SMS last click counts for Email.
    for (const r of db.prepare("SELECT order_name, last_paid_channel p, last_click_channel c FROM tracking_order_attribution WHERE store_slug = ? AND (last_paid_channel != '' OR last_click_channel = 'email')").all(slug)) {
      out.set(orderKey(r.order_name), String(r.p || r.c).toLowerCase());
    }
  } catch { /* none */ }
  return out;
}

/** Shop campaign cost per Shop order (CAC): small orders can use a lower CAC. */
export function shopCac(net, settings = {}) {
  const cac = Number(settings.shop_cac) || 0;
  if (!cac) return 0;
  const small = Number(settings.shop_cac_small) || 0;
  const under = Number(settings.shop_cac_small_under) || 0;
  return small && under && net < under ? small : cac;
}

/**
 * Pure day aggregation from ledger rows.
 * orders: ledger rows; refunds: refund rows (with day); helpers: { invoiceCost: Map, paid: Map, topupPct(day) }
 * Returns Map(day → ledger day object).
 */
/**
 * Processing fee for one order (store currency), or null when no payment was taken.
 * Shopify keeps processing fees on refunds and cancellations. Real Shopify Payments
 * fees already include the payout and local-currency conversion rows.
 */
export function orderFee(o, settings = {}, cfg = {}) {
  if (!(o.total > 0) || !(o.gateway || o.fees_real != null)) return null;
  if (o.fees_real != null) return { fee: Number(o.fees_real), est: false };
  if (/paypal/i.test(o.gateway || '')) return { fee: o.total * (settings.paypal_fee_pct ?? 0.0349) + (settings.paypal_fee_fixed ?? 0.49), est: true };
  let fee = o.total * (cfg.feePct ?? 0.029) + (cfg.feeFixed ?? 0.3) + o.total * (cfg.payoutFxFeePct ?? 0);
  // Customer paid in a local currency (Markets): Shopify adds a conversion fee.
  if (o.presentment && cfg.currency && o.presentment !== cfg.currency) fee += o.total * (settings.local_fx_fee_pct ?? 0.015);
  return { fee, est: true };
}

/** COGS for one order: invoice (exact) > Shopify unit cost > target %. Cancelled / fully refunded before shipping = 0. */
export function orderCogs(o, inv, paidAll = 0, target = 0) {
  const shipped = Boolean(o.fulfilled_at) || inv != null;
  const refundedAll = paidAll >= (o.net || 0) * 0.99 && paidAll > 0;
  if ((o.cancelled_at || refundedAll) && !shipped) return { cogs: 0, kind: 'none', shipped };
  if (inv != null) return { cogs: inv, kind: 'invoice', shipped };
  if (o.unit_cost != null) return { cogs: Number(o.unit_cost) + Number(o.cost_missing_value || 0) * target, kind: 'shopify', shipped };
  return { cogs: (o.net || 0) * target, kind: 'est', shipped };
}

export function aggregateLedger({ orders = [], refunds = [], settings = {}, cfg = {}, invoiceCost = new Map(), paid = new Map(), from = '', to = '' }) {
  const days = new Map();
  const get = (d) => {
    if (!days.has(d)) {
      days.set(d, {
        revenue: 0, shop_rev: 0, orders: 0, shop_orders: 0, refunds: 0, shop_refunds: 0,
        fees: 0, fees_est: 0, cogs: 0, cogs_invoice: 0, cogs_shopify: 0, cogs_est: 0,
        orders_invoiced: 0, orders_costed: 0, cancelled: 0, cancelled_lost: 0, shop_ads: 0,
        google_rev: 0, meta_rev: 0, email_rev: 0, uninvoiced_shipped: 0, refund_count: 0,
      });
    }
    return days.get(d);
  };
  const inRange = (d) => d && (!from || d >= from) && (!to || d <= to);
  const target = Number(settings.cogs_target_pct) || 0;
  const byId = new Map();
  const paidBack = new Map();
  for (const r of refunds) paidBack.set(r.order_id, (paidBack.get(r.order_id) || 0) + Number(r.amount || 0));
  for (const o of orders) {
    if (o.test) continue;
    byId.set(o.order_id, o);
    if (!inRange(o.day)) continue;
    const d = get(o.day);
    const key = o.name_key || orderKey(o.name);
    const inv = invoiceCost.get(key);
    const paidAll = paidBack.get(o.order_id) || 0;

    const f = orderFee(o, settings, cfg);
    if (f) { d.fees += f.fee; if (f.est) d.fees_est += f.fee; }

    const { cogs, kind, shipped } = orderCogs(o, inv, paidAll, target);
    d.cogs += cogs;
    if (kind === 'invoice') { d.cogs_invoice += cogs; d.orders_invoiced += 1; }
    else if (kind === 'shopify') d.cogs_shopify += cogs;
    else if (kind === 'est') d.cogs_est += cogs;
    if (kind && kind !== 'none') d.orders_costed += 1;
    if (o.fulfilled_at && inv == null && !o.cancelled_at) d.uninvoiced_shipped += 1;

    if (o.cancelled_at) {
      // Cancelled: no sale. If it already shipped, the cost is a loss.
      d.cancelled += 1;
      if (shipped) d.cancelled_lost += cogs;
      continue;
    }
    if (o.channel === 'shop') {
      d.shop_rev += o.net; d.shop_orders += 1;
      d.shop_ads += shopCac(o.net, settings);
    } else {
      d.revenue += o.net; d.orders += 1;
      const ch = paid.get(key);
      if (ch === 'google') d.google_rev += o.net;
      else if (ch === 'meta' || ch === 'facebook') d.meta_rev += o.net;
      else if (ch === 'email') d.email_rev += o.net;
    }
  }
  // Refunds land on the day the money went back (cancelled orders: already out of revenue).
  for (const r of refunds) {
    if (!inRange(r.day)) continue;
    const o = byId.get(r.order_id);
    if (!o || o.cancelled_at) continue;
    const d = get(r.day);
    if (o.channel === 'shop') d.shop_refunds += Number(r.amount || 0);
    else d.refunds += Number(r.amount || 0);
    if (Number(r.amount || 0) > 0) d.refund_count += 1; // R111: per-refund variable costs
  }
  for (const v of days.values()) for (const k of Object.keys(v)) if (typeof v[k] === 'number' && !Number.isInteger(v[k])) v[k] = r2(v[k]);
  return days;
}

/**
 * Ledger day map for [from, to] (only days the ledger fully covers). Days are reporting days;
 * `tz` reads the same orders on another clock ("Store time").
 */
export function ledgerDays(db, slug, from, toIn, settings = {}, { tz: clock = null } = {}) {
  let to = toIn;
  const st = ledgerState(db, slug);
  if (!st.ready) return { days: new Map(), state: st };
  const f = from > st.covered_from ? from : st.covered_from;
  // Days after the last sync are unknown, not zero.
  const savedTz = getReportingTz(db);
  const tz = clock || savedTz;
  const moved = tz !== savedTz;
  const lastDay = st.last_run ? dayInZone(st.last_run, tz) : to;
  if (lastDay < to) to = lastDay;
  if (f > to) return { days: new Map(), state: st };
  let orders = [];
  let refunds = [];
  const lo = moved ? prevDay(f) : f;
  const hi = moved ? nextDay(to) : to;
  try {
    orders = db.prepare('SELECT * FROM pnl_orders WHERE store_slug = ? AND (day BETWEEN ? AND ? OR order_id IN (SELECT order_id FROM pnl_order_refunds WHERE store_slug = ? AND day BETWEEN ? AND ?))')
      .all(slug, lo, hi, slug, lo, hi);
    refunds = db.prepare('SELECT * FROM pnl_order_refunds WHERE store_slug = ? AND order_id IN (SELECT order_id FROM pnl_orders WHERE store_slug = ? AND (day BETWEEN ? AND ? OR order_id IN (SELECT order_id FROM pnl_order_refunds WHERE store_slug = ? AND day BETWEEN ? AND ?)))')
      .all(slug, slug, lo, hi, slug, lo, hi);
    if (moved) for (const r of [...orders, ...refunds]) r.day = dayOf(r.created_at, tz) || r.day;
  } catch { return { days: new Map(), state: st }; }
  const cfg = getStoreConfig(slug, db);
  const paid = paidChannelByOrder(db, slug);
  const days = aggregateLedger({ orders, refunds, settings, cfg, invoiceCost: invoiceCostByOrder(db, slug), paid, from: f, to });
  // No attribution data yet: "actual" channel revenue is unknown, not zero.
  if (!paid.size) for (const v of days.values()) { v.google_rev = null; v.meta_rev = null; v.email_rev = null; }
  // Covered days with no orders are real zeros, not missing data.
  for (let d = f; d <= to; d = nextDay(d)) if (!days.has(d)) days.set(d, emptyDay());
  return { days, state: st };
}

function emptyDay() {
  return {
    revenue: 0, shop_rev: 0, orders: 0, shop_orders: 0, refunds: 0, shop_refunds: 0, fees: 0, fees_est: 0, cogs: 0, cogs_invoice: 0,
    cogs_shopify: 0, cogs_est: 0, orders_invoiced: 0, orders_costed: 0, cancelled: 0, cancelled_lost: 0, shop_ads: 0, google_rev: 0, meta_rev: 0, email_rev: 0, uninvoiced_shipped: 0, refund_count: 0,
  };
}
function prevDay(d) { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() - 1); return x.toISOString().slice(0, 10); }
function nextDay(d) { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); }

/** Order key → reporting day from the ledger (for matching invoice lines). */
export function ledgerOrderDays(db, slug, keys) {
  const out = new Map();
  try {
    const q = db.prepare('SELECT day FROM pnl_orders WHERE store_slug = ? AND name_key = ? LIMIT 1');
    for (const k of keys) { const r = q.get(slug, orderKey(k)); if (r?.day) out.set(orderKey(k), r.day); }
  } catch { /* none */ }
  return out;
}

/** Store whose order names start with this prefix (ABAY → adler-bay). */
export function storeForOrderPrefix(db, prefix) {
  const p = String(prefix || '').toUpperCase();
  if (!p) return null;
  try {
    const r = db.prepare("SELECT store_slug, COUNT(*) n FROM pnl_orders WHERE name_key LIKE ? GROUP BY store_slug ORDER BY n DESC LIMIT 1").get(`${p}%`);
    if (r?.store_slug) return r.store_slug;
  } catch { /* none */ }
  try {
    const r = db.prepare("SELECT store_slug, COUNT(*) n FROM tracking_order_attribution WHERE upper(replace(replace(order_name, '#', ''), ' ', '')) LIKE ? GROUP BY store_slug ORDER BY n DESC LIMIT 1").get(`${p}%`);
    if (r?.store_slug) return r.store_slug;
  } catch { /* none */ }
  return null;
}
