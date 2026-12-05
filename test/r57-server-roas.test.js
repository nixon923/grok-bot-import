// R57 Step 2 tests: server ROAS, B1/B2 fixes, refund log, capture_pct.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { loadServerMatched, loadServerGoogle } from '../server/metrics/sources.js';
import { computeRollup } from '../server/metrics/compute.js';

// Isolate from host env
process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r57-srv-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function seedConversion(db, slug, {
  orderId, value, clickId = 'CjABC123def456', clickType = 'gclid',
  status = 'accepted', orderCreatedAt = '2026-12-03T10:00:00-08:00',
  conversionTime = '2026-12-03 10:00:00-08:00', paidLikely = 1,
  clickSource = 'journey',
} = {}) {
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, event_type, value, currency, click_id, click_id_type,
     click_source, status, order_id, order_name, order_created_at, conversion_time, paid_likely,
     created_at, updated_at)
     VALUES (?, 'conversion', ?, 'USD', ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
  ).run(slug, value, clickId, clickType, clickSource, status, orderId, '#' + orderId, orderCreatedAt, conversionTime, paidLikely);
}

function seedRestatement(db, slug, { orderId, value, conversionTime = '2026-12-04 10:00:00-08:00' } = {}) {
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, event_type, refund_id, value, currency, click_id, click_id_type,
     click_source, status, order_id, order_name, order_created_at, conversion_time, created_at, updated_at)
     VALUES (?, 'restatement', ?, ?, 'USD', 'CjABC123def456', 'gclid', 'journey', 'queued', ?, '', '', ?, datetime('now'), datetime('now'))`,
  ).run(slug, 'refund_' + orderId, value, orderId, conversionTime);
}

function seedRefundLog(db, slug, { orderId, refundId, amount, refundedAt = '2026-12-04T10:00:00-08:00', kind = 'refund' } = {}) {
  db.prepare(
    `INSERT OR IGNORE INTO tracking_refund_log (store_slug, order_id, refund_id, refunded_at, amount, kind)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(slug, orderId, refundId, refundedAt, amount, kind);
}

// ── B1: restatement rows no longer double-count ──

test('B1: restatement rows do not double-count orders in loadServerMatched', () => {
  const { db } = tempDb();
  seedConversion(db, 'adler-house', { orderId: '100', value: 50 });
  seedRestatement(db, 'adler-house', { orderId: '100', value: 30 });

  const byDay = loadServerMatched(db, 'adler-house', '2026-12-03', '2026-12-03', 'America/Vancouver');
  const day = byDay.get('2026-12-03');
  assert.ok(day, 'day should exist');
  // B1 fix: only conversion rows counted, so orders_paid = 1 (not 2)
  assert.equal(day.orders_paid, 1, 'orders_paid should be 1 (conversion only, not restatement)');
  // Value = original conversion value only (restatement is a separate event_type)
  assert.equal(day.value, 50, 'value should be conversion value only');
});

// ── B2: evening Vancouver order included ──

test('B2: order at 17:30 Vancouver on `to` date is included', () => {
  const { db } = tempDb();
  // 17:30 Vancouver on Dec 3 = Dec 4 01:30 UTC
  seedConversion(db, 'adler-house', {
    orderId: '200', value: 75,
    orderCreatedAt: '2026-12-04T01:30:00Z', // = Dec 3 at 17:30 Vancouver
    conversionTime: '2026-12-03 17:30:00-08:00',
  });

  const byDay = loadServerMatched(db, 'adler-house', '2026-12-03', '2026-12-03', 'America/Vancouver');
  const day = byDay.get('2026-12-03');
  assert.ok(day, 'evening order should be included for Dec 3 in Vancouver tz');
  assert.equal(day.orders_paid, 1);
  assert.equal(day.value, 75);
});

// ── gbraid/wbraid orders count in server Google ──

test('gbraid/wbraid orders count in loadServerGoogle, no-click do not', () => {
  const { db } = tempDb();
  seedConversion(db, 'adler-house', { orderId: '300', value: 100, clickId: 'GbraidABC123456789012', clickType: 'gbraid' });
  seedConversion(db, 'adler-house', { orderId: '301', value: 50, clickId: 'WbraidDEF456789012345', clickType: 'wbraid' });
  seedConversion(db, 'adler-house', { orderId: '302', value: 30, clickId: '', clickType: '', paidLikely: 0 });

  const byDay = loadServerGoogle(db, 'adler-house', '2026-12-03', '2026-12-03', 'America/Vancouver');
  const day = byDay.get('2026-12-03');
  assert.ok(day);
  assert.equal(day.orders, 2, 'only click-id orders count');
  assert.equal(day.value, 150, 'value = 100 + 50');
  assert.equal(day.with_click, 2);
});

