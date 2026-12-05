// R57 Step 4 tests: daily reconciliation.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { runRecon } from '../server/tracking/recon.js';
import { startTrackingReconScheduler } from '../server/tracking/schedule.js';

// Isolate from host env
process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r57-recon-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function seedConversion(db, slug, { orderId, value = 50, clickId = 'CjABC123def456', clickType = 'gclid',
  status = 'accepted', paidLikely = 1, conversionTime = '2026-12-03 10:00:00-08:00',
  orderCreatedAt = '2026-12-03T10:00:00-08:00' } = {}) {
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, event_type, value, currency, click_id, click_id_type,
     click_source, status, order_id, order_name, order_created_at, conversion_time, paid_likely,
     created_at, updated_at)
     VALUES (?, 'conversion', ?, 'USD', ?, ?, 'journey', ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
  ).run(slug, value, clickId, clickType, status, orderId, '#' + orderId, orderCreatedAt, conversionTime, paidLikely);
}

// Fake graphql that returns a list of orders
function fakeGraphql(orders) {
  return async (query, variables) => {
    return {
      orders: {
        nodes: orders,
        pageInfo: { hasNextPage: false, endCursor: null },
      },
    };
  };
}

function makeOrder(id, { name, processedAt = '2026-12-03T18:00:00Z', test: isTest = false,
  cancelledAt = null, financialStatus = 'PAID', sourceName = 'web', appName = 'Online Store',
  subtotal = '100.00', tax = '0', taxesIncluded = false } = {}) {
  return {
    id: `gid://shopify/Order/${id}`,
    name: name || `#${id}`,
    processedAt,
    createdAt: processedAt,
    test: isTest,
    cancelledAt,
    displayFinancialStatus: financialStatus,
    currencyCode: 'USD',
    taxesIncluded,
    sourceName,
    app: { name: appName },
    currentSubtotalPriceSet: { shopMoney: { amount: subtotal, currencyCode: 'USD' } },
    currentTotalTaxSet: { shopMoney: { amount: tax } },
  };
}

// ── order missing from tracker → warn + name listed ──

test('order missing from tracker → warn + name listed', async () => {
  const { db } = tempDb();

  // Shopify has orders 100 and 200, but tracker only has 100
  seedConversion(db, 'adler-house', { orderId: '100', value: 50 });

  const orders = [
    makeOrder('100'),
    makeOrder('200', { name: '#1042' }),
  ];

  const result = await runRecon(db, 'adler-house', '2026-12-03', {
    graphql: fakeGraphql(orders),
  });

  assert.equal(result.status, 'warn', 'should be warn when orders missing');
  assert.equal(result.shopify_orders, 2);
  assert.equal(result.tracker_orders, 1);
  assert.equal(result.missing_from_tracker, 1);
  const names = JSON.parse(result.missing_order_names_json);
  assert.ok(names.includes('#1042'), 'missing order name listed');
});

// ── capture 3/4 = 75% → warn ──

test('capture 3/4 = 75% → warn', async () => {
  const { db } = tempDb();

  // 4 orders in tracker: 3 with click, 1 without
  seedConversion(db, 'adler-house', { orderId: '100', value: 50, paidLikely: 1 });
  seedConversion(db, 'adler-house', { orderId: '200', value: 50, paidLikely: 1 });
  seedConversion(db, 'adler-house', { orderId: '300', value: 50, paidLikely: 1 });
  seedConversion(db, 'adler-house', { orderId: '400', value: 50, clickId: '', paidLikely: 1 });

  const orders = [
    makeOrder('100'), makeOrder('200'), makeOrder('300'), makeOrder('400'),
  ];

  const result = await runRecon(db, 'adler-house', '2026-12-03', {
    graphql: fakeGraphql(orders),
  });

  assert.equal(result.status, 'warn', 'capture < 90% → warn');
  assert.equal(result.capture_pct, 75);
  assert.equal(result.paid_likely, 4);
  assert.equal(result.paid_likely_with_click, 3);
});

// ── all good → ok ──

