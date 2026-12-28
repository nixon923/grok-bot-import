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

// Payment processing per sale (CLAUDE.md pricing rules, unit-economics skill).
export const FEE_RATE = 0.029;
export const FEE_FIXED = 0.3;

/**
 * One sale at a price, before ads (the owner's unit-economics formula):
 *   net    = what the sale brings in (price ÷ gross-up for discounts / VAT) − 2.9% − $0.30
 *   profit = net − landed cost  → also the most one sale can spend on ads
 *   BEROAS = net ÷ profit       → the ROAS at which ads eat the whole profit
 * Reference: $64.99, cost $20.95 → net 62.81, profit 41.86, BEROAS 1.50.
 * Refunds, the media-buyer fee and overhead stay out: the month's Break-even card has those.
 */
export function unitEconomics(price, cost, grossUp = 1) {
  const p = Number(price);
  const c = Number(cost);
  if (!(p > 0) || cost == null || !Number.isFinite(c)) return null;
  const net = p / (grossUp > 0 ? grossUp : 1) - (p * FEE_RATE + FEE_FIXED);
  const profit = net - c;
  return { net: r2(net), profit: r2(profit), cogs_pct: r4(c / (p / (grossUp > 0 ? grossUp : 1))), be_roas: profit > 0 ? r2(net / profit) : null, margin: net > 0 ? r4(profit / net) : null };
}

/** Charm price for a unit cost at a COGS target (gross-up = customer price ÷ net revenue, VAT). */
export function suggestPrice(unitCost, targetPct, grossUp = 1) {
  if (!(unitCost > 0) || !(targetPct > 0)) return null;
  return snapUpToCharmPrice((unitCost / targetPct) * (grossUp || 1));
}

/**
 * Pure. orders: ledger rows; lines: pnl_order_lines rows; invoiceCost: Map(orderKey → cost).
 * Returns products sorted by money at stake.
 */
