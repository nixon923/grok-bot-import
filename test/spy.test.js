import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { classifyResponse, fetchWithBackoff, projectSpyRun } from '../server/spy/http.js';
import { bestSellerJsonOrderIsReal, parseBestSellerHandles } from '../server/spy/parse.js';
import { crawlStore } from '../server/spy/crawl.js';
import { refreshSpyStore } from '../server/spy/repo.js';
import { spyHome } from '../server/spy/folders.js';
import { sameProduct, seasonOf, signalsForProduct } from '../server/spy/signals.js';
import { SPY_WATCHLIST } from '../server/spy/watchlist.js';

const impulse = fs.readFileSync(new URL('./fixtures/spy/impulse.html', import.meta.url), 'utf8');
const dawn = fs.readFileSync(new URL('./fixtures/spy/dawn.html', import.meta.url), 'utf8');

test('best-seller HTML keeps theme order and drops repeats', () => {
  assert.deepEqual(parseBestSellerHandles(impulse), [
    'james-mens-textured-polo-shirt-button-placket-embroidered-detail',
    'orthopedic-sneakers-millie',
    'scarlett-womens-strappy-buckle-platform-comfortable-sandals',
  ]);
  assert.deepEqual(parseBestSellerHandles(dawn), [
    'bo-ivy-black',
    'louise-slide-sandal',
    'pleated-heel-mule',
  ]);
  assert.equal(bestSellerJsonOrderIsReal(
    ['a', 'b', 'c', 'd', 'e'],
    ['a', 'b', 'c', 'd', 'e'],
  ), false);
  assert.equal(bestSellerJsonOrderIsReal(
    ['a', 'b', 'c', 'd', 'e'],
    ['e', 'd', 'c', 'b', 'a'],
  ), true);
});

test('season tags and cross-store identity', () => {
  assert.equal(seasonOf("Women's Wool Winter Coat"), 'fw');
  assert.equal(seasonOf('Linen summer sandal'), 'ss');
  assert.equal(seasonOf('Black leather belt'), 'all');
  assert.equal(sameProduct(
    { title: "Women's Wool Wrap Coat", image_url: 'https://cdn.shopify.com/s/files/wool-wrap-coat.jpg' },
    { title: 'Wool Wrap Coat Womens', image_url: 'https://other.test/x.jpg' },
  ), 'title');
  assert.equal(sameProduct(
    { title: 'Ada Coat', image_url: 'https://cdn.shopify.com/s/files/wool-wrap-coat_1024x.jpg' },
    { title: 'Different name entirely here', image_url: 'https://cdn.shopify.com/s/files/wool-wrap-coat.jpg' },
  ), 'image');
  assert.equal(sameProduct(
    { title: 'Red Scarf', image_url: 'https://cdn.shopify.com/s/files/image.jpg' },
    { title: 'Blue Hat', image_url: 'https://cdn.shopify.com/s/files/image.jpg' },
  ), '');
});

test('new launch, rank jump, and no invented ranks', () => {
  const now = Date.parse('2026-11-09T00:00:00Z');
  const fresh = {
    handle: 'wool-coat',
    title: 'Wool Coat',
    created_at_shop: '2026-11-05T00:00:00Z',
    price: '90',
    available: true,
  };
  const first = signalsForProduct(fresh, { previous: null, now, rank: 4 });
  assert.deepEqual(first.map((item) => item.kind), ['new_launch']);
  const second = signalsForProduct(fresh, {
    previous: { handles: new Set(['wool-coat']), best: new Map([['linen-dress', 40]]) },
    now,
    rank: 8,
  });
  assert.equal(second.find((item) => item.kind === 'rank_jump').detail.includes('#8'), true);
  assert.ok(second.find((item) => item.kind === 'rank_jump').score > 40);
  const quiet = signalsForProduct(
    { ...fresh, created_at_shop: '2024-01-01T00:00:00Z' },
    { previous: { handles: new Set(['old']), best: null }, now, rank: null },
  );
  assert.deepEqual(quiet, []);
});

test('health labels stay honest', () => {
  assert.equal(classifyResponse({
    status: 200,
    finalUrl: 'https://zulafashion.com/collections/all',
    domain: 'darceylane.com',
  }).health, 'redirect_other_domain');
  assert.equal(classifyResponse({
    error: Object.assign(new Error('fetch failed'), { cause: { code: 'ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE' } }),
  }).health, 'ssl_failure');
  assert.equal(classifyResponse({ status: 401, finalUrl: 'https://nudeandnero.com/products.json', domain: 'nudeandnero.com' }).health, 'blocked_401');
  assert.equal(classifyResponse({ status: 404, finalUrl: 'https://egleboutique.com/products.json', domain: 'egleboutique.com' }).health, 'not_shopify');
});

