// Shopify order lookup for support tickets: order number first, then the sender's
// email (tracking number confirms which order), then their full name. A name match is only
// a suggestion a person confirms in the desk: two people can share a name, and an order
// holds an address. Builds a compact fact bundle.
// Never invents a match. Read-only.
//
// Resilience (v4): apps without "protected customer data" access, or without the
// disputes scope, get HTTP 200 + errors[] with the rest of the order intact. We keep
// the partial data instead of throwing, and report what Shopify refused so the desk
// can say exactly what to turn on.
import { isServiceItem, sortItems } from './items.js';
import { getStore } from '../db.js';
import { makeGraphqlWithErrors } from '../ads/shopify.js';

// v5: LineItem.image is only the variant's own photo, which most dropship products don't
// have, so the desk showed no thumbnail. Fall back to the product's main photo.
const LINE_ITEMS = 'lineItems(first: 20) { nodes { title variantTitle sku quantity image { url } product { id handle featuredMedia { preview { image { url } } } } originalUnitPriceSet { shopMoney { amount } } } }';
const FULFILLMENTS = 'fulfillments(first: 10) { createdAt deliveredAt inTransitAt estimatedDeliveryAt displayStatus status trackingInfo { number url company } events(first: 8, sortKey: HAPPENED_AT, reverse: true) { nodes { status message happenedAt city country } } }';
const CORE = `id name createdAt cancelledAt cancelReason displayFinancialStatus displayFulfillmentStatus
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  ${LINE_ITEMS}
  ${FULFILLMENTS}
  refunds(first: 10) { totalRefundedSet { shopMoney { amount } } createdAt refundLineItems(first: 20) { nodes { quantity lineItem { title } } } }`;
const PROTECTED = 'customer { firstName lastName email numberOfOrders } shippingAddress { name address1 address2 city province zip country }';
const DISPUTES = 'disputes { status }';
const FULL_FIELDS = `${CORE} ${PROTECTED} ${DISPUTES}`;

const prefixCache = new Map(); // store slug -> order name prefix seen on a real order ("AH", "#")

const digitsOf = (value) => (String(value || '').match(/(\d{3,10})\s*$/) || [])[1] || '';

// The fulfillment worth showing: newest one with a tracking number, else the newest.
function bestFulfillment(list) {
  const rows = (list || []).filter(Boolean).filter((f) => String(f.status || '').toUpperCase() !== 'CANCELLED');
  const byNewest = [...rows].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return byNewest.find((f) => f.trackingInfo?.some((t) => t?.number)) || byNewest[0] || null;
}

function trackingOf(fulfillment) {
  const info = (fulfillment?.trackingInfo || []).find((t) => t?.number);
  if (!info) return null;
  return {
    number: info.number,
    url: info.url || '',
    carrier: info.company || '',
    shipped_at: fulfillment.createdAt || null,
    // Free tracking: Shopify follows the carrier for supported carriers. No paid API needed for those.
    status: String(fulfillment.displayStatus || '').toLowerCase(),
    in_transit_at: fulfillment.inTransitAt || null,
    eta: fulfillment.estimatedDeliveryAt || null,
    events: (fulfillment.events?.nodes || []).map((e) => ({
      status: String(e.status || '').toLowerCase(),
      message: e.message || '',
      at: e.happenedAt,
      place: [e.city, e.country].filter(Boolean).join(', '),
    })),
  };
}

