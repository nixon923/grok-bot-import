// R109 product COGS check. For every product sold in a period:
// actual landed cost per unit (supplier invoices, split across an order's lines
// by Shopify cost, else by line value) vs what it sells for.
//
//   high: actual COGS % > cogs_high_pct (default 33%) → raise the price (costs money)
//   low:  actual COGS % < cogs_low_pct  (default 30%) → room to lower for volume
//
// Suggested price = the lowest x4.99 / x9.99 charm price at which the actual unit
// cost is at or under the price target % (incl. VAT where prices include tax).
// Pure maths + SQLite reads; applying a price is a separate, explicit Shopify write.
import { snapUpToCharmPrice } from '../../charmPricing.js';
import { getSettings } from './settings.js';
import { invoiceCostByOrder, orderKey } from './ledger.js';

const r2 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000);

/** Charm price for a unit cost at a COGS target (gross-up = customer price ÷ net revenue, VAT). */
export function suggestPrice(unitCost, targetPct, grossUp = 1) {
  if (!(unitCost > 0) || !(targetPct > 0)) return null;
  return snapUpToCharmPrice((unitCost / targetPct) * (grossUp || 1));
}

/**
 * Pure. orders: ledger rows; lines: pnl_order_lines rows; invoiceCost: Map(orderKey → cost).
 * Returns products sorted by money at stake.
 */
export function analyzeProducts({ orders = [], lines = [], invoiceCost = new Map(), settings = {} }) {
  const byOrder = new Map();
  for (const l of lines) {
    if (!byOrder.has(l.order_id)) byOrder.set(l.order_id, []);
    byOrder.get(l.order_id).push(l);
  }
  const target = Number(settings.price_target_pct) || Number(settings.cogs_target_pct) || 0.33;
  const low = Number(settings.cogs_low_pct) || 0.3;
  const high = Number(settings.cogs_high_pct) || 0.33;
  const products = new Map();
  for (const o of orders) {
    if (o.test || o.cancelled_at) continue;
    const ls = byOrder.get(o.order_id) || [];
    if (!ls.length) continue;
    const grossSum = ls.reduce((s, l) => s + (Number(l.gross) || 0), 0);
    const netScale = grossSum > 0 ? (Number(o.net) || 0) / grossSum : 1; // order discounts + VAT out
    const inv = invoiceCost.get(o.name_key || orderKey(o.name));
    const costed = ls.every((l) => l.unit_cost > 0);
    const shopifyTotal = ls.reduce((s, l) => s + (Number(l.unit_cost) || 0) * (Number(l.qty) || 0), 0);
    for (const l of ls) {
      if (!l.product_id) continue;
      const qty = Number(l.qty) || 0;
      if (!qty) continue;
      const net = (Number(l.gross) || 0) * netScale;
      const share = costed && shopifyTotal > 0 ? ((Number(l.unit_cost) || 0) * qty) / shopifyTotal : (grossSum > 0 ? (Number(l.gross) || 0) / grossSum : 1 / ls.length);
      let p = products.get(l.product_id);
      if (!p) {
        p = { product_id: l.product_id, title: l.product_title || '', units: 0, revenue: 0, gross: 0, units_invoiced: 0, revenue_invoiced: 0, gross_invoiced: 0, cost_invoiced: 0,
          shopify_unit_cost: null, variants: new Set(), last_unit_price: null, last_at: '' };
        products.set(l.product_id, p);
      }
      p.units += qty;
      p.revenue += net;
      p.gross += Number(l.gross) || 0;
      if (l.unit_cost > 0) p.shopify_unit_cost = Number(l.unit_cost);
      if (l.variant_id) p.variants.add(l.variant_id);
      if ((o.created_at || '') >= p.last_at) { p.last_at = o.created_at || ''; p.last_unit_price = r2((Number(l.gross) || 0) / qty); }
      if (inv != null) {
        p.units_invoiced += qty;
        p.revenue_invoiced += net;
        p.gross_invoiced += Number(l.gross) || 0;
        p.cost_invoiced += inv * share;
      }
    }
  }
  const out = [];
  for (const p of products.values()) {
    const unitActual = p.units_invoiced ? p.cost_invoiced / p.units_invoiced : null;
    const pctActual = p.revenue_invoiced > 0 ? p.cost_invoiced / p.revenue_invoiced : null;
    const pctShopify = p.shopify_unit_cost && p.revenue > 0 ? (p.shopify_unit_cost * p.units) / p.revenue : null;
    const grossUp = p.revenue > 0 ? p.gross / p.revenue : 1; // customer price ÷ net revenue
    const avgPrice = p.units ? p.gross / p.units : null;
    const flag = pctActual == null ? '' : pctActual > high ? 'high' : pctActual < low ? 'low' : '';
    const suggested = unitActual ? suggestPrice(unitActual, target, grossUp) : null;
    const price = p.last_unit_price ?? r2(avgPrice);
    // Money at stake this period: COGS above target on the units sold.
    const impact = pctActual != null ? r2((target - pctActual) * p.revenue) : null;
    out.push({
      product_id: p.product_id,
      title: p.title,
      units: p.units,
      units_invoiced: p.units_invoiced,
      revenue: r2(p.revenue),
      price,
      unit_cost_actual: r2(unitActual),
      unit_cost_shopify: r2(p.shopify_unit_cost),
      cogs_pct_actual: r4(pctActual),
      cogs_pct_shopify: r4(pctShopify),
      cost_gap: unitActual && p.shopify_unit_cost ? r2(unitActual - p.shopify_unit_cost) : null,
      flag,
      suggested_price: suggested && price && Math.abs(suggested - price) >= 0.5 ? suggested : null,
      suggested_pct: suggested && unitActual ? r4(unitActual / (suggested / grossUp)) : null,
      impact,
      variants: p.variants.size,
    });
  }
  return out.sort((a, b) => Math.abs(b.impact || 0) - Math.abs(a.impact || 0));
}

