// R57 Step 1 tests: shop numbers null vs 0, cache, Bay handling.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { loadShopData } from '../server/metrics/sources.js';

// Isolate from host env
process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r57-shop-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function seedAdsAccount(db, slug, { lastSynced = '2026-12-03' } = {}) {
  db.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, ads_time_zone, last_synced_through, enabled, created_at, updated_at)
    VALUES (?, 'google', '123', 'CAD', 'America/Vancouver', ?, 1, datetime('now'), datetime('now'))`)
    .run(slug, lastSynced);
}

function seedPnlRun(db, slug, date, rowJson) {
  db.prepare(`INSERT OR REPLACE INTO pnl_runs (store, date, mode, status, row_json, started_at, finished_at) VALUES (?, ?, 'live', 'ok', ?, datetime('now'), datetime('now'))`)
    .run(slug, date, JSON.stringify(rowJson));
}

// ── Test: Bay with no pnl row + fake graphql returning zero → day is 0 not null ──

test('Bay with no pnl_runs + fake graphql returning zero → day is 0 not null', async () => {
  const { db } = tempDb();
  seedAdsAccount(db, 'adler-bay');

  // Fake makeGraphql that returns zero revenue
  const makeGraphql = (_db, _store, _opts) => {
    return async (query, variables) => {
      // Return zero-revenue ShopifyQL + empty orders
      if (query.includes('shopifyqlQuery')) {
        return {
          shopifyqlQuery: {
            parseErrors: [],
            tableData: {
              columns: [
                { name: 'sales_channel', dataType: 'string' },
                { name: 'gross_sales', dataType: 'number' },
                { name: 'returns', dataType: 'number' },
                { name: 'net_sales', dataType: 'number' },
                { name: 'orders', dataType: 'number' },
              ],
              rowData: [['Online Store', 0, 0, 0, 0]],
            },
          },
        };
      }
      // orders query
      return { orders: { nodes: [], pageInfo: { hasNextPage: false } } };
    };
  };

  const { shopByDay } = await loadShopData(db, 'adler-bay', '2026-12-03', '2026-12-03', {
    deps: { makeGraphql, fetchImpl: fetch },
    storeCfg: { timezone: 'Europe/London' },
  });

  const day = shopByDay.get('2026-12-03');
  assert.ok(day, 'day should exist');
  assert.equal(day.gross, 0, 'gross should be 0 not null');
  assert.equal(day.refunds, 0, 'refunds should be 0 not null');
  assert.equal(day.orders, 0, 'orders should be 0 not null');
});

// ── Test: Shopify failure + ads sync not covering → null + error source_status ──

test('Shopify failure + ads sync not covering → null + source_status.error', async () => {
  const { db } = tempDb();
  // ads sync only covers up to 2026-12-01 — does not cover 12-03
  seedAdsAccount(db, 'adler-bay', { lastSynced: '2026-12-01' });

  const makeGraphql = () => {
    throw new Error('Shopify unreachable');
  };

  const { shopByDay, source_status } = await loadShopData(db, 'adler-bay', '2026-12-03', '2026-12-03', {
    deps: { makeGraphql, fetchImpl: fetch },
    storeCfg: { timezone: 'Europe/London' },
  });

  const day = shopByDay.get('2026-12-03');
  assert.equal(day, undefined, 'day should be undefined (null) when both fail');
  assert.ok(source_status, 'source_status should be set');
  assert.ok(source_status.error, 'source_status should have error');
});

// ── Test: cache hit makes no second Shopify read ──

test('cache hit makes no second Shopify read', async () => {
  const { db } = tempDb();
  seedAdsAccount(db, 'adler-bay');

  // Pre-populate the cache with a recent fetched_at (old day, so no refresh needed)
  db.prepare(
    `INSERT INTO metrics_shop_daily (store_slug, date, online_net, returns, orders, source, fetched_at)
     VALUES (?, ?, ?, ?, ?, 'shopify_live', ?)`,
  ).run('adler-bay', '2026-11-20', 50, 5, 3, new Date().toISOString());

  let shopifyCalled = false;
  const makeGraphql = () => {
    shopifyCalled = true;
    throw new Error('should not be called');
  };

  const { shopByDay } = await loadShopData(db, 'adler-bay', '2026-11-20', '2026-11-20', {
    deps: { makeGraphql, fetchImpl: fetch },
    storeCfg: { timezone: 'Europe/London' },
  });

  assert.equal(shopifyCalled, false, 'Shopify should not be called when cache is fresh');
  const day = shopByDay.get('2026-11-20');
  assert.equal(day.gross, 50);
  assert.equal(day.orders, 3);
});

// ── Test: House pnl path unchanged ──

test('House pnl_runs path is unchanged', async () => {
  const { db } = tempDb();
  seedPnlRun(db, 'adler-house', '2026-12-02', {
    columnCRev: 1000, metaRevShopify: 50, returns: 30, onlineOrders: 10,
  });

  const { shopByDay, warnings } = await loadShopData(db, 'adler-house', '2026-12-02', '2026-12-02');

  const day = shopByDay.get('2026-12-02');
  assert.equal(day.gross, 1050, 'gross = columnCRev + metaRevShopify');
  assert.equal(day.refunds, 30);
  assert.equal(day.orders, 10);
  assert.equal(day._source, 'pnl_runs');
});

// ── Test: ads sync covers zero-sales day → 0 not null ──

test('ads sync covers zero-sales day with no rows → 0 not null', async () => {
  const { db } = tempDb();
  seedAdsAccount(db, 'adler-bay', { lastSynced: '2026-12-05' });

  // No pnl_runs, no cache, no graphql available, but ads sync covers the date
  const { shopByDay, warnings } = await loadShopData(db, 'adler-bay', '2026-12-03', '2026-12-03', {
    deps: {},
    storeCfg: { timezone: 'Europe/London' },
  });

  const day = shopByDay.get('2026-12-03');
  assert.ok(day, 'day should exist for zero-sales day covered by ads sync');
  assert.equal(day.gross, 0);
  assert.equal(day.refunds, 0);
  assert.equal(day.orders, 0);
  assert.ok(warnings.includes('shop_data_from_ads_sync'));
});
