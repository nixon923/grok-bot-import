import { shopifyAdminFetch } from '../shopifyAuth.js';
import { decorate } from './crawl.js';
import { productFromJson } from './parse.js';

const FIELDS = 'id,handle,title,vendor,product_type,tags,created_at,published_at,status,variants,images,image';

function nextLink(header) {
  const match = /<([^>]+)>;\s*rel="next"/.exec(String(header || ''));
  return match ? match[1] : '';
}

// Our own shop through the Admin API with the existing connection. Works when
// the storefront is password protected. Image URLs only, like Spy.
export async function crawlOwnAdmin(db, spyStore, shop, { fetchImpl = fetch, limit = 1000 } = {}) {
  const started = Date.now();
  const domain = String(shop.shopify_domain || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!domain) throw new Error('This shop has no Shopify domain.');
  let url = `https://${domain}/admin/api/2024-10/products.json?limit=250&status=active&fields=${FIELDS}`;
  const products = [];
  let requests = 0;
  while (url && products.length < limit && requests < 10) {
    const response = await shopifyAdminFetch(db, shop, url, { signal: AbortSignal.timeout(30000) }, { fetchImpl });
    requests += 1;
    if (!response.ok) throw new Error(`Shopify Admin products returned HTTP ${response.status}.`);
    const body = await response.json();
    for (const raw of body.products || []) {
      const product = productFromJson(raw, spyStore.domain || domain);
      if (!product) continue;
      product.available = raw.status ? raw.status === 'active' : product.available;
      products.push(product);
    }
    url = nextLink(response.headers?.get?.('link'));
  }
  products.sort((a, b) => String(b.created_at_shop).localeCompare(String(a.created_at_shop)));
  const decorated = products.slice(0, limit).map((product, index) => decorate({
    ...product,
    newestRank: index < 200 ? index + 1 : null,
    bestRank: null,
  }, spyStore));
  return {
    health: 'ok',
    health_detail: 'Shopify Admin API',
    best_sellers: 'unavailable',
    request_count: requests,
    duration_ms: Date.now() - started,
    products: decorated,
    signals: [],
    currency: shop.currency || '',
    error: '',
  };
}