/**
 * Product id (gid) → Shopify status (ACTIVE / DRAFT / ARCHIVED). Desk sync first,
 * then the product lookup index (numeric ids). Unknown products are left out.
 */
export function productStatusMap(db, slug) {
  const out = new Map();
  try {
    for (const r of db.prepare("SELECT shopify_product_id id, status FROM product_link_index WHERE store_slug = ? AND status != ''").all(slug)) {
      out.set(`gid://shopify/Product/${String(r.id).replace(/\D/g, '')}`, String(r.status).toUpperCase());
    }
  } catch { /* lookup index not set up */ }
  try {
    for (const r of db.prepare("SELECT product_id, status FROM pnl_product_status WHERE store_slug = ? AND status != ''").all(slug)) out.set(r.product_id, String(r.status).toUpperCase());
  } catch { /* table not created yet */ }
  return out;
}

const PRODUCT_STATUS = `query PnlProductStatus($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Product { id status title } }
}`;

/**
 * Read the current status of every product sold in the last `days` days (250 ids per call).
 * graphql(query, vars) → { data, errors } (makeGraphqlWithErrors) or data (makeGraphql).
 * A product deleted from Shopify comes back null → stored as DELETED.
 */
export async function syncProductStatus(db, slug, { graphql, nowIso = new Date().toISOString(), days = 120 } = {}) {
  if (!graphql) return { status: 'skipped', reason: 'no_shopify', calls: 0 };
  const since = new Date(Date.parse(nowIso) - days * 86400000).toISOString().slice(0, 10);
  let ids = [];
  try {
    ids = db.prepare(`SELECT DISTINCT l.product_id id FROM pnl_order_lines l JOIN pnl_orders o ON o.store_slug = l.store_slug AND o.order_id = l.order_id
      WHERE l.store_slug = ? AND o.day >= ? AND l.product_id LIKE 'gid://shopify/Product/%'`).all(slug, since).map((r) => r.id);
  } catch { return { status: 'skipped', reason: 'no_lines', calls: 0 }; }
  if (!ids.length) return { status: 'ok', products: 0, calls: 0 };
  const up = db.prepare(`INSERT INTO pnl_product_status (store_slug, product_id, status, title, checked_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(store_slug, product_id) DO UPDATE SET status = excluded.status, title = CASE WHEN excluded.title != '' THEN excluded.title ELSE pnl_product_status.title END, checked_at = excluded.checked_at`);
  let calls = 0;
  let active = 0;
  for (let i = 0; i < ids.length; i += 250) {
    const chunk = ids.slice(i, i + 250);
    const res = await graphql(PRODUCT_STATUS, { ids: chunk });
    calls += 1;
    const data = res && 'data' in res && 'errors' in res ? res.data : res;
    if (!Array.isArray(data?.nodes)) return { status: 'error', reason: String(res?.errors?.[0]?.message || 'No product data from Shopify').slice(0, 200), calls };
    const nodes = data.nodes;
    chunk.forEach((id, k) => {
      const n = nodes[k];
      const st = n ? String(n.status || '').toUpperCase() : 'DELETED';
      if (!st) return;
      if (st === 'ACTIVE') active += 1;
      up.run(slug, id, st, String(n?.title || '').slice(0, 160), nowIso);
    });
  }
  return { status: 'ok', products: ids.length, active, calls };
}