test('all orders present and capture >= 90% → ok', async () => {
  const { db } = tempDb();

  seedConversion(db, 'adler-house', { orderId: '100', value: 50, paidLikely: 1 });
  seedConversion(db, 'adler-house', { orderId: '200', value: 50, paidLikely: 1 });

  const orders = [makeOrder('100'), makeOrder('200')];

  const result = await runRecon(db, 'adler-house', '2026-12-03', {
    graphql: fakeGraphql(orders),
  });

  assert.equal(result.status, 'ok');
  assert.equal(result.shopify_orders, 2);
  assert.equal(result.tracker_orders, 2);
  assert.equal(result.missing_from_tracker, 0);
  assert.equal(result.capture_pct, 100);
});

// ── Shopify throws → error row ──

test('Shopify throws → error row', async () => {
  const { db } = tempDb();

  const failingGraphql = async () => { throw new Error('Shopify API scope denied'); };

  const result = await runRecon(db, 'adler-house', '2026-12-03', {
    graphql: failingGraphql,
  });

  assert.equal(result.status, 'error');
  assert.ok(result.error.includes('scope denied'));

  // Should be persisted in DB
  const row = db.prepare('SELECT * FROM tracking_recon_daily WHERE store_slug = ? AND date = ?')
    .get('adler-house', '2026-12-03');
  assert.ok(row);
  assert.equal(row.status, 'error');
});

// ── scheduler is a no-op when env off and in test ──

test('scheduler is a no-op when env off and in test', () => {
  // NODE_ENV=test → no-op
  const result = startTrackingReconScheduler({});
  assert.ok(result.stop, 'returns object with stop');
  result.stop(); // should not throw
});

// ── manual route works with flag off ──

test('manual recon route works (runRecon callable regardless of env flag)', async () => {
  const { db } = tempDb();

  // No TRACKING_RECON_ENABLED set — runRecon should still work
  seedConversion(db, 'adler-house', { orderId: '100', value: 50 });

  const orders = [makeOrder('100')];
  const result = await runRecon(db, 'adler-house', '2026-12-03', {
    graphql: fakeGraphql(orders),
  });

  assert.equal(result.status, 'ok');
  assert.equal(result.shopify_orders, 1);
});

// ── refund sweep fills tracking_refund_log ──

test('refund sweep fills tracking_refund_log and Step 2 ROAS uses it', async () => {
  const { db } = tempDb();

  seedConversion(db, 'adler-house', { orderId: '100', value: 100 });

  // Order 100 has a refund
  const ordersForRecon = [makeOrder('100')];

  // Graphql returns different data depending on the query
  const graphql = async (query, variables) => {
    if (query.includes('RefundSweep')) {
      return {
        orders: {
          nodes: [{
            id: 'gid://shopify/Order/100',
            name: '#100',
            taxesIncluded: false,
            refunds: [{
              id: 'gid://shopify/Refund/555',
              createdAt: '2026-12-04T12:00:00Z',
              refundLineItems: {
                nodes: [{ subtotalSet: { shopMoney: { amount: '25.00' } }, totalTaxSet: { shopMoney: { amount: '0' } } }],
              },
            }],
          }],
          pageInfo: { hasNextPage: false },
        },
      };
    }
    // Regular order query
    return {
      orders: {
        nodes: ordersForRecon,
        pageInfo: { hasNextPage: false },
      },
    };
  };

  const result = await runRecon(db, 'adler-house', '2026-12-03', { graphql });

  assert.equal(result.status, 'ok');

  // Check that tracking_refund_log was populated
  const refundRow = db.prepare('SELECT * FROM tracking_refund_log WHERE order_id = ? AND refund_id = ?')
    .get('100', '555');
  assert.ok(refundRow, 'refund log row created by sweep');
  assert.equal(refundRow.amount, 25);
  assert.equal(refundRow.kind, 'refund');

  // Now loadServerGoogle should use this refund
  const { loadServerGoogle } = await import('../server/metrics/sources.js');
  const byDay = loadServerGoogle(db, 'adler-house', '2026-12-03', '2026-12-04', 'America/Vancouver');
  const dec4 = byDay.get('2026-12-04');
  assert.ok(dec4, 'Dec 4 exists for refund');
  assert.equal(dec4.refunds, 25, 'refund amount from sweep');
});
