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

test('My Feeds: newest uses shop publish date; best-selling and top 10% use 30-day units sold with Google count', async () => {
  const { ensurePnlDeskSchema } = await import('../server/pnl/desk/schema.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-feedtop-'));
  const db = openDatabase({ dataDir: dir });
  ensurePnlDeskSchema(db);
  db.prepare("UPDATE stores SET shopify_domain = 'demo-house.myshopify.com', access_token_enc = ? WHERE slug = 'adler-house'").run(encrypt('t'));
  const house = setOwnStores(db, true).find((s) => s.own_slug === 'adler-house');
  const raw = Array.from({ length: 20 }, (_, i) => ({
    id: 100 + i,
    handle: `item-${i}`,
    title: `Item ${i}`,
    product_type: i < 10 ? 'Sweaters' : 'Coats',
    status: 'active',
    created_at: `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
    published_at: `2026-11-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
    variants: [{ price: '59.99' }],
    images: [{ src: `https://cdn.shopify.com/${i}.jpg` }],
  }));
  const adminFetch = async () => ({ ok: true, status: 200, headers: new Map(), json: async () => ({ products: raw }) });
  await refreshSpyStore(db, house.id, { adminFetch });

  const today = new Date().toISOString().slice(0, 10);
  const old = new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
  const order = db.prepare("INSERT INTO pnl_orders (store_slug, order_id, name, name_key, day) VALUES ('adler-house', ?, ?, ?, ?)");
  const line = db.prepare("INSERT INTO pnl_order_lines (store_slug, order_id, idx, product_id, product_title, qty, gross) VALUES ('adler-house', ?, 0, ?, ?, ?, ?)");
  db.prepare("INSERT INTO pnl_products (store_slug, product_id, handle) VALUES ('adler-house', 'gid://shopify/Product/103', 'item-3')").run();
  order.run('o1', '#1001', '1001', today); line.run('o1', 'gid://shopify/Product/103', 'Item 3', 5, 300);
  order.run('o2', '#1002', '1002', today); line.run('o2', 'gid://shopify/Product/999', 'Item 7', 2, 120); // matched by title
  order.run('o3', '#1003', '1003', old); line.run('o3', 'gid://shopify/Product/112', 'Item 12', 50, 3000); // too old
  db.prepare("INSERT INTO tracking_order_attribution (store_slug, order_id, order_name, last_paid_channel) VALUES ('adler-house', 'o1', '#1001', 'google')").run();

  const feed = listOwnFeed(db, '');
  const byHandle = (h) => feed.products.find((p) => p.title === `Item ${h}`);
  assert.equal(byHandle(19).published_at.slice(0, 10), '2026-11-20');
  assert.equal(byHandle(3).sold_30d, 5);
  assert.equal(byHandle(3).google_30d, 5);
  assert.equal(byHandle(3).best_rank, 1);
  assert.equal(byHandle(7).sold_30d, 2);
  assert.equal(byHandle(12).sold_30d, 0);
  assert.equal(byHandle(12).best_rank, null);
  // 20 products → top 10% is 2 products.
  assert.deepEqual(feed.products.filter((p) => p.top10).map((p) => p.title).sort(), ['Item 3', 'Item 7']);
  const shop = feed.shops.find((s) => s.slug === 'adler-house');
  assert.equal(shop.sales_ready, true);
  assert.equal(shop.top10_sold, 7);
  assert.equal(shop.top10_google, 5);
});
