// Live order top-up: Command Center and Live Pulse count every paid order once, even when
// Shopify's day count lags behind the orders we already hold. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { knownOrders, missingFromSnapshot, orderKey } from '../server/metrics/liveOrders.js';
import { liveSinceSync } from '../server/metrics/commandHome.js';
import { buildPulse, recordPulseOrder } from '../server/pulse/pulse.js';
import { ensurePnlDeskSchema } from '../server/pnl/desk/schema.js';

function tmpDb() {
  return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'live-orders-')) });
}
const DAY = '2026-12-24';
const LA_START = Date.parse('2026-12-24T08:00:00Z'); // midnight in Los Angeles
const LA_END = Date.parse('2026-12-25T08:00:00Z');

function track(db, slug, id, iso, value) {
  db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_name, order_ts, value, currency, is_returning)
              VALUES (?, ?, ?, ?, ?, 'USD', 0)`).run(slug, String(id), `#${id}`, Date.parse(iso), value);
}
function snapshot(db, slug, orders, revenue, syncedAt) {
  db.prepare(`INSERT OR REPLACE INTO metrics_daily_snapshot (store_slug, date, currency, orders, net_revenue, synced_at)
              VALUES (?, ?, 'USD', ?, ?, ?)`).run(slug, DAY, orders, revenue, syncedAt);
}

test('orderKey: numeric ids and Shopify gids match', () => {
  assert.equal(orderKey('gid://shopify/Order/123'), '123');
  assert.equal(orderKey(123), '123');
});

test('knownOrders: tracking, P&L ledger and webhooks merge, each order once; test and cancelled skipped', () => {
  const db = tmpDb();
  try { ensurePnlDeskSchema(db); } catch { /* created by openDatabase */ }
  track(db, 'adler-house', 1, '2026-12-24T17:00:00Z', 40);
  recordPulseOrder(db, 'adler-house', { id: 1, processed_at: '2026-12-24T17:00:00Z', total_price: '48', currency: 'USD' });
  recordPulseOrder(db, 'adler-house', { id: 2, processed_at: '2026-12-24T18:00:00Z', total_price: '60', currency: 'USD' });
  const ins = db.prepare(`INSERT INTO pnl_orders (store_slug, order_id, name, day, created_at, net, test, cancelled_at) VALUES ('adler-house', ?, ?, ?, ?, ?, ?, ?)`);
  ins.run('gid://shopify/Order/2', '#2', DAY, '2026-12-24T18:00:00Z', 55, 0, '');
  ins.run('gid://shopify/Order/3', '#3', DAY, '2026-12-24T10:30:00-08:00', 70, 0, '');
  ins.run('gid://shopify/Order/4', '#4', DAY, '2026-12-24T19:00:00Z', 90, 1, '');
  ins.run('gid://shopify/Order/5', '#5', DAY, '2026-12-24T19:00:00Z', 90, 0, '2026-12-24T20:00:00Z');
  const list = knownOrders(db, 'adler-house', LA_START, LA_END);
  assert.deepEqual(list.map((o) => o.id), ['1', '2', '3']);
  // Best value source wins: tracking (40) over webhook total (48); ledger net (55) over webhook (60).
  assert.deepEqual(list.map((o) => o.value), [40, 55, 70]);
});

test('missingFromSnapshot: after the read, plus the newest orders Shopify had not counted yet', () => {
  const k = [{ id: 'a', ts: 1 }, { id: 'b', ts: 2 }, { id: 'c', ts: 3 }, { id: 'd', ts: 9 }];
  assert.deepEqual(missingFromSnapshot(k, 3, 5).map((o) => o.id), ['d']);
  assert.deepEqual(missingFromSnapshot(k, 2, 5).map((o) => o.id), ['c', 'd']);
  assert.deepEqual(missingFromSnapshot(k, null, 5).map((o) => o.id), ['d']);
  assert.deepEqual(missingFromSnapshot(k, 10, 5).map((o) => o.id), ['d'], 'a fuller snapshot never removes orders');
});

test('Command Center: an order Shopify had not counted at the read still counts (2 in snapshot, 3 held)', () => {
  const db = tmpDb();
  track(db, 'urban-parker', 601, '2026-12-24T22:00:00Z', 129.99);
  track(db, 'urban-parker', 602, '2026-12-25T01:30:00Z', 84.99); // before the 02:00 read, missing from Shopify's count
  track(db, 'urban-parker', 600, '2026-12-24T09:00:00Z', 50);
  const live = liveSinceSync(db, 'urban-parker', DAY, 'America/Los_Angeles', '2026-12-25T02:00:00.000Z', 2);
  assert.equal(live.orders, 1);
  assert.equal(live.revenue, 84.99);
});

test('Live Pulse: agrees with Command Center, counts lagging orders, no double count', () => {
  const db = tmpDb();
  const now = Date.parse('2026-12-25T02:30:00Z'); // 18:30 in Los Angeles
  snapshot(db, 'adler-house', 1, 49.99, '2026-12-25T02:00:00.000Z');
  snapshot(db, 'urban-parker', 1, 129.99, '2026-12-25T02:00:00.000Z');
  db.prepare("INSERT OR IGNORE INTO stores (slug, name, niche, market, language, currency, currency_symbol, created_at, updated_at) VALUES ('urban-parker', 'Urban Parker', '', 'US', 'en', 'USD', '$', '', '')").run();
  track(db, 'adler-house', 501, '2026-12-24T23:58:00Z', 49.99);
  track(db, 'urban-parker', 601, '2026-12-24T22:00:00Z', 129.99);
  track(db, 'urban-parker', 602, '2026-12-25T01:30:00Z', 84.99);
  recordPulseOrder(db, 'urban-parker', { id: 602, processed_at: '2026-12-25T01:30:00Z', total_price: '92.00', currency: 'USD', shipping_address: { city: 'Seattle', country_code: 'US' } });
  const body = buildPulse(db, { window: 'today', currency: 'USD', tz: 'America/Los_Angeles' }, { nowMs: now });
  assert.equal(body.orders, 3);
  assert.equal(body.revenue, 264.97);
  assert.equal(body.feed.length, 3);
  assert.equal(body.feed[0].city, 'Seattle', 'webhook location kept for the newest order');
});

test('Live Pulse: today is the reporting day for a UK store too, whatever clock the viewer is on', () => {
  const db = tmpDb();
  // Adler Bay (London). The reporting day (Vancouver) starts 07:00 UTC; the snapshot is on it.
  const now = Date.parse('2026-12-24T20:00:00Z');
  db.prepare(`INSERT OR REPLACE INTO metrics_daily_snapshot (store_slug, date, currency, orders, net_revenue, synced_at)
              VALUES ('adler-bay', '2026-12-24', 'GBP', 2, 200, '2026-12-24T19:00:00.000Z')`).run();
  const t = (id, iso, v) => db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, value, currency, is_returning)
    VALUES ('adler-bay', ?, ?, ?, 'GBP', 0)`).run(id, Date.parse(iso), v);
  t('1', '2026-12-24T02:00:00Z', 100); // still Dec 23 in Vancouver
  t('2', '2026-12-24T12:00:00Z', 100);
  t('3', '2026-12-24T15:00:00Z', 100);
  const body = buildPulse(db, { window: 'today', currency: 'GBP', store: 'adler-bay', tz: 'Europe/London' }, { nowMs: now });
  assert.equal(body.orders, 2);
  assert.equal(body.revenue, 200);
});
