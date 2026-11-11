import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { getSetting, openDatabase } from '../server/db.js';
import { displayImageUrl, listSpyFeed, overrideSpyClass, refreshSpyStore } from '../server/spy/repo.js';
import { classifyListing } from '../server/spy/signals.js';

test('classifier is deterministic and marks unknowns low confidence', () => {
  const coat = classifyListing({
    title: "Women's Wool Winter Coat",
    productType: 'Apparel',
    tags: ['Women'],
    storeCategory: "Women's Fashion",
  });
  assert.equal(coat.season, 'winter');
  assert.equal(coat.department, 'women');
  assert.equal(coat.confidence, 'high');
  assert.equal(coat.legacy_season, 'fw');
  assert.equal(coat.version, 1);

  const sandal = classifyListing({ title: 'Linen summer sandal', tags: ['Men'] });
  assert.equal(sandal.season, 'summer');
  assert.equal(sandal.department, 'men');
  assert.equal(sandal.confidence, 'high');

  const belt = classifyListing({ title: 'Black leather belt' });
  assert.equal(belt.season, 'evergreen');
  assert.equal(belt.department, 'misc');
  assert.equal(belt.confidence, 'low');

  const both = classifyListing({ title: 'Wool summer coat', tags: ['Women'] });
  assert.equal(both.season, 'evergreen');
  assert.equal(both.confidence, 'low');

  const home = classifyListing({ title: 'Linen cushion', storeCategory: 'Home' });
  assert.equal(home.department, 'home');
  assert.equal(home.season, 'summer');
});

test('shopify image keeps the CDN url and asks for a width', () => {
  const sized = displayImageUrl('https://cdn.shopify.com/s/files/1/coat.jpg');
  assert.match(sized, /^https:\/\/cdn\.shopify\.com\/s\/files\/1\/coat\.jpg\?width=480$/);
  assert.equal(displayImageUrl('https://example.com/a.jpg'), 'https://example.com/a.jpg');
});

test('feed is paged, classified, and a manual class survives the next crawl', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-hub-'));
  const db = openDatabase({ dataDir: dir });
  const store = db.prepare(`SELECT * FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
  const catalog = {
    products: [
      product('wool-coat', "Women's Wool Winter Coat", '2026-11-08T00:00:00Z', '120.00', '160.00'),
      product('linen-dress', "Women's Linen Summer Dress", '2026-06-01T00:00:00Z', '80.00', ''),
      product('belt', 'Black leather belt', '2026-01-01T00:00:00Z', '40.00', '40.00'),
    ],
  };
  const html = `<a href="/products/linen-dress"></a><a href="/products/wool-coat"></a>`;
  const fetchImpl = async (url) => ({
    status: 200,
    url,
    headers: { get: () => null },
    text: async () => {
      if (url.includes('meta.json')) return JSON.stringify({ currency: 'gbp' });
      if (url.includes('collections/all?')) return html;
      return JSON.stringify(catalog);
    },
  });
  await refreshSpyStore(db, store.id, {
    sleep: async () => {},
    now: Date.parse('2026-11-09T00:00:00Z'),
    limits: { productPages: 1, bestPages: 1, delayMs: 0, newest: 200, best: 200 },
    fetchImpl,
  });
  const saved = db.prepare(`SELECT class_season, class_department, class_confidence FROM spy_products WHERE handle = 'belt'`).get();
  assert.equal(saved.class_season, 'evergreen');
  assert.equal(saved.class_department, 'women');
  assert.equal(saved.class_confidence, 'low');
  assert.equal(db.prepare(`SELECT currency FROM spy_stores WHERE id = ?`).get(store.id).currency, 'GBP');

  const winter = listSpyFeed(db, { season: 'winter', tab: 'all' });
  assert.equal(winter.total, 3);
  assert.equal(winter.filtered, 1);
  assert.equal(winter.products[0].handle, 'wool-coat');
  assert.equal(winter.facets.season.winter, 1);
  assert.equal(winter.facets.season.summer, 1);
  assert.equal(winter.facets.season.evergreen, 1);
  assert.equal(winter.facets.department.women, 3);
  assert.equal(winter.products[0].currency, 'GBP');
  assert.match(winter.products[0].image_url, /cdn\.shopify\.com/);
  assert.match(winter.products[0].image_url, /width=480/);
  assert.equal(winter.products[0].image_url.includes('/spy-img/'), false);

  const best = listSpyFeed(db, { tab: 'bestsellers', season: 'summer' });
  assert.deepEqual(best.products.map((row) => row.handle), ['linen-dress']);

  const coat = db.prepare(`SELECT id FROM spy_products WHERE handle = 'wool-coat'`).get();
  overrideSpyClass(db, coat.id, { season: 'summer', department: 'men' });
  await refreshSpyStore(db, store.id, {
    sleep: async () => {},
    now: Date.parse('2026-11-10T00:00:00Z'),
    limits: { productPages: 1, bestPages: 1, delayMs: 0, newest: 200, best: 200 },
    fetchImpl,
  });
  const kept = db.prepare(`SELECT class_season, class_department, class_manual FROM spy_products WHERE id = ?`).get(coat.id);
  assert.equal(kept.class_season, 'summer');
  assert.equal(kept.class_department, 'men');
  assert.equal(kept.class_manual, 1);

  const stamp = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO spy_products (
      store_id, handle, title, product_url, price, created_at_shop, image_url, season, audience,
      class_season, class_department, class_confidence, class_version, first_seen_at, updated_at
    ) VALUES (?, ?, 'Extra', 'https://york-fashion.com/products/extra', '10', ?, ?, 'all', 'general', 'evergreen', 'misc', 'low', 1, ?, ?)`,
  );
  for (let i = 0; i < 70; i += 1) insert.run(store.id, `extra-${i}`, stamp, `https://cdn.shopify.com/s/files/${i}.jpg`, stamp, stamp);
  const page = listSpyFeed(db, { tab: 'all', limit: 48, page: 2 });
  assert.equal(page.products.length, 25);
  assert.equal(page.pages, 2);
  assert.equal(page.total, 73);
  db.close();
});

