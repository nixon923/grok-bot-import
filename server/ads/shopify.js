// Shopify Admin GraphQL readers for the ads dashboard, plus (later) setDraft / setExcluded.
// Uses shopifyAdminFetch for auth in live mode; in mock mode a plain fetch to a fake domain.
import { shopifyAdminFetch, scopeGranted } from '../shopifyAuth.js';
import { dayRange } from '../lib/reportingDay.js';

export const ADS_API_VERSION = '2024-10'; // same version string as server/shopify.js
export const ADS_REQUIRED_SCOPES = ['read_orders'];

export function missingAdsScopes(store) {
  const granted = store?.shopify_scopes || '';
  return ADS_REQUIRED_SCOPES.filter((scope) => !scopeGranted(granted, scope));
}

// Returns async (query, variables) => data. Throws on userErrors-level transport problems.
export function makeGraphql(db, store, { fetchImpl = fetch, mock = false } = {}) {
  const domain = mock
    ? `${store?.slug || 'mock-shop'}.mock.myshopify.com`
    : String(store?.shopify_domain || store?.shop_domain || '').trim();
  const url = `https://${domain}/admin/api/${ADS_API_VERSION}/graphql.json`;
  return async function graphql(query, variables = {}, attempt = 0) {
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    };
    let response;
    if (mock) response = await fetchImpl(url, init);
    else response = await shopifyAdminFetch(db, store, url, init, { fetchImpl });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Shopify GraphQL ${response.status}`);
    if (json.errors?.length) {
      const throttled = json.errors.some((e) => e?.extensions?.code === 'THROTTLED');
      if (throttled && attempt < 5) {
        await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
        return graphql(query, variables, attempt + 1);
      }
      throw new Error(json.errors[0]?.message || 'Shopify GraphQL error');
    }
    return json.data || {};
  };
}

// Like makeGraphql, but returns { data, errors } so protected-field redaction
// (HTTP 200 + errors[]) can be inspected instead of thrown.
export function makeGraphqlWithErrors(db, store, { fetchImpl = fetch, mock = false } = {}) {
  const domain = mock
    ? `${store?.slug || 'mock-shop'}.mock.myshopify.com`
    : String(store?.shopify_domain || store?.shop_domain || '').trim();
  const url = `https://${domain}/admin/api/${ADS_API_VERSION}/graphql.json`;
  return async function graphql(query, variables = {}, attempt = 0) {
    const init = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    };
    let response;
    if (mock) response = await fetchImpl(url, init);
    else response = await shopifyAdminFetch(db, store, url, init, { fetchImpl });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(`Shopify GraphQL ${response.status}`);
    const errors = Array.isArray(json.errors) ? json.errors : [];
    const throttled = errors.some((e) => e?.extensions?.code === 'THROTTLED');
    if (throttled && attempt < 5) {
      await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
      return graphql(query, variables, attempt + 1);
    }
    return { data: json.data || {}, errors };
  };
}

export async function fetchShop(graphql) {
  const data = await graphql('{ shop { ianaTimezone currencyCode } }');
  return data.shop || { ianaTimezone: 'UTC', currencyCode: '' };
}

const PRODUCTS_QUERY = `
query AdsProducts($cursor: String, $metafieldKey: String!) {
  products(first: 100, after: $cursor) {
    pageInfo { hasNextPage endCursor }
    nodes {
      legacyResourceId title handle status productType tags publishedAt
      featuredImage { url }
      priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount } }
      compareAtPriceRange { minVariantCompareAtPrice { amount } maxVariantCompareAtPrice { amount } }
      variantsCount { count }
      metafield(namespace: "mm-google-shopping", key: $metafieldKey) { value }
    }
  }
}`;