export function toFacts(order, { matchedBy = null, warnings = [] } = {}) {
  if (!order) return { found: false };
  const fulfillment = bestFulfillment(order.fulfillments);
  const allTracking = (order.fulfillments || []).flatMap((f) => (f?.trackingInfo || []).filter((t) => t?.number).map((t) => ({
    number: t.number, url: t.url || '', carrier: t.company || '', shipped_at: f.createdAt || null, status: String(f.displayStatus || '').toLowerCase(),
  })));
  const disputes = order.disputes || [];
  const refundedItems = (order.refunds || []).flatMap((r) => (r?.refundLineItems?.nodes || []).map((n) => n?.lineItem?.title).filter(Boolean));
  return {
    found: true,
    matched_by: matchedBy,
    order_id: order.id,
    order_number: order.name,
    created_at: order.createdAt,
    cancelled_at: order.cancelledAt || null,
    cancel_reason: order.cancelReason ? String(order.cancelReason).toLowerCase() : null,
    financial_status: String(order.displayFinancialStatus || '').toLowerCase(),
    fulfillment_status: String(order.displayFulfillmentStatus || '').toLowerCase(),
    paid_total: Number(order.currentTotalPriceSet?.shopMoney?.amount) || 0,
    currency: order.currentTotalPriceSet?.shopMoney?.currencyCode || '',
    customer_first_name: order.customer?.firstName || '',
    customer_email: order.customer?.email || '',
    customer_orders_count: order.customer?.numberOfOrders != null ? Number(order.customer.numberOfOrders) : null,
    shipping_address: order.shippingAddress || null,
    line_items: sortItems((order.lineItems?.nodes || []).map((item) => ({
      title: item.title,
      variant: item.variantTitle || '',
      sku: item.sku || '',
      qty: item.quantity,
      price: Number(item.originalUnitPriceSet?.shopMoney?.amount) || 0,
      image: item.image?.url || item.product?.featuredMedia?.preview?.image?.url || '',
      product_id: item.product?.id || '',
      handle: item.product?.handle || '',
      refunded: refundedItems.includes(item.title),
    }))),
    tracking: trackingOf(fulfillment),
    trackings: allTracking.length > 1 ? allTracking : undefined,
    delivered_at: fulfillment?.deliveredAt || null,
    refunds: (order.refunds || []).map((refund) => ({
      amount: Number(refund.totalRefundedSet?.shopMoney?.amount) || 0,
      created_at: refund.createdAt,
      items: (refund.refundLineItems?.nodes || []).map((n) => n?.lineItem?.title).filter(Boolean),
    })),
    has_open_dispute: disputes.some((d) => !['WON', 'LOST', 'ACCEPTED'].includes(String(d?.status || '').toUpperCase())),
    photo_provided: false,
    ...(warnings.length ? { lookup_warnings: warnings } : {}),
  };
}

// Plain-English reason for what Shopify refused (shown to the owner in the desk).
export function explainShopifyErrors(errors = []) {
  const text = errors.map((e) => String(e?.message || '')).join(' | ');
  const out = [];
  if (/customer|shippingAddress|protected/i.test(text)) out.push('Shopify hides customer name/email/address from this app: turn on Protected customer data (name, email, address) in the app settings.');
  if (/product|featuredMedia/i.test(text)) out.push('No access to products (read_products): product photos cannot show on the order.');
  if (/dispute|shopify_payments/i.test(text)) out.push('No access to chargebacks: add the read_shopify_payments_disputes scope to see open disputes.');
  if (/read_orders|access denied/i.test(text) && !out.length) out.push('Shopify refused the order lookup: the app needs read_orders (and read_all_orders for orders older than 60 days).');
  if (!out.length && text) out.push(`Shopify said: ${text.slice(0, 200)}`);
  return out;
}

// One query. Returns { nodes, warnings }. Partial data (redacted fields) is kept.
async function queryOrders(graphql, query, first) {
  let result = await graphql(`query ($q: String!) { orders(first: ${first}, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { ${FULL_FIELDS} } } }`, { q: query });
  let nodes = (result.data?.orders?.nodes || []).filter(Boolean);
  const warnings = result.errors?.length ? explainShopifyErrors(result.errors) : [];
  if (!nodes.length && result.errors?.length) {
    // Some shops return no data at all when a protected field is asked for: retry without them.
    result = await graphql(`query ($q: String!) { orders(first: ${first}, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { ${CORE} } } }`, { q: query });
    nodes = (result.data?.orders?.nodes || []).filter(Boolean);
    if (result.errors?.length && !nodes.length) {
      const error = new Error(explainShopifyErrors(result.errors)[0] || 'Shopify order lookup failed.');
      error.shopify = true;
      throw error;
    }
  }
  return { nodes, warnings };
}

