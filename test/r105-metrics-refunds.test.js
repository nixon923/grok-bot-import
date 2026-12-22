/**
 * R105 — every Online Store refund counts (amount-only, Ethoca / auto-prevention).
 * No network: graphql is injected.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDatabase } from '../server/db.js';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { ensurePnlSchema } from '../server/pnl/schema.js';
import { computeShopDay, isDayFinal, runRefundsBackfill } from '../server/metrics/shopDay.js';
import { fetchRefundsForDay, refundAmount } from '../server/metrics/refunds.js';
import { tick } from '../server/pnl/schedule.js';

const LA = 'America/Los_Angeles';

function freshDb() {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'r105-')) });
  ensureTrackingSchema(db);
  ensurePnlSchema(db);
  return db;
}

const money = (a) => ({ shopMoney: { amount: String(a) } });

function order(name, refunds, { sourceName = 'web', app = null } = {}) {
  return { name, sourceName, app, tags: ['ETHOCA'], refunds };
}

function amountOnlyRefund(createdAt, amount, { total = amount, status = 'SUCCESS' } = {}) {
  return {
    id: `gid://shopify/Refund/${createdAt}`,
    createdAt,
    note: 'Chargeback: Auto Prevention',
    totalRefundedSet: money(total),
    transactions: { nodes: [{ kind: 'REFUND', status, amountSet: money(amount) }] },
    refundLineItems: { nodes: [] },
  };
}

/** graphql fake: refund orders query, ShopifyQL, admin day revenue. */
function fakeGraphql(orders, { failRefunds = false } = {}) {
  return async (query) => {
    if (query.includes('RefundOrders')) {
      if (failRefunds) throw new Error('boom');
      return { orders: { pageInfo: { hasNextPage: false }, nodes: orders } };
    }
    if (query.includes('shopifyqlQuery')) {
      return {
        shopifyqlQuery: {
          parseErrors: [],
          tableData: {
            columns: [{ name: 'gross_sales' }, { name: 'discounts' }, { name: 'returns' }, { name: 'net_sales' }, { name: 'orders' }],
            rows: [],
          },
        },
      };
    }
    return { orders: { pageInfo: { hasNextPage: false }, nodes: [] } };
  };
}

// computeShopDay's ShopifyQL / live revenue need their own shape; stub via module-free approach:
// run only the refund helper for the day-bucket checks, and computeShopDay for fallback behaviour.

describe('R105 refund helper', () => {
  it('counts an amount-only Ethoca refund on its createdAt day (shop tz)', async () => {
    const g = fakeGraphql([order('#AH1323', [amountOnlyRefund('2026-12-17T02:21:48Z', 89.99)])]);
    const dec16 = await fetchRefundsForDay(g, '2026-12-16', LA);
    assert.equal(dec16.online_total, 89.99);
    assert.equal(dec16.online[0].order, '#AH1323');
    const dec17 = await fetchRefundsForDay(g, '2026-12-17', LA);
    assert.equal(dec17.online_total, 0);
  });

  it('2026-12-20T16:49:17Z lands on Dec 20 in Los Angeles', async () => {
    const g = fakeGraphql([order('#AH1326', [amountOnlyRefund('2026-12-20T16:49:17Z', 206.99)])]);
    const r = await fetchRefundsForDay(g, '2026-12-20', LA);
    assert.equal(r.online_total, 206.99);
  });

  it('totalRefundedSet 0 + SUCCESS REFUND transaction counts the transaction', () => {
    assert.equal(refundAmount(amountOnlyRefund('2026-12-20T16:49:17Z', 206.99, { total: 0 })), 206.99);
  });

  it('only PENDING transactions are not counted yet', async () => {
    const r = amountOnlyRefund('2026-12-20T16:49:17Z', 206.99, { total: 0, status: 'PENDING' });
    assert.equal(refundAmount(r), 0);
    const res = await fetchRefundsForDay(fakeGraphql([order('#AH1326', [r])]), '2026-12-20', LA);
    assert.equal(res.online.length, 0);
  });

  it('Shop-channel refunds are excluded from online, kept separately', async () => {
    const g = fakeGraphql([
      order('#AH1', [amountOnlyRefund('2026-12-20T20:00:00Z', 10)], { sourceName: 'shop_app' }),
      order('#AH2', [amountOnlyRefund('2026-12-20T20:00:00Z', 5)], { sourceName: 'web', app: { name: 'Shop' } }),
    ]);
    const r = await fetchRefundsForDay(g, '2026-12-20', LA);
    assert.equal(r.online.length, 0);
    assert.equal(r.shop_total, 15);
  });
});