export async function fetchProducts(graphql, account) {
  const metafieldKey = `custom_label_${account?.exclude_label_index ?? 4}`;
  const excludeValue = account?.exclude_label_value || 'exclude';
  const out = [];
  let cursor = null;
  for (;;) {
    const data = await graphql(PRODUCTS_QUERY, { cursor, metafieldKey });
    const page = data.products || { nodes: [], pageInfo: {} };
    for (const node of page.nodes || []) {
      out.push({
        product_id: String(node.legacyResourceId || ''),
        title: node.title || '',
        handle: node.handle || '',
        image_url: node.featuredImage?.url || '',
        status: String(node.status || '').toUpperCase(),
        product_type: node.productType || '',
        tags: Array.isArray(node.tags) ? node.tags : [],
        published_at: node.publishedAt || '',
        price_min: toNum(node.priceRangeV2?.minVariantPrice?.amount),
        price_max: toNum(node.priceRangeV2?.maxVariantPrice?.amount),
        compare_min: toNum(node.compareAtPriceRange?.minVariantCompareAtPrice?.amount) || null,
        compare_max: toNum(node.compareAtPriceRange?.maxVariantCompareAtPrice?.amount) || null,
        variant_count: Number(node.variantsCount?.count || 0),
        currency: node.priceRangeV2?.minVariantPrice?.currencyCode || '',
        excluded: (node.metafield?.value || '') === excludeValue ? 1 : 0,
      });
    }
    if (!page.pageInfo?.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }
  return out;
}

const ORDERS_QUERY = `
query AdsOrders($cursor: String, $q: String!) {
  orders(first: 50, after: $cursor, query: $q) {
    pageInfo { hasNextPage endCursor }
    nodes {
      createdAt test cancelledAt
      lineItems(first: 100) { nodes {
        quantity
        product { legacyResourceId }
        variant { legacyResourceId }
        discountedTotalSet { shopMoney { amount currencyCode } }
      } }
      refunds {
        createdAt
        refundLineItems(first: 100) { nodes {
          quantity
          subtotalSet { shopMoney { amount } }
          lineItem { product { legacyResourceId } variant { legacyResourceId } }
        } }
      }
    }
  }
}`;

// YYYY-MM-DD of an ISO timestamp in an IANA time zone.
export function dayInZone(iso, timeZone) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date(iso));
  } catch {
    return String(iso || '').slice(0, 10);
  }
}

// Sales and refunds bucketed per (date, product, variant) in `timeZone`, for days in [from, to].
export async function fetchOrders(graphql, { from, to, timeZone, currency }) {
  // East of UTC the day starts before UTC midnight.
  const { start } = dayRange(from, timeZone || 'UTC');
  const q = `updated_at:>='${start < `${from}T00:00:00` ? start : `${from}T00:00:00Z`}'`;
  const buckets = new Map(); // date|product|variant -> row
  function bucket(date, productId, variantId) {
    const key = `${date}|${productId}|${variantId}`;
    if (!buckets.has(key)) {
      buckets.set(key, { date, product_id: productId, variant_id: variantId, qty: 0, revenue: 0, refund_qty: 0, refunds: 0, currency });
    }
    return buckets.get(key);
  }
  let cursor = null;
  for (;;) {
    const data = await graphql(ORDERS_QUERY, { cursor, q });
    const page = data.orders || { nodes: [], pageInfo: {} };
    for (const order of page.nodes || []) {
      if (order.test) continue;
      const orderDay = dayInZone(order.createdAt, timeZone);
      if (orderDay >= from && orderDay <= to) {
        for (const line of order.lineItems?.nodes || []) {
          const productId = String(line.product?.legacyResourceId || '');
          if (!productId) continue;
          const row = bucket(orderDay, productId, String(line.variant?.legacyResourceId || ''));
          row.qty += Number(line.quantity || 0);
          row.revenue += toNum(line.discountedTotalSet?.shopMoney?.amount);
        }
      }
      for (const refund of order.refunds || []) {
        const refundDay = dayInZone(refund.createdAt, timeZone);
        if (refundDay < from || refundDay > to) continue;
        for (const line of refund.refundLineItems?.nodes || []) {
          const productId = String(line.lineItem?.product?.legacyResourceId || '');
          if (!productId) continue;
          const row = bucket(refundDay, productId, String(line.lineItem?.variant?.legacyResourceId || ''));
          row.refund_qty += Number(line.quantity || 0);
          row.refunds += toNum(line.subtotalSet?.shopMoney?.amount);
        }
      }
    }
    if (!page.pageInfo?.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }
  return [...buckets.values()];
}

function toNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}
