import {
  bestSellerJsonOrderIsReal,
  newestFromPages,
  normalizeDomain,
  parseBestSellerHandles,
  productFromJson,
} from './parse.js';
import { classifyResponse, fetchWithBackoff } from './http.js';
import {
  classifyListing,
  imageFilename,
  sameProduct,
  signalsForProduct,
  titleSignature,
} from './signals.js';

const LIMITS = {
  newest: 200,
  best: 200,
  productPages: 16,
  bestPages: 8,
  delayMs: 400,
};

export function spyLimits() {
  return {
    newest: 200,
    best: 200,
    productPages: positiveInt(process.env.SPY_PRODUCT_PAGES, LIMITS.productPages, 1, 20),
    bestPages: positiveInt(process.env.SPY_BEST_PAGES, LIMITS.bestPages, 1, 20),
    delayMs: positiveInt(process.env.SPY_DELAY_MS, LIMITS.delayMs, 0, 5000),
    concurrency: positiveInt(process.env.SPY_CONCURRENCY, 4, 1, 8),
  };
}

function positiveInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export async function crawlStore(store, options = {}) {
  const limits = { ...spyLimits(), ...options.limits };
  const fetchImpl = options.fetchImpl || fetch;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = options.now || Date.now();
  const domain = normalizeDomain(store.domain);
  const started = now;
  let requests = 0;
  let first = true;

  async function get(url) {
    if (!first && limits.delayMs) await sleep(limits.delayMs);
    first = false;
    requests += 1;
    try {
      const response = await fetchWithBackoff(url, { fetchImpl, sleep });
      const text = await response.text();
      return { status: response.status, url: response.url || url, text, error: null };
    } catch (error) {
      return { status: 0, url, text: '', error };
    }
  }

  let currency = '';
  const probe = await get(`https://${domain}/products.json?limit=1`);
  const health = classifyResponse({ status: probe.status, finalUrl: probe.url, domain, error: probe.error });
  if (health.health !== 'ok') {
    return finish({ health, bestSellers: '', requests, started, now, products: [], ranks: [], signals: [], error: health.detail });
  }

  let probeBody;
  try { probeBody = JSON.parse(probe.text); } catch { probeBody = null; }
  if (!probeBody || !Array.isArray(probeBody.products)) {
    return finish({
      health: { health: 'not_shopify', detail: 'products.json was not a Shopify catalog.' },
      bestSellers: 'unavailable',
      requests,
      started,
      now: Date.now(),
      products: [],
      signals: [],
      error: 'products.json was not a Shopify catalog.',
    });
  }

  const meta = await get(`https://${domain}/meta.json`);
  if (meta.status === 200 && meta.text) {
    try {
      const parsed = JSON.parse(meta.text);
      if (typeof parsed.currency === 'string' && /^[A-Za-z]{3}$/.test(parsed.currency)) {
        currency = parsed.currency.toUpperCase();
      }
    } catch {
      currency = '';
    }
  }

  const pages = [];
  for (let page = 1; page <= limits.productPages; page += 1) {
    const next = await get(`https://${domain}/products.json?limit=250&page=${page}`);
    if (next.status !== 200) break;
    let body;
    try { body = JSON.parse(next.text); } catch { break; }
    if (!Array.isArray(body.products) || !body.products.length) break;
    pages.push(body);
    if (body.products.length < 250) break;
  }

  const catalog = new Map();
  for (const page of pages) {
    for (const raw of page.products || []) {
      const product = productFromJson(raw, domain);
      if (product && !catalog.has(product.handle)) catalog.set(product.handle, product);
    }
  }
  const newest = newestFromPages(pages, domain, limits.newest);

  let bestHandles = [];
  for (let page = 1; page <= limits.bestPages && bestHandles.length < limits.best; page += 1) {
    const html = await get(`https://${domain}/collections/all?sort_by=best-selling&page=${page}`);
    if (html.status !== 200) break;
    const redirect = classifyResponse({ status: html.status, finalUrl: html.url, domain, error: null });
    if (redirect.health === 'redirect_other_domain') {
      return finish({
        health: redirect,
        bestSellers: 'unavailable',
        requests,
        started,
        now,
        products: [],
        ranks: [],
        signals: [],
        error: `Best-sellers redirected to ${redirect.detail}.`,
      });
    }
    const before = bestHandles.length;
    for (const handle of parseBestSellerHandles(html.text)) {
      if (!bestHandles.includes(handle)) bestHandles.push(handle);
      if (bestHandles.length >= limits.best) break;
    }
    if (bestHandles.length === before) break;
  }

  let bestStatus = bestHandles.length ? 'ok' : 'unavailable';
  if (!bestHandles.length) {
    const sorted = await get(`https://${domain}/collections/all/products.json?limit=250&sort_by=best-selling`);
    if (sorted.status === 200) {
      try {
        const parsed = JSON.parse(sorted.text);
        const sortedHandles = (parsed.products || []).map((item) => item.handle).filter(Boolean);
        const defaultHandles = (pages[0]?.products || []).map((item) => item.handle).filter(Boolean);
        if (bestSellerJsonOrderIsReal(defaultHandles, sortedHandles)) {
          bestHandles = sortedHandles.slice(0, limits.best);
          bestStatus = 'ok';
          for (const raw of parsed.products || []) {
            const product = productFromJson(raw, domain);
            if (product && !catalog.has(product.handle)) catalog.set(product.handle, product);
          }
        }
      } catch { /* leave unavailable */ }
    }
  }

  const chosen = new Map();
  newest.forEach((product, index) => {
    chosen.set(product.handle, { ...(catalog.get(product.handle) || product), newestRank: index + 1, bestRank: null });
  });
  bestHandles.forEach((handle, index) => {
    const product = catalog.get(handle) || chosen.get(handle);
    if (!product) return;
    const row = chosen.get(handle) || { ...product, newestRank: null, bestRank: null };
    row.bestRank = index + 1;
    chosen.set(handle, row);
  });

  const products = [...catalog.values()].map((product) => decorate({
    ...product,
    newestRank: chosen.get(product.handle)?.newestRank || null,
    bestRank: chosen.get(product.handle)?.bestRank || null,
  }, store));
  const previous = options.previous || null;
  const signals = [];
  for (const product of products) {
    for (const signal of signalsForProduct(product, {
      previous,
      now,
      rank: product.bestRank,
      priceSignals: options.priceSignals === true,
    })) {
      signals.push({ ...signal, handle: product.handle });
    }
  }
  return finish({
    health: { health: 'ok', detail: '' },
    bestSellers: bestStatus,
    requests,
    started,
    now,
    products,
    signals,
    currency,
    error: bestStatus === 'unavailable' ? 'Best-seller order was not available. Ranks were not invented.' : '',
  });
}