// ── Refund on a later day reduces that later day's value ──

test('refund on later day reduces that day server value', () => {
  const { db } = tempDb();
  seedConversion(db, 'adler-house', { orderId: '400', value: 100 });
  // Refund on Dec 4
  seedRefundLog(db, 'adler-house', {
    orderId: '400', refundId: 'ref_400', amount: 25,
    refundedAt: '2026-12-04T10:00:00-08:00',
  });

  const byDay = loadServerGoogle(db, 'adler-house', '2026-12-03', '2026-12-04', 'America/Vancouver');
  const dec3 = byDay.get('2026-12-03');
  const dec4 = byDay.get('2026-12-04');
  assert.equal(dec3.value, 100, 'Dec 3 value unaffected by refund');
  assert.equal(dec3.refunds, 0);
  assert.equal(dec3.net_value, 100);
  assert.ok(dec4, 'Dec 4 should exist for the refund');
  assert.equal(dec4.refunds, 25);
  assert.equal(dec4.net_value, -25, 'net_value = 0 value - 25 refund = -25');
});

// ── Cancelled order nets out ──

test('cancelled order nets out via refund log', () => {
  const { db } = tempDb();
  seedConversion(db, 'adler-house', { orderId: '500', value: 80 });
  seedRefundLog(db, 'adler-house', {
    orderId: '500', refundId: 'cancel_500', amount: 80,
    refundedAt: '2026-12-04T12:00:00-08:00', kind: 'cancel',
  });

  const byDay = loadServerGoogle(db, 'adler-house', '2026-12-03', '2026-12-04', 'America/Vancouver');
  const dec3 = byDay.get('2026-12-03');
  const dec4 = byDay.get('2026-12-04');
  assert.equal(dec3.value, 80);
  assert.equal(dec4.refunds, 80);
  assert.equal(dec4.net_value, -80, 'cancel fully offsets value');
});

// ── capture_pct ──

test('capture_pct = paid_likely_with_click / paid_likely', () => {
  const { db } = tempDb();
  seedConversion(db, 'adler-house', { orderId: '600', value: 50, paidLikely: 1 });
  seedConversion(db, 'adler-house', { orderId: '601', value: 50, paidLikely: 1 });
  seedConversion(db, 'adler-house', { orderId: '602', value: 50, clickId: '', paidLikely: 1 });
  seedConversion(db, 'adler-house', { orderId: '603', value: 50, clickId: '', paidLikely: 1 });

  const byDay = loadServerGoogle(db, 'adler-house', '2026-12-03', '2026-12-03', 'America/Vancouver');
  const day = byDay.get('2026-12-03');
  assert.equal(day.paid_likely, 4);
  assert.equal(day.paid_likely_with_click, 2);
  assert.equal(day.capture_pct, 50);
});

// ── Rollup from sums ──

test('server ROAS rollup from sums', () => {
  const { db } = tempDb();
  // Two days of data
  seedConversion(db, 'adler-house', { orderId: '700', value: 100,
    orderCreatedAt: '2026-12-02T10:00:00-08:00', conversionTime: '2026-12-02 10:00:00-08:00' });
  seedConversion(db, 'adler-house', { orderId: '701', value: 200,
    orderCreatedAt: '2026-12-03T10:00:00-08:00', conversionTime: '2026-12-03 10:00:00-08:00' });

  const byDay = loadServerGoogle(db, 'adler-house', '2026-12-02', '2026-12-03', 'America/Vancouver');

  // Build fake days for rollup
  const days = [
    { date: '2026-12-02', server: byDay.get('2026-12-02'), spend_store: 50 },
    { date: '2026-12-03', server: byDay.get('2026-12-03'), spend_store: 50 },
  ];

  const rollup = computeRollup(days, ['2026-12-02', '2026-12-03']);
  assert.equal(rollup.sums.server_net_value, 300);
  assert.equal(rollup.sums.server_orders, 2);
  // server_roas = 300 / 100 = 3
  assert.equal(rollup.ratios.server_roas, 3);
});

// ── null spend → null ROAS ──

test('null spend → null server ROAS in rollup', () => {
  const { db } = tempDb();
  seedConversion(db, 'adler-house', { orderId: '800', value: 100 });
  const byDay = loadServerGoogle(db, 'adler-house', '2026-12-03', '2026-12-03', 'America/Vancouver');

  const days = [
    { date: '2026-12-03', server: byDay.get('2026-12-03'), spend_store: null },
  ];

  const rollup = computeRollup(days, ['2026-12-03']);
  assert.equal(rollup.ratios.server_roas, null, 'null spend → null ROAS');
});