// Order-name candidates: "#1042", "1042", the store's own prefix ("AH1042"), then free text.
export function orderNameQueries(orderNumber, prefix = '') {
  const raw = String(orderNumber || '').trim().replace(/^#\s*/, '');
  const digits = digitsOf(raw);
  if (!digits) return [];
  // v5: prefixed names are stored with the hash ("#ABAY2572"); try that form first on a cold cache.
  const names = new Set([...(/^[A-Za-z]/.test(raw) ? [`#${raw.toUpperCase()}`] : []), raw, `#${digits}`, digits]);
  if (prefix && prefix !== '#') names.add(`${prefix}${digits}`);
  return [...[...names].map((n) => `name:${JSON.stringify(n)}`), digits];
}

const nameKey = (value) => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z\s'-]/g, ' ').replace(/\s+/g, ' ').trim();

// A real first + last name. "Mary", "Support" or "jane.doe" is not enough to look someone up.
export function fullName(value) {
  if (String(value || '').includes('@')) return '';
  const key = nameKey(value);
  return key.split(' ').filter((w) => w.length > 1).length >= 2 && key.length <= 80 ? key : '';
}

// Orders from the last 120 days whose customer or delivery name is exactly this name, when they
// all belong to one person. -> the newest order, or null.
export function pickByName(nodes, name, now = Date.now()) {
  const want = fullName(name);
  if (!want) return null;
  const hits = (nodes || []).filter((o) => now - Date.parse(o?.createdAt || '') < 120 * 86400000
    && [`${o.customer?.firstName || ''} ${o.customer?.lastName || ''}`, o.shippingAddress?.name].some((n) => nameKey(n) === want));
  const people = new Set(hits.map((o) => String(o.customer?.email || o.id).toLowerCase()));
  if (!hits.length || people.size > 1) return null;
  return [...hits].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
}

// What the desk shows for "Is this their order?": enough to recognise it, no address.
export function suggestionOf(order, name) {
  return {
    order_number: order.name,
    name: String(name || '').trim(),
    created_at: order.createdAt || null,
    total: Number(order.currentTotalPriceSet?.shopMoney?.amount) || 0,
    currency: order.currentTotalPriceSet?.shopMoney?.currencyCode || '',
    items: (order.lineItems?.nodes || []).map((i) => i?.title).filter(Boolean).slice(0, 3),
    image: order.lineItems?.nodes?.[0]?.image?.url || order.lineItems?.nodes?.[0]?.product?.featuredMedia?.preview?.image?.url || '',
  };
}

// realOrderLookup(db, storeSlug) -> async ({ orderNumber, trackingNumber, email, name }) => facts
// facts.found=false may carry lookup_error (Shopify refused) or suggestion (same full name) for the desk.
export function realOrderLookup(db, storeSlug, { fetchImpl = fetch, graphqlFactory } = {}) {
  return async ({ orderNumber, trackingNumber, email, name }) => {
    const store = getStore(db, storeSlug);
    if (!store) return { found: false, lookup_error: 'This store is not connected to Shopify in Store Settings.' };
    const graphql = graphqlFactory ? graphqlFactory(store) : makeGraphqlWithErrors(db, store, { fetchImpl });
    const warnings = new Set();
    let lastError = null;
    const remember = (order) => {
      const prefix = String(order?.name || '').replace(/\d+\s*$/, '');
      if (prefix) prefixCache.set(storeSlug, prefix);
    };
    if (orderNumber) {
      const digits = digitsOf(orderNumber);
      for (const q of orderNameQueries(orderNumber, prefixCache.get(storeSlug))) {
        try {
          const { nodes, warnings: w } = await queryOrders(graphql, q, 5);
          w.forEach((x) => warnings.add(x));
          const hit = nodes.find((o) => digitsOf(o.name) === digits);
          if (hit) { remember(hit); return toFacts(hit, { matchedBy: 'order_number', warnings: [...warnings] }); }
        } catch (error) { lastError = error; }
      }
    }
    const target = String(email || '').trim();
    if (/^[^\s"'\\]+@[^\s"'\\]+$/.test(target)) {
      try {
        const { nodes, warnings: w } = await queryOrders(graphql, `email:${target}`, 5);
        w.forEach((x) => warnings.add(x));
        if (nodes.length) {
          const byTracking = trackingNumber ? nodes.find((o) => (o.fulfillments || []).some((f) => (f?.trackingInfo || []).some((t) => t?.number === trackingNumber))) : null;
          const pick = byTracking || nodes[0];
          remember(pick);
          const facts = toFacts(pick, { matchedBy: byTracking ? 'tracking' : 'email', warnings: [...warnings] });
          // v7: several recent orders on one email: keep the list so the reply asks which one.
          const recent = nodes.filter((o) => Date.now() - Date.parse(o.createdAt || '') < 120 * 86400000);
          if (!byTracking && recent.length > 1) {
            facts.email_orders = recent.map((o) => ({ name: o.name, created_at: o.createdAt, items: (o.lineItems?.nodes || []).map((i) => i?.title).filter(Boolean).slice(0, 3) }));
          }
          return facts;
        }
      } catch (error) { lastError = error; }
    }
    const out = { found: false };
    const who = fullName(name);
    if (who) {
      try {
        const { nodes, warnings: w } = await queryOrders(graphql, who.split(' ').map((part) => JSON.stringify(part)).join(' '), 10);
        w.forEach((x) => warnings.add(x));
        const hit = pickByName(nodes, name);
        if (hit) out.suggestion = suggestionOf(hit, name);
      } catch (error) { lastError = lastError || error; }
    }
    if (lastError) out.lookup_error = lastError.shopify ? lastError.message : `Shopify lookup failed: ${String(lastError.message || lastError).slice(0, 160)}`;
    else if (warnings.size) out.lookup_warnings = [...warnings];
    return out;
  };
}

// The customer's last orders (max 5) for the support sidebar. Read-only; never throws.
export async function lookupCustomerOrders(db, storeSlug, email, { fetchImpl = fetch } = {}) {
  try {
    const target = String(email || '').trim();
    if (!/^[^\s"'\\]+@[^\s"'\\]+$/.test(target)) return [];
    const store = getStore(db, storeSlug);
    if (!store) return [];
    const graphql = makeGraphqlWithErrors(db, store, { fetchImpl });
    const { data } = await graphql(
      `query ($q: String!) { orders(first: 5, query: $q, sortKey: CREATED_AT, reverse: true) { nodes {
        name createdAt displayFinancialStatus displayFulfillmentStatus
        currentTotalPriceSet { shopMoney { amount currencyCode } }
        lineItems(first: 3) { nodes { title image { url } product { featuredMedia { preview { image { url } } } } } }
      } } }`,
      { q: `email:${target}` },
    );
    return (data?.orders?.nodes || []).filter(Boolean).slice(0, 5).map((order) => ({
      name: order.name,
      createdAt: order.createdAt,
      total: Number(order.currentTotalPriceSet?.shopMoney?.amount) || 0,
      currency: order.currentTotalPriceSet?.shopMoney?.currencyCode || '',
      financialStatus: String(order.displayFinancialStatus || '').toLowerCase(),
      fulfillmentStatus: String(order.displayFulfillmentStatus || '').toLowerCase(),
      items: sortItems(order.lineItems?.nodes).map((i) => i?.title).filter(Boolean),
      image: (() => { const first = (order.lineItems?.nodes || []).find((i) => !isServiceItem(i)); return first?.image?.url || first?.product?.featuredMedia?.preview?.image?.url || ''; })(),
    }));
  } catch {
    return [];
  }
}

// v5 order checks: recent orders Shopify flags as risky. Read-only.
// -> [{ order_id, order_number, created_at, email, first_name, total, currency, fulfilled, cancelled, level, facts[], items[] }]
const RISK_NEW = 'risk { recommendation assessments { riskLevel facts { description sentiment } } }';
const RISK_OLD = 'riskLevel';
export function riskLevelOf(order) {
  const levels = (order?.risk?.assessments || []).map((a) => String(a?.riskLevel || '').toUpperCase());
  if (levels.includes('HIGH') || String(order?.risk?.recommendation || '').toUpperCase() === 'CANCEL') return 'high';
  if (levels.includes('MEDIUM') || String(order?.risk?.recommendation || '').toUpperCase() === 'INVESTIGATE') return 'medium';
  const old = String(order?.riskLevel || '').toUpperCase();
  if (old === 'HIGH') return 'high';
  if (old === 'MEDIUM') return 'medium';
  return 'low';
}

export async function recentRiskyOrders(db, storeSlug, { sinceIso, first = 50, fetchImpl = fetch, graphqlFactory } = {}) {
  const store = getStore(db, storeSlug);
  if (!store) throw new Error('Store not connected to Shopify.');
  const graphql = graphqlFactory ? graphqlFactory(store) : makeGraphqlWithErrors(db, store, { fetchImpl });
  const fields = (risk) => `id name createdAt email cancelledAt displayFulfillmentStatus displayFinancialStatus
    customer { firstName email } currentTotalPriceSet { shopMoney { amount currencyCode } }
    lineItems(first: 5) { nodes { title variantTitle quantity image { url } product { featuredMedia { preview { image { url } } } } } } ${risk}`;
  const q = `created_at:>=${String(sinceIso || '').slice(0, 19)}Z`;
  const run = (risk) => graphql(`query ($q: String!) { orders(first: ${first}, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { ${fields(risk)} } } }`, { q });
  let result = await run(RISK_NEW);
  if (!result.data?.orders && result.errors?.length) result = await run(RISK_OLD); // older API versions
  if (!result.data?.orders) throw new Error(explainShopifyErrors(result.errors || [])[0] || 'Shopify order risk lookup failed.');
  return (result.data.orders.nodes || []).filter(Boolean).map((o) => ({
    order_id: o.id,
    order_number: o.name,
    created_at: o.createdAt,
    email: o.email || o.customer?.email || '',
    first_name: o.customer?.firstName || '',
    total: Number(o.currentTotalPriceSet?.shopMoney?.amount) || 0,
    currency: o.currentTotalPriceSet?.shopMoney?.currencyCode || '',
    fulfilled: !/^unfulfilled$|^on_hold$|^scheduled$/i.test(String(o.displayFulfillmentStatus || 'UNFULFILLED')),
    cancelled: Boolean(o.cancelledAt),
    level: riskLevelOf(o),
    facts: (o.risk?.assessments || []).flatMap((a) => (a?.facts || []).filter((f) => String(f?.sentiment || '').toUpperCase() === 'NEGATIVE').map((f) => f.description)).filter(Boolean).slice(0, 4),
    items: (o.lineItems?.nodes || []).map((i) => ({ title: i.title, variant: i.variantTitle || '', qty: i.quantity, image: i.image?.url || i.product?.featuredMedia?.preview?.image?.url || '' })),
  }));
}
