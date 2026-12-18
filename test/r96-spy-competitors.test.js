// R96: Spy competitors rebuild — add + crawl on add, preview suggestions, category suggestion,
// weekly schedule, baseline, migration, edit/remove, light home payload, bulk import helpers.
// No real network: crawls and fetches are injected fakes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { getSetting, openDatabase, setSetting } from '../server/db.js';
import {
  addCompetitors,
  dueStores,
  migrateCategory,
  migrateSpyR96,
  previewStore,
  refreshDueStores,
  suggestCategory,
  suggestCountry,
  applySuggestedCategory,
  applySuggestedCountry,
} from '../server/spy/competitors.js';
import { spyHome } from '../server/spy/folders.js';
import { listSpyFeed, refreshSpyStore } from '../server/spy/repo.js';
import { runDue } from '../server/spy/schedule.js';
import { chunkItems, copyTagsToSelected, importInChunks, importOutcome, importToast } from '../src/spyImport.js';

function tmpDb() {
  return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'r96-')) });
}

async function serve(db, opts) {
  const app = createApp(db, opts);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}

function addStore(db, domain, extra = {}) {
  const stamp = new Date().toISOString();
  const info = db.prepare(`INSERT INTO spy_stores (domain, name, cohort, category, market, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(domain, extra.name || domain, extra.cohort || 'competitor', extra.category || '', extra.market || '', stamp, stamp);
  return Number(info.lastInsertRowid);
}

function addProducts(db, storeId, dept, n, extra = {}) {
  const stamp = extra.first_seen_at || new Date().toISOString();
  const ins = db.prepare(`INSERT INTO spy_products (store_id, handle, title, image_url, class_department, status, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  for (let i = 0; i < n; i += 1) {
    ins.run(storeId, `${dept}-${i}-${Math.random().toString(36).slice(2, 7)}`, `${dept} ${i}`, extra.image || `https://cdn.shopify.com/s/files/${dept}-${i}.jpg`, dept, extra.status || 'new', stamp, stamp);
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

// 1
test('adding a new store queues one crawl and returns without waiting', async () => {
  const db = tmpDb();
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { call, close } = await serve(db, { spyCrawl: async () => { calls += 1; await gate; } });
  try {
    const res = await call('POST', '/api/spy/stores', { url: 'https://www.new-shop.example/collections/all', country: 'de', category: 'Women' });
    assert.equal(res.status, 201);
    assert.equal(res.body.crawl, 'queued');
    assert.equal(res.body.results[0].status, 'added');
    const id = res.body.results[0].id;
    await flush();
    assert.equal(calls, 1, 'mock crawler called once');
    const status = await call('GET', `/api/spy/stores/${id}/status`);
    assert.equal(status.body.crawl_state, 'crawling', 'responded before the crawl finished');
    const row = db.prepare('SELECT domain, market, category, category_manual FROM spy_stores WHERE id = ?').get(id);
    assert.deepEqual({ ...row }, { domain: 'new-shop.example', market: 'DE', category: 'Women', category_manual: 1 });
    release();
    await flush();
    assert.notEqual((await call('GET', `/api/spy/stores/${id}/status`)).body.crawl_state, 'crawling');
  } finally {
    release();
    await close();
    db.close();
  }
});

// 2
test('re-adding an existing domain keeps its details and reports exists', async () => {
  const db = tmpDb();
  let calls = 0;
  const { call, close } = await serve(db, { spyCrawl: async () => { calls += 1; } });
  try {
    const id = addStore(db, 'kept.example', { category: 'Home', market: 'GB/US' });
    db.prepare('UPDATE spy_stores SET trustpilot_reviews = 2154 WHERE id = ?').run(id);
    const res = await call('POST', '/api/spy/stores', { url: 'kept.example', country: 'FR', category: 'Men', trustpilot_reviews: 1 });
    assert.equal(res.body.results[0].status, 'exists');
    assert.equal(res.body.results[0].exists, true);
    assert.equal(res.body.results[0].id, id);
    const row = db.prepare('SELECT market, category, trustpilot_reviews FROM spy_stores WHERE id = ?').get(id);
    assert.deepEqual({ ...row }, { market: 'GB/US', category: 'Home', trustpilot_reviews: 2154 });
    await flush();
    assert.equal(calls, 0);
    const multi = addCompetitors(db, { urls: ['kept.example', 'not a url', 'fresh-one.example'] }, { queue: () => 'queued' });
    assert.deepEqual(multi.results.map((r) => r.status), ['exists', 'invalid', 'added']);
    const several = addCompetitors(db, { urls: ['laden.de', 'plain-two.example'] }, { queue: () => 'queued' });
    const market = (rid) => db.prepare('SELECT market FROM spy_stores WHERE id = ?').get(rid).market;
    assert.equal(market(several.ids[0]), 'DE', 'several URLs: each gets its own suggested country');
    assert.equal(market(several.ids[1]), '');
    db.prepare(`UPDATE spy_stores SET currency = 'GBP' WHERE id = ?`).run(several.ids[1]);
    applySuggestedCountry(db, several.ids[1]);
    assert.equal(market(several.ids[1]), 'GB', 'blank country filled from crawled currency');
  } finally {
    await close();
    db.close();
  }
});

// 3
test('preview country suggestion order and Shopify check', async () => {
  assert.deepEqual(suggestCountry({ domain: 'shop.de', shipsTo: ['US'], currency: 'EUR' }), { country: 'US', reason: 'ships_to' });
  assert.equal(suggestCountry({ domain: 'shop.co.uk', shipsTo: ['US', 'CA'] }).country, 'GB');
  assert.equal(suggestCountry({ domain: 'shop.com.au' }).country, 'AU');
  assert.equal(suggestCountry({ domain: 'shop.com', currency: 'GBP' }).country, 'GB');
  assert.equal(suggestCountry({ domain: 'shop.com', currency: 'EUR' }).country, '');
  assert.equal(suggestCountry({ domain: 'shop.com', currency: 'USD' }).country, '');

  const db = tmpDb();
  const fake = (meta, products) => async (url) => {
    const body = String(url).includes('meta.json') ? meta : products;
    return { status: body ? 200 : 404, url, text: async () => JSON.stringify(body || {}), headers: { get: () => null } };
  };
  // meta.json country is the business address: never the suggestion on its own.
  const hk = await previewStore(db, 'leon.example', { fetchImpl: fake({ name: 'Leon', country: 'HK', currency: 'USD', ships_to_countries: ['US', 'GB'] }, { products: [] }) });
  assert.equal(hk.suggested_country, '');
  assert.equal(hk.is_shopify, true);
  assert.equal(hk.name, 'Leon');
  const nl = await previewStore(db, 'https://www.belcien.example/products/x', { fetchImpl: fake({ country: 'NL', currency: 'USD', ships_to_countries: ['US'] }, { products: [] }) });
  assert.equal(nl.domain, 'belcien.example');
  assert.equal(nl.suggested_country, 'US');
  const notShop = await previewStore(db, 'plain.example', { fetchImpl: fake(null, null) });
  assert.equal(notShop.is_shopify, false);
  const york = await previewStore(db, 'york-fashion.com', { fetchImpl: fake({}, { products: [] }) });
  assert.equal(york.exists, true);
  db.close();
});

// 4
test('category suggestion from products, never over a manual category', () => {
  const db = tmpDb();
  const women = addStore(db, 'w.example');
  addProducts(db, women, 'women', 7); addProducts(db, women, 'misc', 3);
  assert.equal(suggestCategory(db, women), 'Women');
  const mixed = addStore(db, 'mix.example');
  addProducts(db, mixed, 'women', 4); addProducts(db, mixed, 'men', 4); addProducts(db, mixed, 'home', 2);
  assert.equal(suggestCategory(db, mixed), 'Fashion');
  const home = addStore(db, 'h.example');
  addProducts(db, home, 'home', 6); addProducts(db, home, 'misc', 4);
  assert.equal(suggestCategory(db, home), 'Home');
  const misc = addStore(db, 'm.example');
  addProducts(db, misc, 'misc', 5); addProducts(db, misc, 'women', 3); addProducts(db, misc, 'men', 1);
  assert.equal(suggestCategory(db, misc), 'General');

  applySuggestedCategory(db, women);
  assert.equal(db.prepare('SELECT category FROM spy_stores WHERE id = ?').get(women).category, 'Women');
  db.prepare(`UPDATE spy_stores SET category = 'Men', category_manual = 1 WHERE id = ?`).run(home);
  applySuggestedCategory(db, home);
  assert.equal(db.prepare('SELECT category FROM spy_stores WHERE id = ?').get(home).category, 'Men');
  db.close();
});

// 5
test('weekly schedule: 6 days not due, 7 days due, failures retried weekly, shelf every poll', async () => {
  const db = tmpDb();
  db.prepare('UPDATE spy_stores SET enabled = 0').run();
  const now = new Date('2026-12-18T12:00:00Z');
  const daysAgo = (d) => new Date(now.getTime() - d * 86400000).toISOString();
  const six = addStore(db, 'six.example');
  const seven = addStore(db, 'seven.example');
  const failing = addStore(db, 'fail.example');
  db.prepare('UPDATE spy_stores SET last_attempt_at = ?, last_fetch_at = ? WHERE id = ?').run(daysAgo(6), daysAgo(6), six);
  db.prepare('UPDATE spy_stores SET last_attempt_at = ?, last_fetch_at = ? WHERE id = ?').run(daysAgo(7), daysAgo(7), seven);
  db.prepare(`UPDATE spy_stores SET last_attempt_at = ?, last_fetch_at = ?, health = 'error' WHERE id = ?`).run(daysAgo(3), daysAgo(3), failing);
  const crawled = [];
  await refreshDueStores(db, { now, refresh: async (_d, id) => { crawled.push(id); } });
  assert.deepEqual(crawled, [seven]);
  assert.deepEqual(dueStores(db, new Date(now.getTime() + 4 * 86400000)).map((s) => s.id).sort(), [six, seven, failing].sort());

  // A real crawl attempt (even a failing one) stamps last_attempt_at, so it is not retried next poll.
  await refreshSpyStore(db, failing, { sleep: async () => {}, limits: { productPages: 1, bestPages: 1, delayMs: 0 }, fetchImpl: async (url) => ({ status: 403, url, text: async () => '', headers: { get: () => null } }) });
  assert.ok(!dueStores(db, new Date()).some((s) => s.id === failing));

  db.prepare('INSERT OR REPLACE INTO job_runs (job, last_run_at) VALUES (?, ?)').run('spy_refresh', now.toISOString());
  let shelf = 0;
  let spy = 0;
  const ran = await runDue(db, new Date(now.getTime() + 3600000), { spy_refresh: async () => { spy += 1; }, picks_shelf: () => { shelf += 1; } });
  assert.equal(ran, false);
  assert.equal(spy, 0);
  assert.equal(shelf, 1, 'shelf runner called on a poll with no Spy crawl due');
  db.close();
});

// 6
test('baseline: first crawl is not new, later first-seen products are new', async () => {
  const db = tmpDb();
  const id = addStore(db, 'base.example');
  const products = [{ handle: 'coat', title: "Women's Coat", created_at: '2026-11-01T00:00:00Z', variants: [{ price: '40.00' }], images: [{ src: 'https://cdn.shopify.com/coat.jpg' }] }];
  const fetchImpl = async (url) => ({
    status: 200,
    url,
    text: async () => (String(url).includes('collections') ? '<a href="/products/coat"></a>' : JSON.stringify({ products })),
    headers: { get: () => null },
  });
  const opts = { sleep: async () => {}, limits: { productPages: 1, bestPages: 1, delayMs: 0 }, fetchImpl };
  await refreshSpyStore(db, id, opts);
  let feed = listSpyFeed(db, { store: id });
  assert.equal(feed.products.filter((p) => p.is_new).length, 0);
  await new Promise((resolve) => setTimeout(resolve, 5));
  products.push({ handle: 'dress', title: "Women's Dress", created_at: '2026-12-01T00:00:00Z', variants: [{ price: '50.00' }], images: [] });
  await refreshSpyStore(db, id, opts);
  feed = listSpyFeed(db, { store: id });
  assert.deepEqual(feed.products.filter((p) => p.is_new).map((p) => p.handle), ['dress']);
  assert.equal(spyHome(db).stores.find((s) => s.id === id).new_count, 1);
  db.close();
});

// 7
test('migration maps categories and markets, keeps products and statuses', () => {
  assert.equal(migrateCategory("Women's Fashion"), 'Women');
  assert.equal(migrateCategory('General'), 'General');
  assert.equal(migrateCategory('Home & Living'), 'Home');
  assert.equal(migrateCategory("Men's Wear"), 'Men');
  assert.equal(migrateCategory('Fashion Basics'), 'Fashion');
  assert.equal(migrateCategory('Gadgets'), 'General');

  const db = tmpDb();
  // A fresh DB is seeded and migrated on open.
  const seeded = db.prepare(`SELECT category, COUNT(*) AS n FROM spy_stores WHERE cohort != 'own' GROUP BY category`).all().map((r) => r.category);
  assert.ok(seeded.every((c) => ['General', 'Home', 'Fashion', 'Women', 'Men'].includes(c)), seeded.join(','));

  setSetting(db, 'spy_r96_migrated', '');
  const a = addStore(db, 'a.example', { category: "Women's Fashion", market: 'UK' });
  const b = addStore(db, 'b.example', { category: '', market: 'GB/US/CA' });
  addProducts(db, b, 'home', 3, { status: 'approved' });
  db.prepare(`UPDATE spy_stores SET enabled = 0 WHERE id = ?`).run(b);
  const before = db.prepare('SELECT id, status, class_department FROM spy_products WHERE store_id = ? ORDER BY id').all(b).map((r) => ({ ...r }));
  migrateSpyR96(db, { getSetting, setSetting });
  const rowA = db.prepare('SELECT category, category_manual, market FROM spy_stores WHERE id = ?').get(a);
  assert.deepEqual({ ...rowA }, { category: 'Women', category_manual: 1, market: 'GB' });
  const rowB = db.prepare('SELECT category, category_manual, market, enabled FROM spy_stores WHERE id = ?').get(b);
  assert.deepEqual({ ...rowB }, { category: 'Home', category_manual: 0, market: 'GB/US/CA', enabled: 0 });
  assert.deepEqual(db.prepare('SELECT id, status, class_department FROM spy_products WHERE store_id = ? ORDER BY id').all(b).map((r) => ({ ...r })), before);
  assert.equal(getSetting(db, 'spy_r96_migrated'), 'done');
  db.close();
});

// 8
test('PATCH edits details; DELETE removes a competitor and refuses own stores', async () => {
  const db = tmpDb();
  const { call, close } = await serve(db, { spyCrawl: async () => {} });
  try {
    const id = addStore(db, 'edit.example');
    addProducts(db, id, 'women', 2);
    const patched = await call('PATCH', `/api/spy/stores/${id}`, { name: 'Edit Co', country: 'uk/us', category: 'fashion', trustpilot_reviews: '2,154', trustpilot_score: 4.3 });
    assert.equal(patched.status, 200);
    const row = db.prepare('SELECT name, market, category, category_manual, trustpilot_reviews, trustpilot_score FROM spy_stores WHERE id = ?').get(id);
    assert.deepEqual({ ...row }, { name: 'Edit Co', market: 'GB/US', category: 'Fashion', category_manual: 1, trustpilot_reviews: 2154, trustpilot_score: 4.3 });

    const removed = await call('DELETE', `/api/spy/stores/${id}`);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.products, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM spy_products WHERE store_id = ?').get(id).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM spy_stores WHERE id = ?').get(id).n, 0);

    const own = addStore(db, 'own.example', { cohort: 'own' });
    const refused = await call('DELETE', `/api/spy/stores/${own}`);
    assert.equal(refused.status, 400);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM spy_stores WHERE id = ?').get(own).n, 1);
  } finally {
    await close();
    db.close();
  }
});

// 9
test('GET /api/spy/home is light: one thumbnail, flags, category, Trustpilot, new count, crawl state', async () => {
  const db = tmpDb();
  const { call, close } = await serve(db, { spyCrawl: async () => {} });
  try {
    const id = addStore(db, 'home-list.example', { category: 'Women', market: 'GB/US' });
    db.prepare('UPDATE spy_stores SET trustpilot_reviews = 2154, trustpilot_score = 4.4 WHERE id = ?').run(id);
    addProducts(db, id, 'women', 5);
    const res = await call('GET', '/api/spy/home');
    const store = res.body.stores.find((s) => s.id === id);
    assert.equal(store.images.length, 1);
    assert.match(store.thumb, /width=160/);
    assert.deepEqual(store.countries, ['GB', 'US']);
    assert.equal(store.category, 'Women');
    assert.equal(store.trustpilot_reviews, 2154);
    assert.equal(store.trustpilot_score, 4.4);
    assert.equal(store.product_count, 5);
    assert.equal(store.new_count, 0);
    assert.equal(store.crawl_state, 'never');
    const detail = await call('GET', `/api/spy/stores/${id}`);
    assert.equal(detail.body.store.name, 'home-list.example');
    const src = fs.readFileSync('server/spy/folders.js', 'utf8');
    const body = src.slice(src.indexOf('export function spyHome'), src.indexOf('export function listSpyForBot'));
    assert.ok(!body.includes('assignAutoFolders('), 'no folder assignment on read');
  } finally {
    await close();
    db.close();
  }
});

// 10
test('bulk import client chunks ≤ 50, counts products and marks only successes', async () => {
  const items = Array.from({ length: 120 }, (_, i) => ({ spy_product_id: i + 1, store_ids: ['adler-house', 'adler-bay'] }));
  assert.deepEqual(chunkItems(items).map((c) => c.length), [50, 50, 20]);
  const sizes = [];
  const progress = [];
  const outcome = await importInChunks(items, async (batch) => {
    sizes.push(batch.length);
    return {
      results: batch.flatMap((item) => (item.spy_product_id % 10 === 0
        ? [{ spy_product_id: item.spy_product_id, error: 'boom' }]
        : [{ spy_product_id: item.spy_product_id, store: 'adler-house' }, { spy_product_id: item.spy_product_id, store: 'adler-bay' }])),
    };
  }, (done, total) => progress.push(`${done}/${total}`));
  assert.deepEqual(sizes, [50, 50, 20]);
  assert.deepEqual(progress, ['50/120', '100/120', '120/120']);
  assert.equal(outcome.ok.length, 108);
  assert.equal(Object.keys(outcome.failed).length, 12);
  assert.equal(importToast(outcome.ok.length, 12, ['Adler House', 'Adler Bay']), '108 imported to Adler House, Adler Bay · 12 failed');
  const partial = importOutcome([{ spy_product_id: 5 }], [{ spy_product_id: 5, error: 'x' }, { spy_product_id: 5, store: 'adler-bay' }]);
  assert.deepEqual(partial.ok, [5]);
  const src = fs.readFileSync('src/SpyStore.jsx', 'utf8');
  assert.ok(src.includes('importInChunks'));
  assert.ok(!src.includes('Apply tags to all'));
  assert.ok(src.includes('size_chart_text'));
});

// 11
test('Copy tags to selected copies the first selected card only to selected cards', () => {
  const products = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
  const tags = { 1: ['MEN', 'SHOES'], 2: ['WOMEN', 'CLOTHING'], 3: ['HOME'], 4: [] };
  const copy = copyTagsToSelected(products, new Set([4, 2, 3]), (id) => tags[id]);
  assert.deepEqual(copy, { tags: ['WOMEN', 'CLOTHING'], ids: [3, 4] });
  assert.equal(copyTagsToSelected(products, new Set(), (id) => tags[id]), null);
});

// 12 lives in test/r51-spy-grid.test.js (AliPrice / select circle) and must keep passing.
test('Spy home rows use small lazy thumbnails, store cards keep the large AliPrice image', () => {
  const home = fs.readFileSync('src/SpyHome.jsx', 'utf8');
  assert.match(home, /loading="lazy"/);
  assert.match(home, /decoding="async"/);
  const store = fs.readFileSync('src/SpyStore.jsx', 'utf8');
  assert.ok(!/draggable=\{?["']?false/.test(store));
  assert.ok(store.includes('spy2-bulk-check'));
});
