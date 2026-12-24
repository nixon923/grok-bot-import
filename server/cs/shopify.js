// Shopify order lookup for support tickets: order number first, then tracking
// number, then the sender's email. Builds a compact fact bundle. Never invents
// a match. Reuses the existing authenticated GraphQL helper.
import { getStore } from '../db.js';
import { makeGraphql } from '../ads/shopify.js';

const ORDER_FIELDS = `
  id name createdAt displayFinancialStatus displayFulfillmentStatus
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  customer { firstName email }
  shippingAddress { name address1 address2 city province zip country }
  lineItems(first: 20) { nodes { title quantity originalUnitPriceSet { shopMoney { amount } } } }
  fulfillments(first: 5) { trackingInfo { number url company } createdAt deliveredAt inTransitAt estimatedDeliveryAt displayStatus events(first: 6, sortKey: HAPPENED_AT, reverse: true) { nodes { status message happenedAt city country } } }
  refunds(first: 5) { totalRefundedSet { shopMoney { amount } } createdAt }
  disputes { status }
`;

function toFacts(order) {
  if (!order) return { found: false };
  const fulfillment = (order.fulfillments || [])[0] || null;
  const trackingInfo = fulfillment?.trackingInfo?.[0] || null;
  const disputes = order.disputes || [];
  return {
    found: true,
    order_id: order.id,
    order_number: order.name,
    created_at: order.createdAt,
    financial_status: String(order.displayFinancialStatus || '').toLowerCase(),
    fulfillment_status: String(order.displayFulfillmentStatus || '').toLowerCase(),
    paid_total: Number(order.currentTotalPriceSet?.shopMoney?.amount) || 0,
    currency: order.currentTotalPriceSet?.shopMoney?.currencyCode || '',
    customer_first_name: order.customer?.firstName || '',
    customer_email: order.customer?.email || '',
    shipping_address: order.shippingAddress || null,
    line_items: (order.lineItems?.nodes || []).map((item) => ({
      title: item.title,
      qty: item.quantity,
      price: Number(item.originalUnitPriceSet?.shopMoney?.amount) || 0,
    })),
    tracking: trackingInfo?.number
      ? {
        number: trackingInfo.number,
        url: trackingInfo.url || '',
        carrier: trackingInfo.company || '',
        shipped_at: fulfillment?.createdAt || null,
        // Free tracking: Shopify follows the carrier for us. No paid tracking API needed.
        status: String(fulfillment?.displayStatus || '').toLowerCase(),
        in_transit_at: fulfillment?.inTransitAt || null,
        eta: fulfillment?.estimatedDeliveryAt || null,
        events: (fulfillment?.events?.nodes || []).map((e) => ({
          status: String(e.status || '').toLowerCase(),
          message: e.message || '',
          at: e.happenedAt,
          place: [e.city, e.country].filter(Boolean).join(', '),
        })),
      }
      : null,
    delivered_at: fulfillment?.deliveredAt || null,
    refunds: (order.refunds || []).map((refund) => ({
      amount: Number(refund.totalRefundedSet?.shopMoney?.amount) || 0,
      created_at: refund.createdAt,
    })),
    has_open_dispute: disputes.some((d) => !['WON', 'LOST'].includes(String(d?.status || '').toUpperCase())),
    photo_provided: false,
  };
}

async function firstOrder(graphql, query) {
  const data = await graphql(
    `query ($q: String!) { orders(first: 1, query: $q, sortKey: CREATED_AT, reverse: true) { nodes { ${ORDER_FIELDS} } } }`,
    { q: query },
  );
  return data.orders?.nodes?.[0] || null;
}

// realOrderLookup(db, storeSlug) -> async ({ orderNumber, trackingNumber, email }) => facts
export function realOrderLookup(db, storeSlug, { fetchImpl = fetch } = {}) {
  return async ({ orderNumber, trackingNumber, email }) => {
    const store = getStore(db, storeSlug);
    if (!store) return { found: false };
    const graphql = makeGraphql(db, store, { fetchImpl });
    if (orderNumber) {
      const name = String(orderNumber).replace('#', '');
      const order = await firstOrder(graphql, `name:${name}`);
      if (order) return toFacts(order);
    }
    if (email) {
      const order = await firstOrder(graphql, `email:${email}`);
      if (order) {
        const facts = toFacts(order);
        // With only an email match and a tracking number in the mail, confirm it.
        if (!trackingNumber || !facts.tracking || facts.tracking.number === trackingNumber) return facts;
      }
    }
    return { found: false };
  };
}

// The customer's last orders (max 5) for the support sidebar. Read-only; never throws.
export async function lookupCustomerOrders(db, storeSlug, email, { fetchImpl = fetch } = {}) {
  try {
    const target = String(email || '').trim();
    if (!/^[^\s"'\\]+@[^\s"'\\]+$/.test(target)) return [];
    const store = getStore(db, storeSlug);
    if (!store) return [];
    const graphql = makeGraphql(db, store, { fetchImpl });
    const data = await graphql(
      `query ($q: String!) { orders(first: 5, query: $q, sortKey: CREATED_AT, reverse: true) { nodes {
        name createdAt displayFinancialStatus displayFulfillmentStatus
        currentTotalPriceSet { shopMoney { amount currencyCode } }
      } } }`,
      { q: `email:${target}` },
    );
    return (data.orders?.nodes || []).slice(0, 5).map((order) => ({
      name: order.name,
      createdAt: order.createdAt,
      total: Number(order.currentTotalPriceSet?.shopMoney?.amount) || 0,
      currency: order.currentTotalPriceSet?.shopMoney?.currencyCode || '',
      financialStatus: String(order.displayFinancialStatus || '').toLowerCase(),
      fulfillmentStatus: String(order.displayFulfillmentStatus || '').toLowerCase(),
    }));
  } catch {
    return [];
  }
}