/**
 * Products for a store over [from, to] (shop days). The high / low lists only
 * hold ACTIVE products (or products whose status is not known yet): a draft or
 * archived product is not losing money on new sales.
 */
export function productCogs(db, slug, from, to, settings = getSettings(db, slug)) {
  let orders = [];
  let lines = [];
  try {
    orders = db.prepare('SELECT * FROM pnl_orders WHERE store_slug = ? AND day BETWEEN ? AND ?').all(slug, from, to);
    lines = db.prepare('SELECT l.* FROM pnl_order_lines l JOIN pnl_orders o ON o.store_slug = l.store_slug AND o.order_id = l.order_id WHERE l.store_slug = ? AND o.day BETWEEN ? AND ?').all(slug, from, to);
  } catch { return { products: [], high: [], low: [], settings: pick(settings) }; }
  const statuses = productStatusMap(db, slug);
  const products = analyzeProducts({ orders, lines, invoiceCost: invoiceCostByOrder(db, slug), settings })
    .map((p) => ({ ...p, status: statuses.get(p.product_id) || '' }));
  const live = (p) => !p.status || p.status === 'ACTIVE';
  const flagged = products.filter((p) => p.flag);
  return {
    from, to,
    settings: pick(settings),
    lines_ready: lines.length > 0,
    products,
    high: products.filter((p) => p.flag === 'high' && live(p)),
    low: products.filter((p) => p.flag === 'low' && live(p)),
    not_active: flagged.filter((p) => !live(p)).length,
    status_unknown: flagged.filter((p) => !p.status).length,
    no_invoice: products.filter((p) => !p.units_invoiced && live(p)).length,
  };
}

function pick(s) {
  return { cogs_low_pct: s.cogs_low_pct ?? 0.3, cogs_high_pct: s.cogs_high_pct ?? 0.33, price_target_pct: s.price_target_pct ?? s.cogs_target_pct ?? 0.33 };
}

// ── Apply to Shopify (explicit, one product at a time) ───────────────────────
const PRODUCT_VARIANTS = `query PnlProductVariants($id: ID!) {
  product(id: $id) { id title variants(first: 100) { nodes { id price compareAtPrice inventoryItem { id unitCost { amount } } } } }
}`;
const VARIANTS_UPDATE = `mutation PnlPriceUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id price compareAtPrice }
    userErrors { field message }
  }
}`;

/** Compare-at that keeps the old discount, never more than 50% off (Merchant Center). */
export function compareFor(newPrice, oldPrice, oldCompare) {
  const op = Number(oldPrice); const oc = Number(oldCompare);
  if (!(oc > op) || !(op > 0)) return null;
  let c = Math.ceil(((newPrice * oc) / op) / 5) * 5;
  if (c > newPrice * 2) {
    const cap = Math.floor(newPrice * 2); // largest whole dollar ending in 9 (e.g. $44.99 → $89)
    c = cap - ((((cap - 9) % 10) + 10) % 10);
  }
  return c > newPrice ? c : null;
}

