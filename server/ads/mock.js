// Mock mode: build, test and screenshot without any keys. Never active in production.
// mockFetch answers Composio, Shopify Admin GraphQL and Frankfurter URLs with
// deterministic synthetic data generated from a fixed seed (stable per date).
import fs from 'node:fs';
import path from 'node:path';

export function adsMockEnabled() {
  if (process.env.NODE_ENV === 'production') return false;
  if ((process.env.ADS_MOCK || '').trim() === '1') return true;
  return !(process.env.COMPOSIO_API_KEY || '').trim();
}

const fixturesDir = path.resolve(import.meta.dirname, '..', '..', 'test', 'fixtures', 'ads');

let catalogCache = null;
export function mockCatalog() {
  if (!catalogCache) {
    catalogCache = JSON.parse(fs.readFileSync(path.join(fixturesDir, 'products.json'), 'utf8'));
  }
  return catalogCache;
}

// --- deterministic PRNG -----------------------------------------------------

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seedText) {
  let a = hash(seedText) || 1;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROFILES = {
  winner: { impr: [120, 400], ctr: [0.08, 0.16], cpcMicros: [500000, 1100000], orderChance: 0.75, qty: [1, 3] },
  mid: { impr: [60, 220], ctr: [0.04, 0.09], cpcMicros: [600000, 1400000], orderChance: 0.35, qty: [1, 2] },
  loser: { impr: [150, 500], ctr: [0.05, 0.1], cpcMicros: [900000, 2000000], orderChance: 0.08, qty: [1, 1] },
  zero: { impr: [0, 0], ctr: [0, 0], cpcMicros: [0, 0], orderChance: 0, qty: [0, 0] },
  organic: { impr: [0, 0], ctr: [0, 0], cpcMicros: [0, 0], orderChance: 0.5, qty: [1, 2] },
};

function between(r, [min, max]) {
  return min + r() * (max - min);
}

// Per-variant Google metrics for one day. Deterministic for (variant, date).
function variantAds(product, variantId, date) {
  const profile = PROFILES[product.profile] || PROFILES.mid;
  const r = rng(`ads:${product.id}:${variantId}:${date}`);
  const impressions = Math.round(between(r, profile.impr));
  if (!impressions) return null;
  const clicks = Math.max(0, Math.round(impressions * between(r, profile.ctr)));
  const costMicros = Math.round(clicks * between(r, profile.cpcMicros));
  const conversions = clicks > 0 && r() < 0.3 ? Math.round(between(r, [0.5, 2]) * 100) / 100 : 0;
  const conversionsValue = conversions ? Math.round(conversions * product.price * 1.35 * 100) / 100 : 0;
  return { impressions, clicks, costMicros, conversions, conversionsValue };
}

// Per-product Shopify sales for one day. Deterministic for (product, date).
function productSales(product, date) {
  const profile = PROFILES[product.profile] || PROFILES.mid;
  const r = rng(`shop:${product.id}:${date}`);
  if (product.status !== 'ACTIVE' || r() > profile.orderChance) return null;
  const variant = product.variants[Math.floor(r() * product.variants.length)];
  const qty = Math.max(1, Math.round(between(r, profile.qty)));
  const refund = r() < 0.06 ? 1 : 0;
  return { variant, qty, revenue: qty * product.price, refundQty: refund, refunds: refund * product.price };
}

// --- URL handlers ------------------------------------------------------------

function gaqlResults(date) {
  const results = [];
  for (const product of mockCatalog().products) {
    product.variants.forEach((variantId, index) => {
      const row = variantAds(product, variantId, date);
      if (!row) return;
      // Mix shapes on purpose: even rows camelCase, odd rows snake_case with string numbers.
      const itemId = `shopify_us_${product.id}_${variantId}`;
      if (index % 2 === 0) {
        results.push({
          segments: { productItemId: itemId, productTitle: product.title },
          metrics: {
            costMicros: String(row.costMicros), clicks: String(row.clicks), impressions: String(row.impressions),
            conversions: row.conversions, conversionsValue: row.conversionsValue,
          },
        });
      } else {
        results.push({
          segments: { product_item_id: itemId.toUpperCase(), product_title: product.title },
          metrics: {
            cost_micros: String(row.costMicros), clicks: String(row.clicks), impressions: String(row.impressions),
            conversions: row.conversions, conversions_value: row.conversionsValue,
          },
        });
      }
    });
  }
  const r = rng(`unmapped:${date}`);
  if (r() < 0.6) {
    results.push({
      segments: { productItemId: `custom_feed_${date.replaceAll('-', '')}`, productTitle: 'Unmapped thing' },
      metrics: { costMicros: String(Math.round(between(r, [50000, 400000]))), clicks: '1', impressions: '9', conversions: 0, conversionsValue: 0 },
    });
  }
  return results;
}

function composioAnswer(body) {
  const query = String(body?.arguments?.query || '');
  const ok = (data) => ({ successful: true, error: null, log_id: 'log_mock', data });
  if (/FROM shopping_performance_view/i.test(query) && /segments\.date = '([0-9-]+)'/.test(query)) {
    const date = /segments\.date = '([0-9-]+)'/.exec(query)[1];
    return ok({ results: gaqlResults(date) });
  }
  if (/FROM customer/i.test(query)) {
    const cat = mockCatalog();
    return ok({ results: [{ customer: { currencyCode: cat.adsCurrency, timeZone: cat.adsTimeZone, descriptiveName: 'Sample Ads Account' } }] });
  }
  if (/FROM campaign/i.test(query)) {
    return ok({ results: [
      { campaign: { id: '111', name: 'PMax All', advertisingChannelType: 'PERFORMANCE_MAX', status: 'ENABLED' } },
      { campaign: { id: '112', name: 'Shopping Core', advertisingChannelType: 'SHOPPING', status: 'ENABLED' } },
    ] });
  }
  if (/product_custom_attribute4/i.test(query)) {
    return ok({ results: [{ segments: { productCustomAttribute4: 'include' }, metrics: { impressions: '100' } }] });
  }
  if (/asset_group_listing_group_filter/i.test(query)) {
    return ok({ results: [{
      assetGroup: { name: 'All products' },
      assetGroupListingGroupFilter: { type: 'UNIT_EXCLUDED', caseValue: { productCustomAttribute: { index: 'INDEX4', value: 'exclude' } } },
    }] });
  }
  if (/ad_group_criterion/i.test(query)) {
    return ok({ results: [] });
  }
  return ok({ results: [] });
}

function frankfurterAnswer(url) {
  const cat = mockCatalog();
  const from = url.searchParams.get('from') || cat.adsCurrency;
  const to = url.searchParams.get('to') || cat.shop.currencyCode;
  const seg = url.pathname.replace(/^\/v1\//, '');
  const baseRate = from === 'CAD' ? 0.705 : 1 / 0.705;
  function rateFor(date) {
    const r = rng(`fx:${from}:${to}:${date}`);
    return Math.round(baseRate * (0.995 + r() * 0.01) * 1e5) / 1e5;
  }
  function isWeekend(date) {
    const day = new Date(`${date}T00:00:00Z`).getUTCDay();
    return day === 0 || day === 6;
  }
  function previousBusinessDay(date) {
    const d = new Date(`${date}T00:00:00Z`);
    do { d.setUTCDate(d.getUTCDate() - 1); } while ([0, 6].includes(d.getUTCDay()));
    return d.toISOString().slice(0, 10);
  }
  if (seg.includes('..')) {
    const [start, end] = seg.split('..');
    const rates = {};
    const cursor = new Date(`${start}T00:00:00Z`);
    const stop = new Date(`${end}T00:00:00Z`);
    while (cursor <= stop) {
      const date = cursor.toISOString().slice(0, 10);
      if (!isWeekend(date)) rates[date] = { [to]: rateFor(date) };
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    return { base: from, start, end, rates };
  }
  const asked = seg;
  const date = isWeekend(asked) ? previousBusinessDay(asked) : asked;
  return { base: from, date, rates: { [to]: rateFor(date) } };
}

function graphqlAnswer(body) {
  const cat = mockCatalog();
  const query = String(body?.query || '');
  if (/metafieldsSet/.test(query)) {
    const metafields = body?.variables?.metafields || [];
    return {
      data: {
        metafieldsSet: {
          metafields: metafields.map((field) => ({ key: field.key, value: field.value })),
          userErrors: [],
        },
      },
    };
  }
  if (/shop\s*\{/.test(query) && /ianaTimezone/.test(query)) {
    return { data: { shop: cat.shop } };
  }
  if (/products\s*\(/.test(query)) {
    const nodes = cat.products.map((product) => ({
      legacyResourceId: product.id,
      title: product.title,
      handle: product.handle,
      status: product.status,
      productType: product.type,
      tags: product.tags,
      publishedAt: product.published_at ? `${product.published_at}T12:00:00Z` : null,
      featuredImage: { url: `https://cdn.example.com/${product.handle}.jpg` },
      priceRangeV2: {
        minVariantPrice: { amount: String(product.price), currencyCode: cat.shop.currencyCode },
        maxVariantPrice: { amount: String(product.price_max || product.price) },
      },
      compareAtPriceRange: {
        minVariantCompareAtPrice: { amount: String(product.compare || 0) },
        maxVariantCompareAtPrice: { amount: String(product.compare || 0) },
      },
      variantsCount: { count: product.variants.length },
      metafield: product.excluded ? { value: 'exclude' } : null,
    }));
    return { data: { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } };
  }
  if (/orders\s*\(/.test(query)) {
    const match = /created_at:>='([0-9-]+)T/.exec(String(body?.variables?.q || query)) || /updated_at:>='([0-9-]+)T/.exec(String(body?.variables?.q || query));
    const fromDate = match ? match[1] : new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const after = Number(body?.variables?.cursor || 0) || 0;
    const orders = [];
    const today = new Date().toISOString().slice(0, 10);
    const cursor = new Date(`${fromDate}T00:00:00Z`);
    while (cursor.toISOString().slice(0, 10) <= today) {
      const date = cursor.toISOString().slice(0, 10);
      for (const product of cat.products) {
        const sale = productSales(product, date);
        if (!sale) continue;
        orders.push({
          createdAt: `${date}T16:00:00Z`, // midday in America/New_York, same calendar day
          test: false,
          cancelledAt: null,
          lineItems: { nodes: [{
            quantity: sale.qty,
            product: { legacyResourceId: product.id },
            variant: { legacyResourceId: sale.variant },
            discountedTotalSet: { shopMoney: { amount: String(sale.revenue.toFixed(2)), currencyCode: cat.shop.currencyCode } },
          }] },
          refunds: sale.refundQty ? [{
            createdAt: `${date}T20:00:00Z`,
            refundLineItems: { nodes: [{
              quantity: sale.refundQty,
              subtotalSet: { shopMoney: { amount: String(sale.refunds.toFixed(2)) } },
              lineItem: { product: { legacyResourceId: product.id }, variant: { legacyResourceId: sale.variant } },
            }] },
          }] : [],
        });
      }
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    const page = orders.slice(after, after + 50);
    const hasNextPage = after + 50 < orders.length;
    return { data: { orders: { pageInfo: { hasNextPage, endCursor: hasNextPage ? String(after + 50) : null }, nodes: page } } };
  }
  return { data: {} };
}

// --- fetch impl ---------------------------------------------------------------

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
}

export function mockFetch(input, init = {}) {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const body = init.body ? JSON.parse(init.body) : {};
  if (url.hostname.includes('composio.dev')) {
    return Promise.resolve(jsonResponse(composioAnswer(body)));
  }
  if (url.hostname.includes('frankfurter')) {
    return Promise.resolve(jsonResponse(frankfurterAnswer(url)));
  }
  if (url.pathname.includes('/graphql.json')) {
    return Promise.resolve(jsonResponse(graphqlAnswer(body)));
  }
  // REST product update (Set to Draft). Echo the product back like Shopify does.
  const productPut = /\/admin\/api\/[^/]+\/products\/(\d+)\.json$/.exec(url.pathname);
  if (productPut && String(init.method || 'GET').toUpperCase() === 'PUT') {
    return Promise.resolve(jsonResponse({ product: { id: Number(productPut[1]), status: body?.product?.status || '' } }));
  }
  return Promise.resolve(jsonResponse({ error: `mock has no handler for ${url.href}` }, 404));
}
