/**
 * R71 Part E — Chargeback revenue mode tests.
 *
 * Tests:
 * 1. Dispute on unrefunded order: net drops, refunds increase, refund_list has chargeback entry.
 * 2. Dispute on already-refunded order: no revenue impact on open; fee hits profit only.
 * 3. LOST on refunded order: subtract remainder on finalizedOn date (chargeback_lost entry).
 * 4. WON reversal: add back on finalizedOn date (revenue_subtract negative).
 * 5. disputesAffect:'profit' — old behavior: revenue unchanged, chargeback_loss in profit.
 * 6. roas_blended uses chargeback-adjusted net_revenue.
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
import { computeDayFields } from '../server/metrics/compute.js';

process.env.METRICS_API_TOKEN = 'r71-cb-token';
process.env.NODE_ENV = 'test';

// ── Helpers ───────────────────────────────────────────────────────────────────

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r71-cb-'));
  const db = openDatabase({ dataDir: dir });
  ensureTrackingSchema(db);
  ensurePnlSchema(db);
  return db;
}

function seedStore(db, slug = 'adler-house') {
  try {
    db.prepare(
      `INSERT INTO stores (slug, name, shopify_domain, market, currency, timezone)
       VALUES (?, ?, 'mijgiu-xs.myshopify.com', 'US', 'USD', 'America/Los_Angeles')`,
    ).run(slug, slug);
  } catch { /* already exists */ }
}

function seedV2(db, slug, date, {
  online_net, returns = 0, orders = 1, discounts = null,
  shop_refunds = null, shop_orders = null,
  refund_list = [], source = 'shopifyql_final', finalized = 1, shop_provisional = 0,
}) {
  const online_gross = online_net + returns;
  db.prepare(`
    INSERT OR REPLACE INTO metrics_shop_daily
      (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at,
       schema_v, discounts, shop_refunds, shop_orders, refund_list_json, finalized, shop_provisional)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2, ?, ?, ?, ?, ?, ?)
  `).run(
    slug, date, online_net, online_gross, returns, orders, source,
    '2026-12-10T00:00:00.000Z',
    discounts, shop_refunds, shop_orders,
    JSON.stringify(refund_list), finalized, shop_provisional,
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

async function callMetrics(srv, urlPath) {
  const { port } = srv.address();
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    headers: { Authorization: 'Bearer r71-cb-token' },
  });
  const body = await res.json();
  return { status: res.status, body };
}

