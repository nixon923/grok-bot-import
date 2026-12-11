/**
 * R73 — Disputes load again + chargeback refund check tests.
 *
 * Tests:
 * 1. Real wiring: buildMetricsDeps({ fetchImpl }) → loadDisputesForStore returns 2 disputes,
 *    amounts_available:true, no warnings. This is the test that would have caught Bug 1.
 * 2. Plain-data client defensive path: makeGraphql returning plain data still returns disputes.
 * 3. Access-denied → amounts_available:false, missing_scope warning, NOT cached as confirmed-empty.
 * 4. #AH1284 style: unrefunded order, dispute $59.99 opened Nov 21:
 *    Nov 21 net = 379.99 − 59.99 = 320.00; refund_list has chargeback line.
 * 5. #AH1224 style: order refunded $126 (outside range), dispute $67.50 initiated in range:
 *    net is NOT reduced; fee hits profit only.
 * 6. Same as 5 but LOST: subtract 67.50 on the lost date.
 */
import { test, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { openDatabase } from '../server/db.js';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { ensurePnlSchema } from '../server/pnl/schema.js';
import { createApp } from '../server/app.js';
import { loadDisputesForStore } from '../server/metrics/sources.js';
import { buildMetricsDeps } from '../server/metrics/routes.js';
import { encrypt } from '../server/crypto.js';

process.env.METRICS_API_TOKEN = 'r73-test-token';
process.env.NODE_ENV = 'test';

// ── Helpers ───────────────────────────────────────────────────────────────────

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r73-disputes-'));
  const db = openDatabase({ dataDir: dir });
  ensureTrackingSchema(db);
  ensurePnlSchema(db);
  return db;
}

/** Set a valid shopify_domain + access_token on the store seeded by openDatabase (SEED_STORES). */
function seedStoreToken(db, slug = 'adler-house') {
  // openDatabase seeds stores with no domain/token; UPDATE to add credentials for auth tests
  db.prepare(
    `UPDATE stores SET shopify_domain = 'test-r73.myshopify.com', access_token_enc = ? WHERE slug = ?`,
  ).run(encrypt('shpat_test_r73'), slug);
}

/** Minimal store seed for tests that don't need real auth (stores table seeded by openDatabase). */
function seedStore(db, _slug = 'adler-house') {
  // openDatabase already creates adler-house/adler-bay via SEED_STORES — nothing to do.
}

function seedV2(db, slug, date, {
  online_net, returns = 0, orders = 1,
  refund_list = [], source = 'shopifyql_final', finalized = 1,
}) {
  const online_gross = online_net + returns;
  db.prepare(`
    INSERT OR REPLACE INTO metrics_shop_daily
      (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at,
       schema_v, finalized, refund_list_json)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2, ?, ?)
  `).run(
    slug, date, online_net, online_gross, returns, orders, source,
    '2026-12-10T00:00:00.000Z', finalized, JSON.stringify(refund_list),
  );
}

function seedFx(db, from, to, rate = 0.73) {
  const now = new Date().toISOString();
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end) {
    const d = cursor.toISOString().slice(0, 10);
    try {
      db.prepare(
        `INSERT OR IGNORE INTO fx_daily (base, quote, date, rate, source, fetched_at) VALUES ('CAD','USD',?,?,?,?)`,
      ).run(d, rate, 'test', now);
    } catch {}
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
}

