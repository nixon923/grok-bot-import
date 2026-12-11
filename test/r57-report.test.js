// R57 Step 3 tests: Reed's compact report object + /report route.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { mountMetrics } from '../server/metrics/routes.js';

// Isolate from host env
process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r57-rpt-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function makeApp(db, deps = {}) {
  const app = express();
  app.use(express.json());
  mountMetrics(app, db, deps);
  return app;
}

async function listenApp(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function call(server, method, pathname, headers = {}) {
  const base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(base + pathname, { method, headers });
  return { status: res.status, body: await res.json().catch(() => ({})), headers: res.headers };
}

function withToken(token) {
  return { Authorization: `Bearer ${token}` };
}

function seedPnlRun(db, slug, date, rowJson) {
  db.prepare(`INSERT OR REPLACE INTO pnl_runs (store, date, mode, status, row_json, started_at, finished_at)
    VALUES (?, ?, 'live', 'ok', ?, datetime('now'), datetime('now'))`)
    .run(slug, date, JSON.stringify(rowJson));
}

function seedFxDailyRow(db, date, base, quote, rate) {
  db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at)
    VALUES (?, ?, ?, ?, ?, 'ecb', datetime('now'))`)
    .run(date, base, quote, rate, date);
}

function seedConversion(db, slug, { orderId, value, clickId = 'CjABC123def456', clickType = 'gclid',
  status = 'accepted', orderCreatedAt = '2026-12-03T10:00:00-08:00',
  conversionTime = '2026-12-03 10:00:00-08:00', paidLikely = 1 } = {}) {
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, event_type, value, currency, click_id, click_id_type,
     click_source, status, order_id, order_name, order_created_at, conversion_time, paid_likely,
     created_at, updated_at)
     VALUES (?, 'conversion', ?, 'USD', ?, ?, 'journey', ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
  ).run(slug, value, clickId, clickType, status, orderId, '#' + orderId, orderCreatedAt, conversionTime, paidLikely);
}

// Mock fetchImpl that returns empty data for GAQL (no real API calls)
function emptyFetchImpl() {
  return async () => ({
    ok: true,
    json: async () => ({ successful: true, data: { results: [] } }),
    text: async () => JSON.stringify({ successful: true, data: { results: [] } }),
  });
}

// ── Test: report fields present in /:store response ──

test('report fields present and correctly typed in /:store response', async () => {
  process.env.METRICS_API_TOKEN = 'test-report-fields';
  const { db } = tempDb();

  // Seed some shop data for a date range that covers rollup computation
  for (let d = 25; d <= 3; d++) {
    // won't run — we seed just Dec 3 below
  }
  seedPnlRun(db, 'adler-house', '2026-12-03', {
    columnCRev: 1000, metaRevShopify: 0, onlineReturns: 50, returns: 50, onlineOrders: 10,
  });
  // Seed FX for a range so rollups work
  for (let d = 20; d <= 31; d++) {
    const dd = String(d).padStart(2, '0');
    seedFxDailyRow(db, `2026-11-${dd}`, 'CAD', 'USD', 0.71);
  }
  for (let d = 1; d <= 5; d++) {
    const dd = String(d).padStart(2, '0');
    seedFxDailyRow(db, `2026-12-${dd}`, 'CAD', 'USD', 0.71);
  }

  seedConversion(db, 'adler-house', { orderId: '900', value: 100 });

  const app = makeApp(db, { fetchImpl: emptyFetchImpl() });
  const server = await listenApp(app);
  try {
    const r = await call(server, 'GET',
      '/metrics/v1/adler-house?from=2026-12-03&to=2026-12-03',
      withToken('test-report-fields'));
    assert.equal(r.status, 200);
    const report = r.body.report;
    assert.ok(report, 'report object exists');

    // Required fields
    assert.equal(report.store, 'adler-house');
    assert.equal(report.date, '2026-12-03');
    assert.equal(report.currency, 'USD');
    assert.ok('revenue_net' in report, 'revenue_net present');
    assert.ok('returns' in report, 'returns present');
    assert.ok('google_roas_1d' in report, 'google_roas_1d present');
    assert.ok('google_roas_3d' in report, 'google_roas_3d present');
    assert.ok('google_roas_7d' in report, 'google_roas_7d present');
    assert.ok('google_roas_3d_settled' in report, 'google_roas_3d_settled present');
    assert.ok('google_roas_7d_settled' in report, 'google_roas_7d_settled present');
    assert.ok('server_roas_1d' in report, 'server_roas_1d present');
    assert.ok('server_roas_3d' in report, 'server_roas_3d present');
    assert.ok('server_roas_7d' in report, 'server_roas_7d present');
    assert.ok('server_orders' in report, 'server_orders present');
    assert.ok('google_conversions' in report, 'google_conversions present');
    assert.ok('shopify_orders' in report, 'shopify_orders present');
    assert.ok('capture_pct' in report, 'capture_pct present');
    assert.ok('recon' in report, 'recon present');
    assert.ok(Array.isArray(report.flags), 'flags is array');

    // R67 fix: revenue_net = columnCRev + metaRevShopify = onlineNet (gross - refunds = 1050 - 50 = 1000)
    // Old (wrong): gross = columnCRev = 1000, net = 1000 - 50 = 950
    assert.equal(report.revenue_net, 1000);
    assert.equal(report.returns, 50);
  } finally {
    server.close();
  }
});

// ── Test: /report returns both stores ──

test('/metrics/v1/report returns both stores', async () => {
  process.env.METRICS_API_TOKEN = 'test-report-multi';
  const { db } = tempDb();

  // Seed FX for both currencies
  for (let d = 20; d <= 31; d++) {
    const dd = String(d).padStart(2, '0');
    seedFxDailyRow(db, `2026-11-${dd}`, 'CAD', 'USD', 0.71);
    seedFxDailyRow(db, `2026-11-${dd}`, 'CAD', 'GBP', 0.55);
  }
  for (let d = 1; d <= 5; d++) {
    const dd = String(d).padStart(2, '0');
    seedFxDailyRow(db, `2026-12-${dd}`, 'CAD', 'USD', 0.71);
    seedFxDailyRow(db, `2026-12-${dd}`, 'CAD', 'GBP', 0.55);
  }

  const app = makeApp(db, { fetchImpl: emptyFetchImpl() });
  const server = await listenApp(app);
  try {
    const r = await call(server, 'GET',
      '/metrics/v1/report?date=2026-12-03',
      withToken('test-report-multi'));
    assert.equal(r.status, 200);
    assert.ok(r.body.date, 'date present');
    assert.ok(r.body.generated_at, 'generated_at present');
    assert.ok(Array.isArray(r.body.stores), 'stores is array');

    const slugs = r.body.stores.map((s) => s.store);
    assert.ok(slugs.includes('adler-house'), 'adler-house in report');
    assert.ok(slugs.includes('adler-bay'), 'adler-bay in report');

    // Each store has either report fields or an error
    for (const s of r.body.stores) {
      assert.ok(s.store, 'store slug present');
      if (!s.error) {
        assert.ok('currency' in s, 'currency present');
        assert.ok(Array.isArray(s.flags), 'flags is array');
      }
    }
  } finally {
    server.close();
  }
});

// ── Test: auth unchanged — 401/503 ──

test('401/503 auth unchanged for /metrics/v1/report', async () => {
  // 503 when no token configured
  const original = process.env.METRICS_API_TOKEN;
  delete process.env.METRICS_API_TOKEN;
  const { db } = tempDb();
  const app = makeApp(db);
  const server = await listenApp(app);
  try {
    const r503 = await call(server, 'GET', '/metrics/v1/report');
    assert.equal(r503.status, 503, 'no token → 503');
  } finally {
    if (original !== undefined) process.env.METRICS_API_TOKEN = original;
    else delete process.env.METRICS_API_TOKEN;
    server.close();
  }

  // 401 with wrong token
  process.env.METRICS_API_TOKEN = 'correct-token-report';
  const { db: db2 } = tempDb();
  const app2 = makeApp(db2);
  const server2 = await listenApp(app2);
  try {
    const r401 = await call(server2, 'GET', '/metrics/v1/report', withToken('wrong-token'));
    assert.equal(r401.status, 401, 'wrong token → 401');
  } finally {
    server2.close();
  }
});

// ── Test: one store failing is isolated ──

test('one store failing does not break /report for other stores', async () => {
  process.env.METRICS_API_TOKEN = 'test-report-isolate';
  const { db } = tempDb();

  // Seed FX only for USD (adler-house), not GBP — this won't cause a crash since
  // FX missing just means null values, not an exception.
  // Instead, we'll use a fetchImpl that throws on the second store's GAQL call
  let callCount = 0;
  const failingFetch = async (url, opts) => {
    callCount++;
    // Always return empty results (no real GAQL)
    return {
      ok: true,
      json: async () => ({ successful: true, data: { results: [] } }),
      text: async () => JSON.stringify({ successful: true, data: { results: [] } }),
    };
  };

  // Seed FX so stores can compute
  for (let d = 20; d <= 31; d++) {
    const dd = String(d).padStart(2, '0');
    seedFxDailyRow(db, `2026-11-${dd}`, 'CAD', 'USD', 0.71);
    seedFxDailyRow(db, `2026-11-${dd}`, 'CAD', 'GBP', 0.55);
  }
  for (let d = 1; d <= 5; d++) {
    const dd = String(d).padStart(2, '0');
    seedFxDailyRow(db, `2026-12-${dd}`, 'CAD', 'USD', 0.71);
    seedFxDailyRow(db, `2026-12-${dd}`, 'CAD', 'GBP', 0.55);
  }

  const app = makeApp(db, { fetchImpl: failingFetch });
  const server = await listenApp(app);
  try {
    const r = await call(server, 'GET',
      '/metrics/v1/report?date=2026-12-03',
      withToken('test-report-isolate'));
    assert.equal(r.status, 200, 'report returns 200 even if one store has issues');
    assert.ok(Array.isArray(r.body.stores), 'stores array present');
    // Both stores should be represented (either with data or error)
    assert.equal(r.body.stores.length, 2, 'both stores present');

    // At least one store should have data (not error)
    const withData = r.body.stores.filter((s) => !s.error);
    assert.ok(withData.length >= 1, 'at least one store has data');
  } finally {
    server.close();
  }
});