describe('R105 computeShopDay', () => {
  it('final mode counts an amount-only refund ShopifyQL returns misses; gross = net + refunds', async () => {
    const orders = [order('#AH1326', [amountOnlyRefund('2026-12-20T16:49:17Z', 206.99)])];
    const base = fakeGraphql(orders);
    const g = async (query, vars) => {
      if (query.includes('shopifyqlQuery')) {
        return {
          shopifyqlQuery: {
            parseErrors: [],
            tableData: {
              columns: ['sales_channel', 'gross_sales', 'discounts', 'returns', 'net_sales', 'orders'].map((name) => ({ name })),
              rows: [
                { sales_channel: 'Online Store', gross_sales: '1000', discounts: '-100', returns: '0', net_sales: '900', orders: '10' },
                { sales_channel: 'Shop', gross_sales: '50', discounts: '0', returns: '5', net_sales: '45', orders: '1' },
              ],
            },
          },
        };
      }
      return base(query, vars);
    };
    const res = await computeShopDay(g, '2026-12-20', LA, { mode: 'final' });
    assert.equal(res.source, 'shopifyql_final');
    assert.equal(res.online.refunds, 206.99);
    assert.equal(res.refund_list.length, 1);
    assert.ok(Math.abs(res.online.gross_sales - (res.online.net + res.online.refunds)) < 1e-9);
    assert.equal(res.online.gross_sales, 900);
    assert.equal(res.shop_app.refunds, 5);
  });

  it('live mode fills refund_list and sets refunds (admin_live)', async () => {
    const g = fakeGraphql([order('#AH1326', [amountOnlyRefund('2026-12-20T16:49:17Z', 206.99)])]);
    const res = await computeShopDay(g, '2026-12-20', LA, { mode: 'live' });
    assert.equal(res.source, 'admin_live');
    assert.equal(res.online.refunds, 206.99);
    assert.equal(res.refund_list.length, 1);
    assert.equal(res.refund_list[0].amount, 206.99);
  });

  it('refund helper failure keeps the old list instead of writing 0', async () => {
    const g = fakeGraphql([], { failRefunds: true });
    const old = [{ order: '#AH1', amount: 12, refund_created_at: '2026-12-20T20:00:00Z', channel: 'web', note: null }];
    const res = await computeShopDay(g, '2026-12-20', LA, { mode: 'live', previousRefundList: old });
    assert.deepEqual(res.refund_list, old);
    assert.equal(res.refund_source, 'fallback');
  });
});

describe('R105 isDayFinal', () => {
  const now = Date.parse('2026-12-21T09:15:00Z');
  for (const tz of ['America/Los_Angeles', 'America/Vancouver', 'Europe/London', 'UTC']) {
    it(`2026-12-20 is final in ${tz} at 2026-12-21T09:15Z`, () => {
      assert.equal(isDayFinal('2026-12-20', tz, now), true);
    });
  }
  it('2026-12-21 is not final yet in LA / Vancouver / London', () => {
    for (const tz of ['America/Los_Angeles', 'America/Vancouver', 'Europe/London', 'UTC']) {
      assert.equal(isDayFinal('2026-12-21', tz, now), false);
    }
  });
  it('end of Dec 20 in LA is 2026-12-21T08:00Z, not 24h later', () => {
    assert.equal(isDayFinal('2026-12-20', LA, Date.parse('2026-12-21T09:01:00Z')), true);
    assert.equal(isDayFinal('2026-12-20', LA, Date.parse('2026-12-21T08:30:00Z')), false);
  });
});

describe('R105 scheduler and boot backfill', () => {
  it('refreshes metrics days even when the P&L run is stable', async () => {
    const db = freshDb();
    const old = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
    const dayStr = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
    for (let n = 0; n <= 4; n++) {
      db.prepare(`INSERT INTO pnl_runs (store, date, mode, status, row_json, finished_at) VALUES (?, ?, 'live', 'ok', '{}', ?)`)
        .run('adler-house', dayStr(n), old);
    }
    const calls = [];
    let ran = 0;
    await tick(db, {
      skipEnabledCheck: true,
      stores: [{ slug: 'adler-house', timezone: 'UTC' }],
      runDay: async () => { ran++; },
      refreshShopDays: async (_db, o) => { calls.push(o); return { processed: 1, skipped: 0, errors: 0 }; },
    });
    assert.equal(ran, 0, 'P&L run skipped when stable');
    assert.ok(calls.some((c) => c.force === false), 'per-day refresh ran');
    assert.ok(calls.some((c) => c.force === true), '7-day forced recheck ran');
    // once per day
    const before = calls.length;
    await tick(db, {
      skipEnabledCheck: true,
      stores: [{ slug: 'adler-house', timezone: 'UTC' }],
      runDay: async () => {},
      refreshShopDays: async (_db, o) => { calls.push(o); return { errors: 0 }; },
    });
    assert.equal(calls.slice(before).filter((c) => c.force === true).length, 0);
  });

  it('boot backfill runs once with force for all stores and writes the marker', async () => {
    const db = freshDb();
    const calls = [];
    const deps = {
      stores: [{ slug: 'adler-house' }, { slug: 'adler-bay' }, { slug: 'urban-parker' }],
      refreshShopDays: async (_db, o) => { calls.push(o); return { processed: 1, skipped: 0, errors: 0 }; },
    };
    const r1 = await runRefundsBackfill(db, deps);
    assert.equal(r1.ok, true);
    assert.equal(calls.length, 3);
    assert.ok(calls.every((c) => c.force === true && c.from === '2026-11-01'));
    assert.ok(db.prepare(`SELECT 1 FROM metrics_backfill_state WHERE key = 'shop_refunds_r105'`).get());
    const r2 = await runRefundsBackfill(db, deps);
    assert.equal(r2.skipped, true);
    assert.equal(calls.length, 3);
  });

  it('no marker when a store has errors', async () => {
    const db = freshDb();
    await runRefundsBackfill(db, {
      stores: [{ slug: 'adler-house' }],
      refreshShopDays: async () => ({ errors: 1 }),
    });
    assert.equal(db.prepare(`SELECT 1 FROM metrics_backfill_state WHERE key = 'shop_refunds_r105'`).get(), undefined);
  });
});