async function listenApp(app) {
  return new Promise((resolve) => {
    const srv = http.createServer(app);
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function call(srv, urlPath) {
  const { port } = srv.address();
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    headers: { Authorization: 'Bearer r73-test-token' },
  });
  const body = await res.json();
  return { status: res.status, body };
}

function r2(n) { return n == null ? null : Math.round(n * 100) / 100; }

/** Fake response for fetchImpl */
function okJson(data) {
  return { ok: true, status: 200, json: async () => data };
}

/** Build a makeGraphqlWithErrors factory for injecting into metricsDeps/buildMetricsDeps. */
function makeGraphqlWithErrorsMock(disputes, orderRefunds = {}) {
  return (_db, _store) => async (query, variables) => {
    if (query.includes('shopifyPaymentsAccount')) {
      return { data: { shopifyPaymentsAccount: { disputes: { nodes: disputes } } }, errors: [] };
    }
    if (query.includes('totalRefundedSet')) {
      const id = variables?.id || '';
      const amount = orderRefunds[id] ?? 0;
      return {
        data: { order: { totalRefundedSet: { shopMoney: { amount: String(amount), currencyCode: 'USD' } } } },
        errors: [],
      };
    }
    return { data: {}, errors: [] };
  };
}

// ── Test 1: Real wiring (would have caught Bug 1) ─────────────────────────────

test('R73 real wiring: buildMetricsDeps({ fetchImpl }) returns 2 disputes, amounts_available:true', async () => {
  const db = freshDb();
  seedStoreToken(db); // set domain + access_token so shopifyAdminFetch can proceed via fetchImpl

  const disputeNodes = [
    {
      id: 'gid://shopify/ShopifyPaymentsDispute/9001',
      status: 'UNDER_REVIEW',
      type: 'CHARGEBACK',
      amount: { amount: '59.99', currencyCode: 'USD' },
      initiatedAt: '2026-11-21T10:00:00Z',
      evidenceDueBy: null,
      finalizedOn: null,
      order: {
        id: 'gid://shopify/Order/5001',
        name: '#AH1284',
        totalPriceSet: { shopMoney: { amount: '59.99', currencyCode: 'USD' } },
      },
    },
    {
      id: 'gid://shopify/ShopifyPaymentsDispute/9002',
      status: 'CHARGE_REFUNDED',
      type: 'CHARGEBACK',
      amount: { amount: '67.50', currencyCode: 'USD' },
      initiatedAt: '2026-12-09T10:00:00Z',
      evidenceDueBy: null,
      finalizedOn: null,
      order: {
        id: 'gid://shopify/Order/5002',
        name: '#AH1224',
        totalPriceSet: { shopMoney: { amount: '126.00', currencyCode: 'USD' } },
      },
    },
  ];

  // fetchImpl intercepts shopifyAdminFetch HTTP calls
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init?.body || '{}');
    const q = body.query || '';
    if (q.includes('shopifyPaymentsAccount')) {
      return okJson({ data: { shopifyPaymentsAccount: { disputes: { nodes: disputeNodes } } } });
    }
    if (q.includes('totalRefundedSet')) {
      return okJson({ data: { order: { totalRefundedSet: { shopMoney: { amount: '0', currencyCode: 'USD' } } } } });
    }
    return { ok: false, status: 503, json: async () => ({}) };
  };

  const deps = buildMetricsDeps({ fetchImpl: mockFetch });
  const result = await loadDisputesForStore(db, 'adler-house', deps);

  assert.equal(result.amounts_available, true, 'amounts_available must be true');
  assert.equal(result.list.length, 2, 'must return 2 disputes');
  assert.ok(!result.warning, 'no warnings expected');
  assert.ok(!result.error, 'no error expected');

  db.close();
});

// ── Test 2: Plain-data client defensive path ──────────────────────────────────

