// Command Center: Shop app orders carry a Shop CAC; today's live orders count from the
// last Shopify read; a stale unsettled Shopify day is re-read on refresh. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { shopAdsByDay, shopReadAt } from '../server/metrics/commandHome.js';
import { loadShopData } from '../server/metrics/sources.js';
import { defaultSettings } from '../server/pnl/desk/settings.js';

const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-shop-orders-')) });

function addOrder(db, id, { day, net, channel = 'shop', cancelled = '', testOrder = 0, slug = 'adler-house' }) {
  db.prepare(`INSERT INTO pnl_orders (store_slug, order_id, name, day, channel, net, cancelled_at, test)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(slug, id, `#${id}`, day, channel, net, cancelled, testOrder);
}

test('Adler House Shop CAC: $30 from $40 up, $16.50 under', () => {
  const s = defaultSettings('adler-house');
  assert.equal(s.shop_cac, 30);
  assert.equal(s.shop_cac_small, 16.5);
  assert.equal(s.shop_cac_small_under, 40);
});

test('shopAdsByDay costs Shop app orders only, skips cancelled and test orders', () => {
  const db = tempDb();
  addOrder(db, '1', { day: '2026-12-23', net: 54.99 });
  addOrder(db, '2', { day: '2026-12-23', net: 39.99 });
  addOrder(db, '3', { day: '2026-12-23', net: 94.99, channel: 'online' });
  addOrder(db, '4', { day: '2026-12-23', net: 80, cancelled: '2026-12-23T10:00:00Z' });
  addOrder(db, '5', { day: '2026-12-23', net: 80, testOrder: 1 });
  addOrder(db, '6', { day: '2026-12-22', net: 60 });
  const m = shopAdsByDay(db, 'adler-house', '2026-12-22', '2026-12-23');
  assert.equal(m.get('2026-12-23'), 46.5);
  assert.equal(m.get('2026-12-22'), 30);
  // A store with no Shop CAC set costs nothing.
  addOrder(db, '7', { day: '2026-12-23', net: 60, slug: 'adler-bay' });
  assert.equal(shopAdsByDay(db, 'adler-bay', '2026-12-23', '2026-12-23').size, 0);
});

test('shopReadAt: live orders count from the older of the Shopify read and the snapshot', () => {
  const db = tempDb();
  assert.equal(shopReadAt(db, 'adler-house', '2026-12-23', '2026-12-24T04:14:00Z'), '2026-12-24T04:14:00Z');
  db.prepare(`INSERT INTO metrics_shop_daily (store_slug, date, online_net, returns, orders, source, fetched_at, schema_v)
    VALUES ('adler-house', '2026-12-23', 100, 0, 2, 'admin_live', '2026-12-24T02:00:00Z', 2)`).run();
  assert.equal(shopReadAt(db, 'adler-house', '2026-12-23', '2026-12-24T04:14:00Z'), '2026-12-24T02:00:00Z');
  assert.equal(shopReadAt(db, 'adler-house', '2026-12-23', null), null);
});

test('loadShopData re-reads a stale unsettled day when a Shopify client is given', async () => {
  const db = tempDb();
  const day = new Date().toISOString().slice(0, 10);
  const old = new Date(Date.now() - 10 * 60000).toISOString();
  db.prepare(`INSERT INTO metrics_shop_daily (store_slug, date, online_net, returns, orders, source, fetched_at, schema_v, finalized, shop_gross, shop_orders)
    VALUES ('nostore', ?, 100, 0, 2, 'admin_live', ?, 2, 0, 50, 1)`).run(day, old);
  // Without a client the cached row is used as before.
  const a = await loadShopData(db, 'nostore', day, day, {});
  assert.equal(a.shopByDay.get(day).online.net, 100);
  // With a client and a 1-minute max age it tries a live read (store not connected → unavailable, not the stale row).
  const b = await loadShopData(db, 'nostore', day, day, { deps: { makeGraphql: () => async () => ({}) }, maxAgeMs: 60_000 });
  assert.equal(b.shopByDay.has(day), false);
  assert.ok(b.warnings.includes('shop_live_read_failed'));
  // A finalized day is never re-read.
  db.prepare('UPDATE metrics_shop_daily SET finalized = 1 WHERE store_slug = ? AND date = ?').run('nostore', day);
  const c = await loadShopData(db, 'nostore', day, day, { deps: { makeGraphql: () => async () => ({}) }, maxAgeMs: 60_000 });
  assert.equal(c.shopByDay.get(day).online.net, 100);
});
