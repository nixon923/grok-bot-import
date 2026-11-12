import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listStores, openDatabase } from '../server/db.js';
import { encrypt } from '../server/crypto.js';
import { listOwnFeed } from '../server/picks/repo.js';
import { refreshSpyStore, setOwnStores } from '../server/spy/repo.js';

test('own shop feed crawls Adler House through the Admin API and Adler Bay via its storefront', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-fix8-'));
  const db = openDatabase({ dataDir: dir });
  db.prepare("UPDATE stores SET shopify_domain = 'demo-house.myshopify.com', access_token_enc = ? WHERE slug = 'adler-house'").run(encrypt('t'));
  assert.equal(listStores(db).find((s) => s.slug === 'adler-bay').feed_domain, 'adlerbay.com');
  const own = setOwnStores(db, true);
  assert.deepEqual(own.map((s) => s.domain).sort(), ['adlerbay.com', 'demo-house.myshopify.com']);
  const house = own.find((s) => s.own_slug === 'adler-house');
  const seen = [];
  const adminFetch = async (url, init) => {
    seen.push({ url, token: init.headers['X-Shopify-Access-Token'] });
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      json: async () => ({ products: [{ id: 1, handle: 'lea-sweater', title: 'Léa Fair Isle Sweater', status: 'active', created_at: '2026-11-01T00:00:00Z', variants: [{ price: '59.99', compare_at_price: '120.00' }], images: [{ src: 'https://cdn.shopify.com/a.jpg' }] }] }),
    };
  };
  const result = await refreshSpyStore(db, house.id, { adminFetch });
  assert.equal(result.products, 1);
  assert.match(seen[0].url, /demo-house\.myshopify\.com\/admin\/api\/2024-10\/products\.json/);
  assert.equal(seen[0].token, 't');
  assert.equal(result.store.health_detail, 'Shopify Admin API');
  const feed = listOwnFeed(db, '');
  assert.equal(feed.products[0].title, 'Léa Fair Isle Sweater');
  assert.equal(feed.products[0].image_url !== '', true);
  assert.equal(feed.shops.find((s) => s.slug === 'adler-house').products, 1);
});