test('R73 defensive path: makeGraphql returning plain data still returns disputes', async () => {
  const db = freshDb();
  seedStore(db);

  // This factory returns plain data (no data/errors wrapper), simulating the old makeGraphql behavior
  const plainDataMakeGraphql = (_db, _store) => async (query) => {
    if (query.includes('shopifyPaymentsAccount')) {
      // Plain data — no { data: ..., errors: ... } wrapper
      return {
        shopifyPaymentsAccount: {
          disputes: {
            nodes: [
              {
                id: 'gid://shopify/ShopifyPaymentsDispute/8001',
                status: 'UNDER_REVIEW',
                type: 'CHARGEBACK',
                amount: { amount: '44.99', currencyCode: 'USD' },
                initiatedAt: '2026-12-07T10:00:00Z',
                evidenceDueBy: null,
                finalizedOn: null,
                order: {
                  id: null,
                  name: '#AH9001',
                  totalPriceSet: { shopMoney: { amount: '44.99', currencyCode: 'USD' } },
                },
              },
            ],
          },
        },
      };
    }
    return { orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
  };

  // Inject plain-data client via makeGraphql (not makeGraphqlWithErrors)
  const result = await loadDisputesForStore(db, 'adler-house', {
    makeGraphql: plainDataMakeGraphql,
    fetchImpl: null,
  });

  assert.equal(result.amounts_available, true, 'amounts_available must be true with defensive path');
  assert.equal(result.list.length, 1, 'must return 1 dispute via defensive path');
  assert.equal(result.list[0].order_name, '#AH9001', 'dispute order name correct');

  db.close();
});

// ── Test 3: Access-denied not cached as confirmed-empty ───────────────────────

test('R73 access-denied: amounts_available:false, missing_scope warning, not cached as confirmed-empty', async () => {
  const db = freshDb();
  seedStore(db);

  const accessDeniedMakeGraphqlWithErrors = (_db, _store) => async () => ({
    data: null,
    errors: [{ extensions: { code: 'ACCESS_DENIED' }, message: 'access denied' }],
  });

  // Fallback order-level query returns no chargebacks
  const emptyMakeGraphql = (_db, _store) => async () => ({
    orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
  });

  const result = await loadDisputesForStore(db, 'adler-house', {
    makeGraphqlWithErrors: accessDeniedMakeGraphqlWithErrors,
    makeGraphql: emptyMakeGraphql,
    fetchImpl: null,
  });

  assert.equal(result.amounts_available, false, 'amounts_available must be false');
  assert.ok(result.missing_scope === true || (result.warning || '').includes('missing_scope'),
    'missing_scope must be indicated');

  // Check that the cache marker (if written) has amounts_available=0, not 1
  const cached = db.prepare(
    `SELECT dispute_id, amounts_available FROM store_disputes WHERE store_slug = 'adler-house'`,
  ).all();
  for (const row of cached) {
    assert.equal(row.amounts_available, 0,
      `cache row ${row.dispute_id} must have amounts_available=0, not 1 (must not be cached as confirmed-empty)`);
  }

  db.close();
});

// ── Test 4: #AH1284 style — unrefunded order, net drops on open date ──────────

test('R73 #AH1284: dispute $59.99 on unrefunded order: Nov 21 net = 320.00, refund_list has chargeback', async () => {
  const db = freshDb();
  seedStore(db);
  seedFx(db, '2026-11-13', '2026-11-21');

  seedV2(db, 'adler-house', '2026-11-21', {
    online_net: 379.99, returns: 0, orders: 1, refund_list: [],
  });

  const app = createApp(db, {
    metricsDeps: {
      makeGraphqlWithErrors: makeGraphqlWithErrorsMock(
        [
          {
            id: 'gid://shopify/ShopifyPaymentsDispute/AH1284',
            status: 'UNDER_REVIEW',
            type: 'CHARGEBACK',
            amount: { amount: '59.99', currencyCode: 'USD' },
            initiatedAt: '2026-11-21T10:00:00Z',
            evidenceDueBy: null,
            finalizedOn: null,
            order: {
              id: 'gid://shopify/Order/5001',
              name: '#AH1284',
              totalPriceSet: { shopMoney: { amount: '59.99', currencyCode: 'USD' } },
            },
          },
        ],
        { 'gid://shopify/Order/5001': 0 }, // not refunded
      ),
      makeGraphql: (_db, _store) => async () => ({
        orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      }),
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    },
  });

  const srv = await listenApp(app);
  try {
    const { status, body } = await call(srv, '/metrics/v1/adler-house?from=2026-11-21&to=2026-11-21');
    assert.equal(status, 200, `expected 200, got ${status}: ${JSON.stringify(body).slice(0, 300)}`);

    const nov21 = body.days?.find((d) => d.date === '2026-11-21');
    assert.ok(nov21, 'Nov 21 must be in days');

    // net_revenue = 379.99 − 59.99 = 320.00
    assert.equal(r2(nov21.shop.net_revenue), 320.00, 'Nov 21 net_revenue = 320.00');
    // gross unchanged
    assert.equal(r2(nov21.shop.gross), 379.99, 'Nov 21 gross = 379.99 (unchanged)');

    // refund_list has a chargeback entry
    const cb = nov21.shop.refund_list?.find((e) => e.type === 'chargeback' && e.order === '#AH1284');
    assert.ok(cb, 'Nov 21 refund_list must have chargeback entry for #AH1284');
    assert.equal(r2(cb.amount), 59.99, 'chargeback entry amount = 59.99');

  } finally {
    srv.close();
    db.close();
  }
});

// ── Test 5: #AH1224 style — order refunded outside range, net NOT reduced ─────

test('R73 #AH1224: dispute $67.50, order refunded $126 (outside query range): net NOT reduced, fee-only', async () => {
  const db = freshDb();
  seedStore(db);
  seedFx(db, '2026-12-01', '2026-12-09');

  // Dec 9: order #AH1224 dispute opened, but order was refunded $126 on Nov 29 (outside range)
  seedV2(db, 'adler-house', '2026-12-09', {
    online_net: 506.90, returns: 0, orders: 9,
    // No refund_list entry for #AH1224 — the Nov 29 refund is outside the query range
    refund_list: [],
  });

  const app = createApp(db, {
    metricsDeps: {
      makeGraphqlWithErrors: makeGraphqlWithErrorsMock(
        [
          {
            id: 'gid://shopify/ShopifyPaymentsDispute/AH1224',
            status: 'CHARGE_REFUNDED',
            type: 'CHARGEBACK',
            amount: { amount: '67.50', currencyCode: 'USD' },
            initiatedAt: '2026-12-09T10:00:00Z',
            evidenceDueBy: null,
            finalizedOn: null,
            order: {
              id: 'gid://shopify/Order/5002',
              name: '#AH1224',
              totalPriceSet: { shopMoney: { amount: '126.00', currencyCode: 'USD' } },
            },
          },
        ],
        { 'gid://shopify/Order/5002': 126.00 }, // refunded $126 (from Nov 29, outside range)
      ),
      makeGraphql: (_db, _store) => async () => ({
        orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      }),
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    },
  });

  const srv = await listenApp(app);
  try {
    const { status, body } = await call(srv, '/metrics/v1/adler-house?from=2026-12-09&to=2026-12-09');
    assert.equal(status, 200, `expected 200, got ${status}: ${JSON.stringify(body).slice(0, 300)}`);

    const dec9 = body.days?.find((d) => d.date === '2026-12-09');
    assert.ok(dec9, 'Dec 9 must be in days');

    // net_revenue must NOT be reduced (order already refunded more than the dispute)
    assert.equal(r2(dec9.shop.net_revenue), 506.90, 'Dec 9 net_revenue must NOT be reduced (506.90)');

    // No chargeback entry in refund_list
    const cb = dec9.shop.refund_list?.find((e) => e.type === 'chargeback' && e.order === '#AH1224');
    assert.ok(!cb, 'Dec 9 refund_list must NOT have revenue-reducing chargeback entry');

  } finally {
    srv.close();
    db.close();
  }
});

// ── Test 6: Same as 5 but LOST — subtract on lost date ───────────────────────

test('R73 #AH1224 LOST: subtract $67.50 on the lost date', async () => {
  const db = freshDb();
  seedStore(db);
  seedFx(db, '2026-12-01', '2026-12-09');

  seedV2(db, 'adler-house', '2026-12-09', {
    online_net: 506.90, returns: 0, orders: 9, refund_list: [],
  });

  const app = createApp(db, {
    metricsDeps: {
      makeGraphqlWithErrors: makeGraphqlWithErrorsMock(
        [
          {
            id: 'gid://shopify/ShopifyPaymentsDispute/AH1224',
            status: 'LOST',
            type: 'CHARGEBACK',
            amount: { amount: '67.50', currencyCode: 'USD' },
            initiatedAt: '2026-12-09T10:00:00Z',
            evidenceDueBy: null,
            finalizedOn: '2026-12-09', // lost on same day for simplicity
            order: {
              id: 'gid://shopify/Order/5002',
              name: '#AH1224',
              totalPriceSet: { shopMoney: { amount: '126.00', currencyCode: 'USD' } },
            },
          },
        ],
        { 'gid://shopify/Order/5002': 126.00 }, // refunded $126 outside range
      ),
      makeGraphql: (_db, _store) => async () => ({
        orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
      }),
      fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    },
  });

  const srv = await listenApp(app);
  try {
    const { status, body } = await call(srv, '/metrics/v1/adler-house?from=2026-12-09&to=2026-12-09');
    assert.equal(status, 200, `expected 200, got ${status}: ${JSON.stringify(body).slice(0, 300)}`);

    const dec9 = body.days?.find((d) => d.date === '2026-12-09');
    assert.ok(dec9, 'Dec 9 must be in days');

    // LOST: subtract 67.50 on lost date (Dec 9)
    // net = 506.90 − 67.50 = 439.40
    assert.equal(r2(dec9.shop.net_revenue), 439.40, 'Dec 9 net_revenue = 439.40 (67.50 subtracted on lost date)');

    // refund_list has chargeback_lost entry
    const cbLost = dec9.shop.refund_list?.find(
      (e) => e.type === 'chargeback_lost' && e.order === '#AH1224',
    );
    assert.ok(cbLost, 'Dec 9 refund_list must have chargeback_lost entry for #AH1224');
    assert.equal(r2(cbLost.amount), 67.50, 'chargeback_lost amount = 67.50');

  } finally {
    srv.close();
    db.close();
  }
});