test('weekly finds require a saved supplier and import into the candidate queue', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-finds-'));
  const db = openDatabase({ dataDir: dir });
  const app = createApp(db);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = getSetting(db, 'bot_api_key');
  try {
    const rejected = await fetch(`${base}/bot/v1/spy/finds`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        offer_url: 'https://detail.1688.com/offer/1.html',
        image_url: 'https://cbu01.alicdn.com/img.jpg',
        price_cny: 38,
        title: 'Wool coat',
        supplier_ref: 'shop.1688.com',
      }),
    });
    assert.equal(rejected.status, 400);

    const added = await fetch(`${base}/api/spy/suppliers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shop_url: 'https://shop.1688.com/page/offerlist.htm', note: 'trusted' }),
    });
    assert.equal(added.status, 201);

    const posted = await fetch(`${base}/bot/v1/spy/finds`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        offer_url: 'https://detail.1688.com/offer/1.html',
        image_url: 'https://cbu01.alicdn.com/img.jpg',
        price_cny: 38,
        title: "Women's wool coat",
        season: 'winter',
        department: 'women',
        supplier_ref: 'shop.1688.com',
      }),
    });
    assert.equal(posted.status, 201);
    const body = await posted.json();
    assert.equal(body.find.season, 'winter');
    assert.equal(body.find.confidence, 'high');
    assert.equal(body.find.price_cny, 38);

    const imported = await fetch(`${base}/api/spy/finds/${body.find.id}/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ store: 'adler-house' }),
    });
    assert.equal(imported.status, 201);
    const candidate = await imported.json();
    const row = db.prepare('SELECT supplier_url, cost_cny, store_slug FROM candidates WHERE id = ?').get(candidate.candidate_id);
    assert.equal(row.supplier_url, 'https://detail.1688.com/offer/1.html');
    assert.equal(row.cost_cny, 38);
    assert.equal(row.store_slug, 'adler-house');

    const again = await fetch(`${base}/api/spy/finds/${body.find.id}/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ store: 'adler-house' }),
    });
    const second = await again.json();
    assert.equal(second.idempotent, true);
    assert.equal(second.candidate_id, candidate.candidate_id);
  } finally {
    server.close();
    db.close();
  }
});

function product(handle, title, created, price, compare) {
  return {
    handle,
    title,
    created_at: created,
    product_type: 'Apparel',
    tags: [],
    variants: [{ price, available: true, compare_at_price: compare || null }],
    images: [{ src: `https://cdn.shopify.com/s/files/1/${handle}.jpg` }],
  };
}