/** New price per variant: one price → that price; mixed sizes keep their spread, charm-snapped. */
export function variantPrices(variants, price) {
  const prices = variants.map((v) => Number(v.price) || 0).filter((p) => p > 0);
  const ref = prices.length ? Math.max(...prices) : 0;
  const same = prices.every((p) => Math.abs(p - ref) < 0.005);
  return variants.map((v) => {
    const old = Number(v.price) || 0;
    const next = same || !ref ? price : snapUpToCharmPrice((old * price) / ref);
    return { id: v.id, old, price: r2(next), compareAtPrice: compareFor(next, old, v.compareAtPrice) };
  });
}

/**
 * Set a product's price (all variants) and/or its unit cost on Shopify.
 * graphql: makeGraphqlWithErrors(db, store). Never changes status (drafts stay drafts).
 */
export async function applyProductPrice(db, slug, { product_id, price = null, unit_cost = null, author = 'desk', reason = '' }, graphql) {
  if (!/^gid:\/\/shopify\/Product\/\d+$/.test(String(product_id || ''))) return { ok: false, error: 'product_id must be a Shopify product gid.' };
  const p = price == null ? null : Number(price);
  const c = unit_cost == null ? null : Number(unit_cost);
  if (p != null && !(p > 0 && p < 100000)) return { ok: false, error: 'price must be positive.' };
  if (c != null && !(c > 0 && c < 100000)) return { ok: false, error: 'unit_cost must be positive.' };
  if (p == null && c == null) return { ok: false, error: 'Nothing to change.' };
  const got = await graphql(PRODUCT_VARIANTS, { id: product_id });
  if (got.errors?.length) return { ok: false, error: got.errors[0].message };
  const prod = got.data?.product;
  if (!prod) return { ok: false, error: 'Product not found on Shopify.' };
  const vs = prod.variants?.nodes || [];
  const planned = p != null ? variantPrices(vs, p) : vs.map((v) => ({ id: v.id, old: Number(v.price) }));
  const input = planned.map((v) => {
    const row = { id: v.id };
    if (p != null) { row.price = String(v.price); row.compareAtPrice = v.compareAtPrice != null ? String(v.compareAtPrice) : null; }
    if (c != null) row.inventoryItem = { cost: String(r2(c)) };
    return row;
  });
  const res = await graphql(VARIANTS_UPDATE, { productId: product_id, variants: input });
  if (res.errors?.length) return { ok: false, error: res.errors[0].message };
  const ue = res.data?.productVariantsBulkUpdate?.userErrors || [];
  if (ue.length) return { ok: false, error: ue.map((e) => e.message).join('; ') };
  const oldPrice = planned.length ? Math.max(...planned.map((v) => v.old || 0)) : null;
  const oldCost = Number(vs[0]?.inventoryItem?.unitCost?.amount) || null;
  const now = new Date().toISOString();
  try {
    db.prepare(`INSERT INTO pnl_price_changes (store_slug, product_id, product_title, old_price, new_price, old_cost, new_cost, variants, reason, author, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(slug, product_id, prod.title || '', oldPrice, p, oldCost, c, vs.length, String(reason).slice(0, 200), String(author).slice(0, 40), now);
    if (p != null) {
      db.prepare(`INSERT INTO pnl_change_log (store_slug, date, channel, kind, campaign, from_value, to_value, note, author, source, changed_at, created_at)
        VALUES (?, ?, 'other', 'note', ?, ?, ?, ?, ?, 'desk', ?, ?)`).run(slug, now.slice(0, 10), '', oldPrice, p, `Price ${prod.title || ''} ${oldPrice ?? ''}→${p}`.slice(0, 120), String(author).slice(0, 40), now, now);
    }
  } catch { /* logging is best effort */ }
  return { ok: true, product_id, title: prod.title, variants: planned.map((v) => ({ id: v.id, from: v.old, to: v.price ?? v.old, compare_at: v.compareAtPrice ?? null })), unit_cost: c };
}
