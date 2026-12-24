import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { buildPulse, convert, cumulative, pulseOrderFromPayload, pulseRange, recordPulseOrder, removePulseOrder } from '../server/pulse/pulse.js';
import { crossed, newOrders, revenueSteps } from '../src/pulse/milestones.js';
import { TO_USD } from '../server/spy/fx.js';

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-'));
  return openDatabase({ dataDir: dir });
}

test('pulseOrderFromPayload: totals, location, test orders skipped', () => {
  const o = pulseOrderFromPayload({
    id: 123, name: '#1001', processed_at: '2026-12-24T10:00:00Z', total_price: '89.99', currency: 'usd',
    shipping_address: { city: 'Austin', country_code: 'us', latitude: 30.27, longitude: -97.74 },
    line_items: [{ title: 'Wool Coat', quantity: 2 }, { title: 'Scarf', quantity: 1 }],
  });
  assert.equal(o.order_id, '123');
  assert.equal(o.total, 89.99);
  assert.equal(o.currency, 'USD');
  assert.equal(o.country_code, 'US');
  assert.equal(o.lat, 30.27);
  assert.equal(o.items, 3);
  assert.equal(o.item, 'Wool Coat');
  assert.equal(pulseOrderFromPayload({ id: 1, test: true }), null);
  assert.equal(pulseOrderFromPayload(null), null);
  // No coordinates → country centroid.
  const uk = pulseOrderFromPayload({ id: 2, total_price: '40', currency: 'GBP', shipping_address: { country_code: 'GB' } });
  assert.ok(uk.lat > 49 && uk.lat < 60);
});

test('convert goes through USD rates', () => {
  assert.equal(convert(10, 'USD', 'USD'), 10);
  assert.ok(Math.abs(convert(100, 'EUR', 'USD') - 100 * TO_USD.EUR) < 1e-9);
  assert.ok(Math.abs(convert(convert(50, 'USD', 'EUR'), 'EUR', 'USD') - 50) < 1e-9);
});

test('pulseRange: today starts at local midnight; rolling windows', () => {
  const now = Date.parse('2026-12-24T15:30:00Z');
  const r = pulseRange('today', now, 'UTC');
  assert.equal(new Date(r.from).toISOString(), '2026-12-24T00:00:00.000Z');
  assert.equal(new Date(r.prevFrom).toISOString(), '2026-12-23T00:00:00.000Z');
  assert.equal(r.axisEnd - r.from, 24 * 3600_000);
  const h = pulseRange('48h', now, 'UTC');
  assert.equal(h.to - h.from, 48 * 3600_000);
  assert.equal(h.prevTo, h.from);
});

test('cumulative stops at now', () => {
  const pts = cumulative([{ order_ts: 10, total: 5 }, { order_ts: 60, total: 7 }], 0, 100, 10, 50, (o) => o.total);
  assert.deepEqual(pts.at(-1), [0.6, 5]);
  assert.equal(pts[0][1], 0);
});

test('milestones: crossings fire once', () => {
  assert.ok(revenueSteps().includes(1000) && revenueSteps().includes(2500));
  const hits = crossed({ revBefore: 900, revAfter: 1100, ordersBefore: 9, ordersAfter: 10 });
  assert.deepEqual(hits.map((h) => h.key), ['rev:1000', 'orders:10']);
  assert.deepEqual(crossed({ revBefore: 900, revAfter: 1100, ordersBefore: 9, ordersAfter: 10, fired: ['rev:1000', 'orders:10'] }), []);
  assert.deepEqual(newOrders(['a', 'b'], [{ id: 'd' }, { id: 'c' }, { id: 'a' }]).map((o) => o.id), ['c', 'd']);
});

test('buildPulse: webhook orders roll into revenue, feed, globe and currency toggle', () => {
  const db = tmpDb();
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  recordPulseOrder(db, 'adler-house', { id: 1, name: '#1', processed_at: iso(now - 60_000), total_price: '100.00', currency: 'USD', shipping_address: { country_code: 'US', city: 'Austin', latitude: 30.2, longitude: -97.7 } });
  recordPulseOrder(db, 'adler-house', { id: 2, name: '#2', processed_at: iso(now - 30_000), total_price: '50.00', currency: 'USD', shipping_address: { country_code: 'FR' } });
  recordPulseOrder(db, 'adler-house', { id: 3, name: '#3', processed_at: iso(now - 10_000), total_price: '1', currency: 'USD', test: true });

  const usd = buildPulse(db, { window: '24h', currency: 'USD' }, { nowMs: now });
  assert.equal(usd.orders, 2);
  assert.equal(usd.revenue, 150);
  assert.equal(usd.feed[0].name, '#2');
  assert.equal(usd.points.length, 2);
  assert.equal(usd.roas, null);
  assert.ok(Array.isArray(usd.pace.now) && usd.pace.now.length > 0);

  const eur = buildPulse(db, { window: '24h', currency: 'EUR' }, { nowMs: now });
  assert.equal(eur.currency, 'EUR');
  assert.ok(Math.abs(eur.revenue - 150 / TO_USD.EUR) < 0.02);

  removePulseOrder(db, 'adler-house', 2);
  assert.equal(buildPulse(db, { window: '24h' }, { nowMs: now }).orders, 1);
  // Unknown values fall back safely.
  const odd = buildPulse(db, { window: 'nope', currency: 'XXX', tz: 'Not/AZone' }, { nowMs: now });
  assert.equal(odd.window, 'today');
  assert.equal(odd.currency, 'USD');
  assert.equal(odd.tz, 'UTC');
});