export function analyzeProducts({ orders = [], lines = [], invoiceCost = new Map(), settings = {}, catalog = new Map(), metrics = {} }) {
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
    const cat = catalog.get(p.product_id) || null;
    const unitActual = p.units_invoiced ? p.cost_invoiced / p.units_invoiced : null;
    const pctActual = p.revenue_invoiced > 0 ? p.cost_invoiced / p.revenue_invoiced : null;
    const pctShopify = p.shopify_unit_cost && p.revenue > 0 ? (p.shopify_unit_cost * p.units) / p.revenue : null;
    const grossUp = p.revenue > 0 ? p.gross / p.revenue : 1; // customer price ÷ net revenue
    const avgPrice = p.units ? p.gross / p.units : null;
    const price = p.last_unit_price ?? r2(avgPrice);
    // Price on Shopify now (list price, before discounts); else the last price it sold at.
    const priceNow = cat?.price_max > 0 ? Number(cat.price_max) : price;
    const shopifyCostNow = cat?.unit_cost > 0 ? Number(cat.unit_cost) : p.shopify_unit_cost;
    // COGS % at today's price, after this product's usual discounts and VAT.
    const pctNow = unitActual && priceNow ? unitActual / (priceNow / grossUp) : null;
    const pctCheck = pctNow ?? pctActual;
    const flag = pctCheck == null ? '' : pctCheck > high ? 'high' : pctCheck < low ? 'low' : '';
    const suggested = unitActual ? suggestPrice(unitActual, target, grossUp) : null;
    // Money at stake this period: COGS above target on the units sold.
    const impact = pctActual != null ? r2((target - pctActual) * p.revenue) : null;
    // One sale at today's price, before ads (billed cost, else Shopify's).
    const costUnit = unitActual ?? shopifyCostNow ?? null;
    const now = unitEconomics(priceNow, costUnit, grossUp);
    const gap = unitActual && shopifyCostNow ? unitActual - shopifyCostNow : null;
    const costUpdate = unitActual && (shopifyCostNow == null || Math.abs(gap) >= Math.max(0.5, shopifyCostNow * 0.05)) ? r2(unitActual) : null;
    const sugPrice = suggested && priceNow && Math.abs(suggested - priceNow) >= 0.5 && (flag === 'high' ? suggested > priceNow : flag === 'low' ? suggested < priceNow : false) ? suggested : null;
    const atSug = sugPrice ? unitEconomics(sugPrice, costUnit, grossUp) : null;
    out.push({
      product_id: p.product_id,
      title: cat?.title || p.title,
      status: cat?.status || '',
      handle: cat?.handle || '',
      image: cat?.image || '',
      price_now: r2(priceNow),
      cogs_pct_now: r4(pctNow),
      unit_cost: r2(costUnit),
      cost_source: unitActual != null ? 'invoice' : costUnit != null ? 'shopify' : '',
      be_roas: now?.be_roas ?? null,
      profit_unit: now?.profit ?? null, // per sale, before ads
      suggested_profit: atSug?.profit ?? null,
      suggested_be_roas: atSug?.be_roas ?? null,
      unit_cost_now: r2(shopifyCostNow),
      cost_update: costUpdate,
      units: p.units,
      units_invoiced: p.units_invoiced,
      revenue: r2(p.revenue),
      price,
      unit_cost_actual: r2(unitActual),
      unit_cost_shopify: r2(p.shopify_unit_cost),
      cogs_pct_actual: r4(pctActual),
      cogs_pct_shopify: r4(pctShopify),
      cost_gap: r2(gap),
      flag,
      verdict: flag === 'high' ? 'under' : flag === 'low' ? 'over' : (pctCheck != null ? 'ok' : ''),
      suggested_price: sugPrice,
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
/** Store metrics the product check uses, from a desk month payload. */
export function metricsFromMonth(m) {
  const t = m?.targets || {};
  const tot = m?.total || {};
  const gross = (tot.revenue || 0) + (tot.shop_rev || 0);
  return {
    roas: tot.roas ?? null, fee_pct: t.fee_pct ?? 0, refund_pct: t.refund_pct ?? 0, mb_pct: t.mb_pct ?? 0,
    overhead_pct: t.overhead_pct ?? 0, rev_share: gross > 0 ? r4((tot.revenue || 0) / gross) : 1, be_true: m?.overview?.beroas_true ?? null,
  };
}

/**
 * Saved Shopify catalog rows: Map(product_id → { status, price_max, unit_cost, image, … }).
 * The photo comes from the catalog sync, else the product lookup index.
 */
export function readCatalog(db, slug) {
  const out = new Map();
  try { for (const r of db.prepare('SELECT * FROM pnl_products WHERE store_slug = ?').all(slug)) out.set(r.product_id, r); } catch { /* none */ }
  try {
    for (const r of db.prepare("SELECT shopify_product_id id, title, image_url FROM product_link_index WHERE store_slug = ? AND image_url != ''").all(slug)) {
      const id = `gid://shopify/Product/${String(r.id).replace(/\D/g, '')}`;
      const row = out.get(id);
      if (row) { if (!row.image) out.set(id, { ...row, image: r.image_url }); } else out.set(id, { product_id: id, title: r.title || '', status: '', image: r.image_url, photo_only: true });
    }
  } catch { /* lookup index not set up */ }
  return out;
}

const INACTIVE = ['DRAFT', 'ARCHIVED', 'DELETED', 'UNLISTED'];
export const isActive = (p) => !INACTIVE.includes(String(p.status || '').toUpperCase());

/** Products for a store over [from, to] (shop days). Suggestions list active products only. */
export function productCogs(db, slug, from, to, settings = getSettings(db, slug), metrics = {}) {
  let orders = [];
  let lines = [];
  try {
    orders = db.prepare('SELECT * FROM pnl_orders WHERE store_slug = ? AND day BETWEEN ? AND ?').all(slug, from, to);
    lines = db.prepare('SELECT l.* FROM pnl_order_lines l JOIN pnl_orders o ON o.store_slug = l.store_slug AND o.order_id = l.order_id WHERE l.store_slug = ? AND o.day BETWEEN ? AND ?').all(slug, from, to);
  } catch { return { products: [], high: [], low: [], inactive: [], cost_updates: [], settings: pick(settings) }; }
  const catalog = readCatalog(db, slug);
  const statuses = productStatusMap(db, slug);
  const products = analyzeProducts({ orders, lines, invoiceCost: invoiceCostByOrder(db, slug), settings, catalog, metrics })
    .map((p) => (p.status ? p : { ...p, status: statuses.get(p.product_id) || '' }));
  const active = products.filter(isActive);
  const flagged = products.filter((p) => p.flag);
  let syncedAt = null;
  try { syncedAt = JSON.parse(db.prepare('SELECT value FROM pnl_desk_state WHERE key = ?').get('products:' + slug)?.value || '{}').last_run || null; } catch { /* none */ }
  return {
    from, to,
    settings: pick(settings),
    metrics,
    lines_ready: lines.length > 0,
    catalog_ready: [...catalog.values()].some((c) => !c.photo_only),
    roas_now: Number(metrics.roas) > 0 ? r2(Number(metrics.roas)) : null,
    catalog_synced_at: syncedAt,
    products,
    high: active.filter((p) => p.flag === 'high'),
    low: active.filter((p) => p.flag === 'low'),
    not_active: flagged.filter((p) => !isActive(p)).length,
    status_unknown: flagged.filter((p) => !p.status).length,
    inactive: products.filter((p) => !isActive(p)).map((p) => ({ product_id: p.product_id, title: p.title, status: p.status, units: p.units })),
    cost_updates: active.filter((p) => p.cost_update != null),
    no_invoice: active.filter((p) => !p.units_invoiced).length,
  };
}

// ── Shopify catalog (R111): status, price now, unit cost now ─────────────────
const CATALOG = `query PnlCatalog($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Product {
      id title status handle totalInventory
      featuredImage { url }
      priceRangeV2 { minVariantPrice { amount } maxVariantPrice { amount } }
      compareAtPriceRange { maxVariantCompareAtPrice { amount } }
      variantsCount { count }
      variants(first: 1) { nodes { inventoryItem { unitCost { amount } } } }
    }
  }
}`;
const CATALOG_BATCH = 50;
const CATALOG_MAX_AGE_MS = 30 * 60_000;

/**
 * Read every product the ledger has sold from Shopify (batches of 50, one call each).
 * graphql(query, vars) → data. Skips when read < 30 min ago unless force.
 */
export async function syncProductCatalog(db, slug, { graphql, nowIso = new Date().toISOString(), force = false } = {}) {
  if (!graphql) return { status: 'skipped', reason: 'no_shopify', calls: 0 };
  const key = `products:${slug}`;
  let state = {};
  try { state = JSON.parse(db.prepare('SELECT value FROM pnl_desk_state WHERE key = ?').get(key)?.value || '{}'); } catch { state = {}; }
  if (!force && state.last_run && Date.parse(nowIso) - Date.parse(state.last_run) < CATALOG_MAX_AGE_MS) return { status: 'fresh', calls: 0 };
  let ids = [];
  try { ids = db.prepare("SELECT DISTINCT product_id FROM pnl_order_lines WHERE store_slug = ? AND product_id LIKE 'gid://shopify/Product/%'").all(slug).map((r) => r.product_id); } catch { ids = []; }
  const up = db.prepare(`INSERT OR REPLACE INTO pnl_products (store_slug, product_id, title, status, handle, price_min, price_max, compare_at, unit_cost, variants, inventory, synced_at, image)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const keepTitle = db.prepare('SELECT product_title FROM pnl_order_lines WHERE store_slug = ? AND product_id = ? LIMIT 1');
  const n = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  let calls = 0;
  let read = 0;
  for (let i = 0; i < ids.length; i += CATALOG_BATCH) {
    const batch = ids.slice(i, i + CATALOG_BATCH);
    const data = await graphql(CATALOG, { ids: batch });
    calls += 1;
    const nodes = data?.nodes || [];
    db.exec('BEGIN');
    try {
      batch.forEach((id, j) => {
        const p = nodes[j];
        if (!p || p.id !== id) {
          // Deleted on Shopify: keep the title from the orders.
          up.run(slug, id, keepTitle.get(slug, id)?.product_title || '', 'DELETED', '', null, null, null, null, 0, null, nowIso, '');
          return;
        }
        up.run(slug, id, p.title || '', String(p.status || '').toUpperCase(), p.handle || '',
          n(p.priceRangeV2?.minVariantPrice?.amount), n(p.priceRangeV2?.maxVariantPrice?.amount), n(p.compareAtPriceRange?.maxVariantCompareAtPrice?.amount),
          n(p.variants?.nodes?.[0]?.inventoryItem?.unitCost?.amount), Number(p.variantsCount?.count) || 0, n(p.totalInventory), nowIso, String(p.featuredImage?.url || ''));
        read += 1;
      });
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  db.prepare('INSERT OR REPLACE INTO pnl_desk_state (key, value, updated_at) VALUES (?, ?, ?)').run(key, JSON.stringify({ last_run: nowIso, products: ids.length }), nowIso);
  return { status: 'ok', calls, products: ids.length, read };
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

/**
 * Compare-at that keeps the old % off (rounded up to the next $5) and only ever goes up:
 * a lower price keeps the old compare-at. Never more than 50% off (Merchant Center).
 */
export function compareFor(newPrice, oldPrice, oldCompare) {
  const op = Number(oldPrice); const oc = Number(oldCompare);
  if (!(oc > op) || !(op > 0)) return null;
  let c = Math.max(oc, Math.ceil(((newPrice * oc) / op) / 5) * 5);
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
  // Shopify answers with the saved variants: check the price really changed.
  const saved = res.data?.productVariantsBulkUpdate?.productVariants || [];
  if (p != null && saved.length) {
    const want = new Map(planned.map((v) => [v.id, Number(v.price)]));
    const off = saved.filter((v) => want.has(v.id) && Math.abs(Number(v.price) - want.get(v.id)) > 0.005);
    if (off.length) return { ok: false, error: `Shopify kept the old price on ${off.length} variant${off.length === 1 ? '' : 's'}.` };
  }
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
    // Keep the saved catalog in step, so the product check shows the new price / cost at once.
    const newMax = p != null ? Math.max(...planned.map((v) => Number(v.price) || 0)) : null;
    const newMin = p != null ? Math.min(...planned.map((v) => Number(v.price) || 0)) : null;
    db.prepare('UPDATE pnl_products SET price_max = COALESCE(?, price_max), price_min = COALESCE(?, price_min), unit_cost = COALESCE(?, unit_cost) WHERE store_slug = ? AND product_id = ?')
      .run(newMax, newMin, c, slug, product_id);
  } catch { /* logging is best effort */ }
  return { ok: true, product_id, title: prod.title, variants: planned.map((v) => ({ id: v.id, from: v.old, to: v.price ?? v.old, compare_at: v.compareAtPrice ?? null })), unit_cost: c };
}