export function decorate(product, store) {
  const listing = classifyListing({
    title: product.title,
    productType: product.product_type,
    tags: product.tags,
    storeCategory: store.category,
  });
  return {
    ...product,
    season: listing.legacy_season,
    audience: listing.audience,
    category_path: listing.category_path,
    class_season: listing.season,
    class_department: listing.department,
    class_confidence: listing.confidence,
    class_version: listing.version,
    class_season_source: listing.season_hit ? 'rule' : '',
    image_filename: imageFilename(product.image_url),
    title_signature: titleSignature(product.title),
  };
}

function finish({ health, bestSellers, requests, started, now, products, signals, error, currency = '' }) {
  return {
    health: health.health,
    health_detail: health.detail || '',
    best_sellers: bestSellers,
    request_count: requests,
    duration_ms: Math.max(0, Date.now() - started),
    products,
    signals,
    currency,
    error: error || '',
  };
}

export async function crawlPool(stores, worker, concurrency) {
  const limit = Math.max(1, concurrency || 4);
  const results = new Array(stores.length);
  let cursor = 0;
  async function run() {
    while (cursor < stores.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(stores[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, stores.length) }, () => run()));
  return results;
}

export function crossStoreMatches(product, others) {
  return (others || []).filter((other) => other.store_id !== product.store_id && sameProduct(product, other));
}