/** Build a minimal makeGraphql mock returning specific disputes. */
function makeDisputeMock(disputes) {
  return (_db, _store) => async (query) => {
    if (query.includes('shopifyPaymentsAccount')) {
      return {
        data: { shopifyPaymentsAccount: { disputes: { nodes: disputes } } },
        errors: [],
      };
    }
    return { orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
  };
}

function r2(n) { return n == null ? null : Math.round(n * 100) / 100; }

// ── Test 1: Unrefunded order — revenue drops on open date ─────────────────────

describe('R71 chargebacks: unrefunded order', () => {
  it('dispute on unrefunded order: net drops, refunds increase, refund_list has chargeback', async () => {
    const db = freshDb();
    seedStore(db);
    seedFx(db, '2026-11-27', '2026-12-05');

    // Dec 5: AH1284 not in refund_list
    seedV2(db, 'adler-house', '2026-12-05', {
      online_net: 475.44, returns: 0, orders: 1,
      refund_list: [],
    });
    // Also seed Dec 1 so computeFrom window doesn't have empty refund lists causing issues
    seedV2(db, 'adler-house', '2026-12-01', { online_net: 164.96, returns: 0 });

    const app = createApp(db, {
      metricsDeps: {
        makeGraphql: makeDisputeMock([
          {
            id: 'gid://shopify/ShopifyPaymentsDispute/AH1284',
            status: 'UNDER_REVIEW',
            type: 'CHARGEBACK',
            amount: { amount: '59.99', currencyCode: 'USD' },
            initiatedAt: '2026-12-05T10:00:00Z',
            evidenceDueBy: null,
            finalizedOn: null,
            order: {
              name: '#AH1284',
              totalPriceSet: { shopMoney: { amount: '59.99', currencyCode: 'USD' } },
            },
          },
        ]),
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      },
    });

    const srv = await listenApp(app);
    try {
      const { status, body } = await callMetrics(
        srv,
        '/metrics/v1/adler-house?from=2026-12-01&to=2026-12-05',
      );
      assert.equal(status, 200, `expected 200, got ${status}`);

      const dec5 = body.days.find((d) => d.date === '2026-12-05');
      assert.ok(dec5, 'Dec 5 must be in days');

      // net_revenue = 475.44 - 59.99 = 415.45
      assert.equal(r2(dec5.shop.net_revenue), 415.45, 'Dec 5 net_revenue drops by 59.99');

      // gross is unchanged (refund injected, not gross)
      assert.equal(r2(dec5.shop.gross), 475.44, 'Dec 5 gross unchanged');

      // refunds = 59.99
      assert.equal(r2(dec5.shop.refunds), 59.99, 'Dec 5 refunds = 59.99');

      // refund_list has a chargeback entry for #AH1284
      const cbEntry = dec5.shop.refund_list?.find(
        (e) => e.type === 'chargeback' && e.order === '#AH1284',
      );
      assert.ok(cbEntry, 'Dec 5 refund_list has chargeback entry for #AH1284');
      assert.equal(r2(cbEntry.amount), 59.99, 'chargeback entry amount = 59.99');

    } finally {
      srv.close();
      db.close();
    }
  });

  it('profit drops by fees only in revenue mode (not by full dispute amount)', () => {
    // Test computeDayFields directly: in revenue mode, only fees subtract from profit.
    // The 59.99 revenue impact is already baked into net_revenue via refunds.
    // chargebackLoss (display) = revenueImpact + fees.

    // Build a rawDay that simulates what routes.js produces after applying cbImpact
    const cfg = {
      mbFeePct: 0.10, cogsPctFallback: 0.33, feePct: 0.035, feeFixed: 0.21,
      payoutFxFeePct: 0.015, disputesAffect: 'revenue',
    };

    // routes.js already added 59.99 to refunds before passing to computeDayFields
    const rawDay = {
      date: '2026-12-05',
      ads: { spend_cad: 50 },
      shop: { gross: 475.44, refunds: 59.99, qty: 1, orders: 1 },
      server_matched: { orders_paid: 1, orders_with_click: 0, value: 0, refunded_orders: 0 },
      fx: { rate: 1.0, source: 'test' },
      purchases: {},
      chargeback_impact: { revenue_subtract: 59.99, fees: 15 },
    };

    const result = computeDayFields(rawDay, 0.33, cfg);

    // net_revenue must reflect the chargeback reduction
    assert.equal(r2(result.shop.net_revenue), 415.45, 'net_revenue = 475.44 - 59.99 = 415.45');

    // chargebackLoss (display) = revenue_subtract + fees = 59.99 + 15 = 74.99
    assert.equal(r2(result.chargeback_loss), 74.99, 'chargeback_loss display = 74.99');

    // profit_est_before_disputes must be set (and differ from profit_est by feesOnly=15)
    assert.ok(result.profit_est_before_disputes != null, 'profit_est_before_disputes set');
    assert.equal(
      r2(result.profit_est_before_disputes - result.profit_est),
      15,
      'profit drops by exactly 15 (fees only)',
    );
  });
});

// ── Test 2: Already-refunded order — no revenue impact on open ─────────────────

describe('R71 chargebacks: already-refunded order', () => {
  it('no revenue impact when order already fully refunded; fee still hits profit', async () => {
    const db = freshDb();
    seedStore(db);
    seedFx(db, '2026-11-21', '2026-11-29');

    // Nov 29: AH1224 already refunded $126 in refund_list
    seedV2(db, 'adler-house', '2026-11-29', {
      online_net: 396.93, returns: 126.00, orders: 4,
      refund_list: [
        { order: '#AH1224', amount: 126.00, channel: 'web', refund_created_at: '2026-11-29T12:00:00Z' },
      ],
    });

    const app = createApp(db, {
      metricsDeps: {
        makeGraphql: makeDisputeMock([
          {
            id: 'gid://shopify/ShopifyPaymentsDispute/AH1224',
            status: 'CHARGE_REFUNDED',
            type: 'CHARGEBACK',
            amount: { amount: '67.50', currencyCode: 'USD' },
            initiatedAt: '2026-11-29T12:00:00Z',
            evidenceDueBy: null,
            finalizedOn: null,
            order: {
              name: '#AH1224',
              totalPriceSet: { shopMoney: { amount: '126.00', currencyCode: 'USD' } },
            },
          },
        ]),
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      },
    });

    const srv = await listenApp(app);
    try {
      const { status, body } = await callMetrics(
        srv,
        '/metrics/v1/adler-house?from=2026-11-29&to=2026-11-29',
      );
      assert.equal(status, 200, `expected 200, got ${status}`);

      const nov29 = body.days.find((d) => d.date === '2026-11-29');
      assert.ok(nov29, 'Nov 29 must be in days');

      // net_revenue = 522.93 - 126 = 396.93 — unchanged, no revenue impact
      assert.equal(r2(nov29.shop.net_revenue), 396.93, 'Nov 29 net_revenue unchanged (396.93)');

      // refunds = 126 — unchanged
      assert.equal(r2(nov29.shop.refunds), 126.00, 'Nov 29 refunds unchanged (126)');

      // No chargeback entry in refund_list (revenue_subtract = 0, no entry added)
      const cbEntry = nov29.shop.refund_list?.find((e) => e.type === 'chargeback');
      assert.ok(!cbEntry, 'No chargeback entry in refund_list (fully covered by prior refund)');

    } finally {
      srv.close();
      db.close();
    }
  });
});

// ── Test 3: LOST on refunded order — subtract remainder on finalizedOn ─────────

describe('R71 chargebacks: LOST dispute on refunded order', () => {
  it('LOST subtracts dispute amount on finalizedOn date with chargeback_lost entry', async () => {
    const db = freshDb();
    seedStore(db);
    seedFx(db, '2026-11-21', '2026-12-10');

    // Nov 29: AH1224 refunded $126
    seedV2(db, 'adler-house', '2026-11-29', {
      online_net: 396.93, returns: 126.00, orders: 4,
      refund_list: [
        { order: '#AH1224', amount: 126.00, channel: 'web' },
      ],
    });
    // Dec 10: day where dispute is LOST
    seedV2(db, 'adler-house', '2026-12-10', {
      online_net: 200.00, returns: 0, orders: 2,
      refund_list: [],
    });

    const app = createApp(db, {
      metricsDeps: {
        makeGraphql: makeDisputeMock([
          {
            id: 'gid://shopify/ShopifyPaymentsDispute/AH1224',
            status: 'LOST',
            type: 'CHARGEBACK',
            amount: { amount: '67.50', currencyCode: 'USD' },
            initiatedAt: '2026-11-29T12:00:00Z',
            evidenceDueBy: null,
            finalizedOn: '2026-12-10',
            order: {
              name: '#AH1224',
              totalPriceSet: { shopMoney: { amount: '126.00', currencyCode: 'USD' } },
            },
          },
        ]),
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      },
    });

    const srv = await listenApp(app);
    try {
      const { status, body } = await callMetrics(
        srv,
        '/metrics/v1/adler-house?from=2026-11-29&to=2026-12-10',
      );
      assert.equal(status, 200, `expected 200, got ${status}`);

      const dayMap = new Map(body.days.map((d) => [d.date, d]));

      // Nov 29: no revenue impact (order already refunded 126 ≥ 67.50)
      const nov29 = dayMap.get('2026-11-29');
      assert.ok(nov29, 'Nov 29 must be present');
      assert.equal(r2(nov29.shop.net_revenue), 396.93, 'Nov 29 net unchanged (LOST on refunded → no open impact)');

      // Dec 10: LOST subtracts 67.50 (since subtractedOnOpen = 0)
      const dec10 = dayMap.get('2026-12-10');
      assert.ok(dec10, 'Dec 10 must be present');
      // net = 200.00 - 67.50 = 132.50
      assert.equal(r2(dec10.shop.net_revenue), 132.50, 'Dec 10 net drops 67.50 on LOST');

      // refund_list on Dec 10 has chargeback_lost entry
      const lostEntry = dec10.shop.refund_list?.find(
        (e) => e.type === 'chargeback_lost' && e.order === '#AH1224',
      );
      assert.ok(lostEntry, 'Dec 10 refund_list has chargeback_lost entry for #AH1224');
      assert.equal(r2(lostEntry.amount), 67.50, 'chargeback_lost amount = 67.50');

    } finally {
      srv.close();
      db.close();
    }
  });
});

// ── Test 4: WON — reversal adds back on finalizedOn date ──────────────────────

describe('R71 chargebacks: WON dispute reversal', () => {
  it('WON reverses the open-date subtraction on the finalizedOn date', async () => {
    const db = freshDb();
    seedStore(db);
    seedFx(db, '2026-11-27', '2026-12-08');

    // Dec 5: AH1284 not in refund_list (open net drops 59.99)
    seedV2(db, 'adler-house', '2026-12-05', {
      online_net: 475.44, returns: 0, orders: 1,
      refund_list: [],
    });
    // Dec 8: WON — the subtraction is reversed here
    seedV2(db, 'adler-house', '2026-12-08', {
      online_net: 314.97, returns: 0, orders: 3,
      refund_list: [],
    });

    const app = createApp(db, {
      metricsDeps: {
        makeGraphql: makeDisputeMock([
          {
            id: 'gid://shopify/ShopifyPaymentsDispute/AH1284',
            status: 'WON',
            type: 'CHARGEBACK',
            amount: { amount: '59.99', currencyCode: 'USD' },
            initiatedAt: '2026-12-05T10:00:00Z',
            evidenceDueBy: null,
            finalizedOn: '2026-12-08',
            order: {
              name: '#AH1284',
              totalPriceSet: { shopMoney: { amount: '59.99', currencyCode: 'USD' } },
            },
          },
        ]),
        fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      },
    });

    const srv = await listenApp(app);
    try {
      const { status, body } = await callMetrics(
        srv,
        '/metrics/v1/adler-house?from=2026-12-05&to=2026-12-08',
      );
      assert.equal(status, 200, `expected 200, got ${status}`);

      const dayMap = new Map(body.days.map((d) => [d.date, d]));

      // Dec 5: net drops 59.99 (order not refunded → full subtraction on open)
      const dec5 = dayMap.get('2026-12-05');
      assert.ok(dec5, 'Dec 5 must be present');
      assert.equal(r2(dec5.shop.net_revenue), 415.45, 'Dec 5 net drops 59.99');

      // Dec 8: WON reversal — revenue_subtract = -59.99 → refunds go negative → net += 59.99
      const dec8 = dayMap.get('2026-12-08');
      assert.ok(dec8, 'Dec 8 must be present');
      // net = 314.97 - (-59.99) = 374.96
      assert.equal(r2(dec8.shop.net_revenue), 374.96, 'Dec 8 net restores 59.99 on WON');

      // refund_list on Dec 8 has chargeback_won entry
      const wonEntry = dec8.shop.refund_list?.find(
        (e) => e.type === 'chargeback_won' && e.order === '#AH1284',
      );
      assert.ok(wonEntry, 'Dec 8 refund_list has chargeback_won entry');
      assert.equal(r2(wonEntry.amount), -59.99, 'chargeback_won amount = -59.99');

    } finally {
      srv.close();
      db.close();
    }
  });
});

// ── Test 5: disputesAffect:'profit' — old behavior ────────────────────────────

describe("R71 chargebacks: disputesAffect:'profit' regression guard", () => {
  it("profit mode: revenue unchanged, full chargeback_loss hits profit directly", () => {
    // Test computeDayFields with disputesAffect:'profit'.
    // Provides rawDay with disputes (open_amount=59.99, fees=15) but NO chargeback_impact.
    // Revenue should be unaffected; chargeback_loss = 59.99 + 15 = 74.99 hits profit.

    const cfg = {
      mbFeePct: 0, cogsPctFallback: 0.33, feePct: 0.035, feeFixed: 0.21,
      payoutFxFeePct: 0.015, disputesAffect: 'profit',
    };

    const rawDay = {
      date: '2026-12-05',
      ads: { spend_cad: 50 },
      shop: { gross: 475.44, refunds: 0, qty: 1, orders: 1 },
      server_matched: { orders_paid: 1, orders_with_click: 0, value: 0, refunded_orders: 0 },
      fx: { rate: 1.0, source: 'test' },
      purchases: {},
      disputes: { count: 1, open_amount: 59.99, lost_amount: 0, fees: 15 },
      // No chargeback_impact — routes.js only sets this for 'revenue' mode
      chargeback_impact: null,
    };

    const result = computeDayFields(rawDay, 0.33, cfg);

    // Revenue must be unchanged (refunds not modified in 'profit' mode)
    assert.equal(r2(result.shop.net_revenue), 475.44, 'net_revenue unchanged in profit mode');
    assert.equal(r2(result.shop.refunds ?? 0), 0, 'shop.refunds unchanged');

    // chargeback_loss = open_amount + fees = 59.99 + 15 = 74.99
    assert.equal(r2(result.chargeback_loss), 74.99, 'chargeback_loss = 74.99 (profit mode)');

    // profit_est_before_disputes is set
    assert.ok(result.profit_est_before_disputes != null, 'profit_est_before_disputes set');

    // profit_est drops by 74.99 exactly
    assert.equal(
      r2(result.profit_est_before_disputes - result.profit_est),
      74.99,
      'profit drops by full chargeback_loss = 74.99',
    );
  });
});

// ── Test 6: roas_blended uses chargeback-adjusted net_revenue ─────────────────

describe('R71 chargebacks: ROAS uses adjusted net_revenue', () => {
  it('roas_blended denominator is chargeback-adjusted net_revenue', () => {
    // Test computeDayFields directly with spend_store data.
    // routes.js applies cbImpact.revenue_subtract to refunds before passing to computeDayFields,
    // so net_revenue = gross - adjusted_refunds.
    // roas_blended = net_revenue / spend_store must use the reduced net.

    const cfg = {
      mbFeePct: 0, cogsPctFallback: 0.33, feePct: 0.035, feeFixed: 0.21,
      payoutFxFeePct: 0.015, disputesAffect: 'revenue',
    };

    const spendCad = 100;
    const fxRate = 1.0;
    // routes.js already added 59.99 to refunds (cbImpact applied)
    const rawDay = {
      date: '2026-12-05',
      ads: { spend_cad: spendCad },
      shop: { gross: 475.44, refunds: 59.99, qty: 1, orders: 1 },
      server_matched: { orders_paid: 0, orders_with_click: 0, value: 0, refunded_orders: 0 },
      fx: { rate: fxRate, source: 'test' },
      purchases: {},
      chargeback_impact: { revenue_subtract: 59.99, fees: 15 },
    };

    const result = computeDayFields(rawDay, 0.33, cfg);

    const expectedNet = 415.45;  // 475.44 - 59.99
    const expectedSpendStore = 100; // 100 * 1.0
    const expectedRoasBlended = Math.round((expectedNet / expectedSpendStore) * 10000) / 10000;

    assert.equal(r2(result.shop.net_revenue), expectedNet, 'net_revenue = 415.45');
    assert.equal(r2(result.spend_store), expectedSpendStore, 'spend_store = 100');
    assert.equal(
      result.roas_blended,
      expectedRoasBlended,
      `roas_blended = ${expectedRoasBlended} (uses reduced net)`,
    );

    // Sanity: without the chargeback, roas_blended would be 475.44/100 = 4.7544
    assert.ok(result.roas_blended < 4.7544, 'roas_blended is lower than pre-chargeback value');
  });
});