test('429 backs off exponentially', async () => {
  let calls = 0;
  const sleeps = [];
  const response = await fetchWithBackoff('https://shop.example/products.json', {
    baseMs: 100,
    retries: 3,
    sleep: async (ms) => { sleeps.push(ms); },
    fetchImpl: async () => ({
      status: calls++ < 2 ? 429 : 200,
      url: 'https://shop.example/products.json',
      headers: { get: () => null },
    }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(sleeps, [100, 200]);
});

test('watchlist seeds and a crawl records health without fake ranks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-spy-'));
  const db = openDatabase({ dataDir: dir });
  const count = db.prepare('SELECT COUNT(*) AS n FROM spy_stores').get().n;
  assert.equal(count, SPY_WATCHLIST.length);
  const store = db.prepare(`SELECT * FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
  const catalog = {
    products: [
      product('wool-coat', "Women's Wool Winter Coat", '2026-11-08T00:00:00Z', '120.00'),
      product('linen-dress', "Women's Linen Summer Dress", '2026-06-01T00:00:00Z', '80.00'),
    ],
  };
  const html = `<a href="/products/linen-dress"></a><a href="/products/wool-coat"></a>`;
  const result = await refreshSpyStore(db, store.id, {
    sleep: async () => {},
    now: Date.parse('2026-11-09T00:00:00Z'),
    limits: { productPages: 1, bestPages: 1, delayMs: 0, newest: 200, best: 200 },
    fetchImpl: async (url) => ({
      status: 200,
      url,
      text: async () => (url.includes('collections/all?') ? html : JSON.stringify(catalog)),
      headers: { get: () => null },
    }),
  });
  assert.equal(result.store.health, 'ok');
  assert.equal(result.store.best_sellers, 'ok');
  const ranks = db.prepare(`SELECT p.handle, r.rank FROM spy_ranks r JOIN spy_products p ON p.id = r.product_id WHERE r.list = 'best' ORDER BY r.rank`).all();
  assert.deepEqual(ranks.map((row) => row.handle), ['linen-dress', 'wool-coat']);
  const launch = db.prepare(`SELECT kind FROM spy_signals WHERE kind = 'new_launch'`).all();
  assert.equal(launch.length, 1);
  const blocked = await refreshSpyStore(db, db.prepare(`SELECT id FROM spy_stores WHERE domain = 'nudeandnero.com'`).get().id, {
    sleep: async () => {},
    limits: { productPages: 1, bestPages: 1, delayMs: 0 },
    fetchImpl: async (url) => ({ status: 401, url, text: async () => '', headers: { get: () => null } }),
  });
  assert.equal(blocked.store.health, 'blocked_401');
  assert.equal(blocked.store.best_sellers, '');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM spy_products WHERE store_id = ?`).get(blocked.store.id).n, 0);
  db.close();
});

test('the production watchlist does not include the screenshot shops', () => {
  const banned = new Set(['allbirds.com', 'kith.com', 'parachutehome.com']);
  assert.equal(SPY_WATCHLIST.some((row) => banned.has(String(row.domain).replace(/^www\./, ''))), false);
});

test('catalog crawl keeps the whole feed and the first crawl is not all new', async () => {
  const pages = { 1: 250, 2: 3 };
  const result = await crawlStore({ domain: 'shop.example', category: "Women's Fashion" }, {
    sleep: async () => {},
    limits: { productPages: 16, bestPages: 1, delayMs: 0, newest: 200, best: 200 },
    fetchImpl: async (url) => {
      if (String(url).includes('page=3')) return { status: 200, url, text: async () => JSON.stringify({ products: [] }), headers: { get: () => null } };
      const page = Number((String(url).match(/page=(\d+)/) || [])[1] || 0);
      if (page) {
        const products = Array.from({ length: pages[page] || 0 }, (_, index) => product(`p${page}-${index}`, `Item ${index}`, '2020-01-01T00:00:00Z', '10.00'));
        return { status: 200, url, text: async () => JSON.stringify({ products }), headers: { get: () => null } };
      }
      if (String(url).includes('products.json?limit=1')) {
        return { status: 200, url, text: async () => JSON.stringify({ products: [product('probe', 'Probe', '2020-01-01T00:00:00Z', '10')] }), headers: { get: () => null } };
      }
      return { status: 200, url, text: async () => (String(url).includes('collections') ? '<a href="/products/p1-0"></a>' : '{}'), headers: { get: () => null } };
    },
  });
  assert.equal(result.products.length, 253);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-spy-base-'));
  const db = openDatabase({ dataDir: dir });
  const store = db.prepare(`SELECT id FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
  const one = { products: [product('coat', "Women's Wool Coat", '2026-11-01T00:00:00Z', '40.00')] };
  const fetchImpl = async (url) => ({
    status: 200,
    url,
    text: async () => (String(url).includes('collections') ? '<a href="/products/coat"></a>' : JSON.stringify(url.includes('limit=1') ? { products: [one.products[0]] } : one)),
    headers: { get: () => null },
  });
  await refreshSpyStore(db, store.id, { sleep: async () => {}, limits: { productPages: 1, bestPages: 1, delayMs: 0 }, fetchImpl });
  const first = spyHome(db).stores.find((item) => item.id === store.id);
  assert.equal(first.product_count, 1);
  assert.equal(first.new_week, 0);
  one.products.push(product('dress', "Women's Linen Dress", '2026-11-08T00:00:00Z', '50.00'));
  await refreshSpyStore(db, store.id, { sleep: async () => {}, limits: { productPages: 1, bestPages: 1, delayMs: 0 }, fetchImpl });
  const second = spyHome(db).stores.find((item) => item.id === store.id);
  assert.equal(second.product_count, 2);
  assert.equal(second.new_week, 1);
  db.close();
});

test('five hundred stores stay a short daily job', () => {
  const plan = projectSpyRun();
  assert.equal(plan.requests, 5000);
  assert.ok(plan.wall_minutes < 90);
  assert.ok(plan.db_mb < 200);
});

function product(handle, title, created, price) {
  return {
    handle,
    title,
    created_at: created,
    product_type: 'Apparel',
    tags: ['Women'],
    variants: [{ price, available: true, compare_at_price: null }],
    images: [{ src: `https://cdn.shopify.com/s/files/${handle}.jpg` }],
  };
}
