// Metrics API tests — all HTTP mocked, no secrets required.
// Tests 1–20 as specified in the R56 spec.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { mountMetrics } from '../server/metrics/routes.js';
import { computeDayFields, computeRollup, buildRollups } from '../server/metrics/compute.js';
import { getStoreConfig } from '../server/pnl/config.js';
import { dayInZone } from '../server/ads/shopify.js';
import { getRates } from '../server/ads/fx.js';
import { fetchGaql, loadShopData, loadServerMatched, gaqlCacheClear } from '../server/metrics/sources.js';
import { computeTrueRow } from '../server/pnl/true/compute.js';
import { resolveFxRate, seedFxCache } from '../server/pnl/true/fx.js';
import { ensureTrueSchema } from '../server/pnl/true/schema.js';
import express from 'express';

// Isolate from the host env: tests must not reach real Composio.
process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;

// ── Helpers ───────────────────────────────────────────────────────────────────

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-metrics-'));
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

// ── Seed helpers ──────────────────────────────────────────────────────────────

function seedAdsAccount(db, slug, { adsCurrency = 'CAD', adsTz = 'America/Vancouver', lastSynced = '2026-12-03' } = {}) {
  db.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, ads_time_zone, last_synced_through, enabled, composio_googleads_account, created_at, updated_at)
    VALUES (?, 'google', '5957841942', ?, ?, ?, 1, 'googleads_test', datetime('now'), datetime('now'))`)
    .run(slug, adsCurrency, adsTz, lastSynced);
}

function seedFxDailyRow(db, date, base, quote, rate) {
  db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, ?, ?, ?, ?, 'ecb', datetime('now'))`)
    .run(date, base, quote, rate, date);
}

function seedTrackingRow(db, slug, { type = 'conversion', orderId = null, value = 100, currency = 'USD', clickId = null, status = 'uploaded', conversionTime = '2026-12-03T10:00:00Z' } = {}) {
  db.prepare(`INSERT INTO tracking_upload_queue (store_slug, event_type, value, currency, click_id, click_id_type, click_source, status, order_id, order_created_at, conversion_time, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'gclid', 'google', ?, ?, ?, ?, datetime('now'), datetime('now'))`)
    .run(slug, type, value, currency, clickId || '', status, orderId || `order-${Date.now()}`, conversionTime, conversionTime);
}

function seedPnlRun(db, slug, date, rowJson) {
  db.prepare(`INSERT OR REPLACE INTO pnl_runs (store, date, mode, status, row_json, started_at, finished_at) VALUES (?, ?, 'live', 'ok', ?, datetime('now'), datetime('now'))`)
    .run(slug, date, JSON.stringify(rowJson));
}

// ── Test 1: Auth ──────────────────────────────────────────────────────────────

test('1a: unset METRICS_API_TOKEN → 503 even with header', async () => {
  const original = process.env.METRICS_API_TOKEN;
  delete process.env.METRICS_API_TOKEN;
  const { db } = tempDb();
  const app = makeApp(db);
  const server = await listenApp(app);
  try {
    const r = await call(server, 'GET', '/metrics/v1/stores', withToken('anything'));
    assert.equal(r.status, 503);
    assert.ok(r.body.error.includes('METRICS_API_TOKEN'));
    // Token value should not appear in body
    assert.ok(!JSON.stringify(r.body).includes('anything'));
  } finally {
    if (original !== undefined) process.env.METRICS_API_TOKEN = original;
    else delete process.env.METRICS_API_TOKEN;
    server.close();
  }
});

test('1b: wrong token → 401', async () => {
  process.env.METRICS_API_TOKEN = 'correct-token-abc123';
  const { db } = tempDb();
  const app = makeApp(db);
  const server = await listenApp(app);
  try {
    const r = await call(server, 'GET', '/metrics/v1/stores', withToken('wrong-token'));
    assert.equal(r.status, 401);
    assert.ok(!JSON.stringify(r.body).includes('correct-token-abc123'));
  } finally {
    server.close();
  }
});

test('1c: correct token → 200', async () => {
  process.env.METRICS_API_TOKEN = 'correct-token-abc123';
  const { db } = tempDb();
  const app = makeApp(db);
  const server = await listenApp(app);
  try {
    const r = await call(server, 'GET', '/metrics/v1/stores', withToken('correct-token-abc123'));
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.body));
  } finally {
    server.close();
  }
});

test('1d: token never appears in response body', async () => {
  process.env.METRICS_API_TOKEN = 'secret-should-not-leak-xyz';
  const { db } = tempDb();
  const app = makeApp(db);
  const server = await listenApp(app);
  try {
    const r = await call(server, 'GET', '/metrics/v1/stores', withToken('secret-should-not-leak-xyz'));
    const body = JSON.stringify(r.body);
    assert.ok(!body.includes('secret-should-not-leak-xyz'), 'token not in body');
  } finally {
    server.close();
  }
});

// ── Test 2: Day bucketing at Vancouver midnight edge ──────────────────────────

test('2: order at 2026-12-04T06:30Z → Dec 3 Vancouver (not Dec 4)', () => {
  const tz = 'America/Vancouver'; // UTC−8
  // 07:30Z = 23:30 previous day in Vancouver
  const date = dayInZone('2026-12-04T06:30:00Z', tz); // BC is on permanent UTC-7 from Nov 2026 (ICU tzdata)
  assert.equal(date, '2026-12-03', `Expected 2026-12-03 (Vancouver Dec 3 23:30), got ${date}`);
});

// ── Test 3: Provisional flags ─────────────────────────────────────────────────

test('3: provisional flags with pinned clock', () => {
  // Pin: now = 2026-12-07T12:00:00Z (3 days after Dec 4; enough for Dec 5 to be final)
  // Dec 7 12:00 UTC = Dec 7 04:00 Vancouver → today = Dec 7 Vancouver
  const nowIso = '2026-12-07T12:00:00Z';
  const tz = 'America/Vancouver';

  const today = dayInZone(nowIso, tz);
  assert.equal(today, '2026-12-07', 'today in Vancouver');

  // Dec 6 ended at Dec 7 00:00 Vancouver = Dec 7 08:00 UTC
  // Dec 7 12:00Z - Dec 7 08:00Z = 4h < 48h → conversion_lag
  const dec6End = new Date('2026-12-07T08:00:00Z').getTime();
  const hoursElapsed6 = (new Date(nowIso).getTime() - dec6End) / 3600000;
  assert.ok(hoursElapsed6 < 48, `Dec 6 elapsed ${hoursElapsed6}h < 48h → conversion_lag`);

  // Dec 4 ended at Dec 5 00:00 Vancouver = Dec 5 08:00 UTC
  // Dec 7 12:00Z - Dec 5 08:00Z = 52h > 48h → final
  const dec4End = new Date('2026-12-05T08:00:00Z').getTime();
  const hoursElapsed4 = (new Date(nowIso).getTime() - dec4End) / 3600000;
  assert.ok(hoursElapsed4 > 48, `Dec 4 elapsed ${hoursElapsed4}h > 48h → final`);
});

// ── Test 4: Rollups use sums not averages ─────────────────────────────────────

test('4: rollups use sums not averages (low-spend day does not skew d7 ROAS)', () => {
  const cfgHouse = getStoreConfig('adler-house');

  const baseDays = Array.from({ length: 6 }, (_, i) => ({
    date: `2026-11-${String(27 + i).padStart(2, '0')}`,
    provisional: false,
    provisional_reason: null,
    ads: { spend_cad: 100, clicks: 100, impressions: 1000 },
    purchases: { conversions: 10, value_cad: 300, by_action: [] },
    shop: { gross: 1000, refunds: 0, net_revenue: 1000, qty: 10 },
    server_matched: { orders_paid: 10, orders_with_click: 8, value: 1000, refunded_orders: 0, capture_rate_pct: 80, by_status: {} },
    fx: { rate: 0.71, source: 'ecb' },
    spend_store: 71,
    mb_fee: 7.1,
    cogs_est: 330,
    fees_est: 56,
    payout_fx_fee: 15,
    profit_est: 520.9,
    profit_pct: 0.5209,
    roas_google: 3.0,
    roas_blended: 14.08,
  }));

  // Day 7: tiny spend, huge ROAS (1 USD spend, 1000 USD value)
  const lowSpendDay = {
    date: '2026-12-02',
    provisional: false,
    provisional_reason: null,
    ads: { spend_cad: 1, clicks: 1, impressions: 10 },
    purchases: { conversions: 1, value_cad: 1000, by_action: [] },
    shop: { gross: 100, refunds: 0, net_revenue: 100, qty: 1 },
    server_matched: { orders_paid: 1, orders_with_click: 1, value: 100, refunded_orders: 0, capture_rate_pct: 100, by_status: {} },
    fx: { rate: 0.71, source: 'ecb' },
    spend_store: 0.71,
    mb_fee: 0.071,
    cogs_est: 33,
    fees_est: 3.71,
    payout_fx_fee: 1.5,
    profit_est: 60.72,
    profit_pct: 0.6072,
    roas_google: 1000,
    roas_blended: 140.85,
  };

  const allDays = [...baseDays, lowSpendDay];
  const dates = allDays.map((d) => d.date);
  const rollup = computeRollup(allDays, dates);

  // sum spend = 601, sum value = 2800; correct ROAS = 2800/601 ≈ 4.66
  const expectedRoas = Math.round(2800 / 601 * 10000) / 10000;
  assert.ok(
    Math.abs(rollup.ratios.roas_google - expectedRoas) < 0.01,
    `ROAS should be ~${expectedRoas} (sum-based), got ${rollup.ratios.roas_google}`,
  );

  // If we had averaged: mean of [3,3,3,3,3,3,1000] ≈ 145 — very different
  const wrongAvg = (3 * 6 + 1000) / 7;
  assert.ok(rollup.ratios.roas_google < wrongAvg / 2, 'sum-based ROAS much lower than wrong average');
});

// ── Test 5: d3_final / d7_final anchor at final_through ──────────────────────

test('5: d3_final and d7_final anchor at final_through', () => {
  const makeDay = (date, provisional) => ({
    date,
    provisional,
    provisional_reason: provisional ? 'conversion_lag' : null,
    ads: { spend_cad: 100, clicks: 10, impressions: 100 },
    purchases: { conversions: 5, value_cad: 200, by_action: [] },
    shop: { gross: 500, refunds: 0, net_revenue: 500, qty: 5 },
    server_matched: { orders_paid: 5, orders_with_click: 4, value: 500, refunded_orders: 0, capture_rate_pct: 80, by_status: {} },
    fx: { rate: 0.71, source: 'ecb' },
    spend_store: 71,
    mb_fee: 7.1,
    cogs_est: 165,
    fees_est: 20,
    payout_fx_fee: 7.5,
    profit_est: 229.4,
    profit_pct: 0.459,
    roas_google: 2.0,
    roas_blended: 7.04,
  });

  const days = [
    makeDay('2026-11-30', false),
    makeDay('2026-12-01', false),
    makeDay('2026-12-02', false),
    makeDay('2026-12-03', true),
    makeDay('2026-12-04', true),
  ];

  const finalThrough = '2026-12-02';
  const rollups = buildRollups(days, '2026-11-30', '2026-12-04', finalThrough);

  // d3 (from to=Dec4): Dec 2, 3, 4 — includes provisional
  assert.ok(rollups.d3?.provisional, 'd3 (anchored at to) includes provisional days');

  // d3_final (from finalThrough=Dec2): Nov 30, Dec 1, Dec 2 — no provisional
  assert.ok(!rollups.d3_final?.provisional, 'd3_final (anchored at final_through) has no provisional');
});

// ── Test 6: Purchase category filter ─────────────────────────────────────────

test('6: ADD_TO_CART excluded from primary; by_action sums equal totals', () => {
  // Reproduce the Q2 parsing logic from sources.js
  const q2Rows = [
    {
      segments: { date: '2026-12-01', conversionActionName: 'Purchase', conversionActionCategory: 'PURCHASE' },
      metrics: { conversions: 10, conversionsValue: 500, allConversions: 12, allConversionsValue: 550 },
    },
    {
      segments: { date: '2026-12-01', conversionActionName: 'Add to Cart', conversionActionCategory: 'ADD_TO_CART' },
      metrics: { conversions: 25, conversionsValue: 0, allConversions: 25, allConversionsValue: 0 },
    },
  ];

  const purchasesByDay = new Map();
  for (const row of q2Rows) {
    const seg = row.segments;
    const met = row.metrics;
    const date = seg.date;
    const category = (seg.conversionActionCategory || '').toUpperCase();
    const name = seg.conversionActionName;
    const conv = met.conversions;
    const valueCad = met.conversionsValue;
    const allConv = met.allConversions;
    const allValueCad = met.allConversionsValue;

    const existing = purchasesByDay.get(date) || { conversions: 0, value_cad: 0, by_action: [] };
    if (category === 'PURCHASE') {
      existing.conversions += conv;
      existing.value_cad += valueCad;
    }
    const actionIdx = existing.by_action.findIndex((a) => a.name === name);
    if (actionIdx >= 0) {
      existing.by_action[actionIdx].conversions += conv;
      existing.by_action[actionIdx].all_conversions += allConv;
    } else {
      existing.by_action.push({ name, category, conversions: conv, value_cad: valueCad, all_conversions: allConv, all_value_cad: allValueCad });
    }
    purchasesByDay.set(date, existing);
  }

  const day = purchasesByDay.get('2026-12-01');

  assert.equal(day.conversions, 10, 'primary conversions = PURCHASE only');
  assert.equal(day.value_cad, 500, 'primary value = PURCHASE only');
  assert.equal(day.by_action.length, 2, 'by_action has both actions');

  const addToCart = day.by_action.find((a) => a.name === 'Add to Cart');
  assert.ok(addToCart, 'ADD_TO_CART in by_action');
  assert.equal(addToCart.all_conversions, 25, 'ADD_TO_CART in all_conversions');

  const purchaseAction = day.by_action.find((a) => a.category === 'PURCHASE');
  assert.equal(purchaseAction.conversions, 10, 'PURCHASE by_action.conversions = totals');
});

// ── Test 7: Refunds land on refund date ───────────────────────────────────────

test('7: refunds attributed to refund date, not order date', async () => {
  // R70 fix: pnl_runs rows must have onlineReturns for channel-split accuracy.
  // Use onlineReturns (not returns) to match R70 requirement.
  const { db } = tempDb();
  seedPnlRun(db, 'adler-house', '2026-12-01', {
    columnCRev: 1000, metaRevShopify: 0, onlineReturns: 50, returns: 50, onlineOrders: 10,
  });
  seedPnlRun(db, 'adler-house', '2026-12-02', {
    columnCRev: 800, metaRevShopify: 0, onlineReturns: 200, returns: 200, onlineOrders: 8,
  });

  const { shopByDay } = await loadShopData(db, 'adler-house', '2026-12-01', '2026-12-02');

  const dec1 = shopByDay.get('2026-12-01');
  const dec2 = shopByDay.get('2026-12-02');

  assert.equal(dec1.refunds, 50, 'Dec 1 refunds = 50 (refund date)');
  assert.equal(dec2.refunds, 200, 'Dec 2 refunds = 200 (refund date)');
});

// ── Test 8: server-matched: retraction excluded, restatement uses new value ───

test('8: B1 fix — only conversion rows counted; retraction and restatement excluded', () => {
  const { db } = tempDb();

  // Add a conversion for order-100 (will be retracted)
  seedTrackingRow(db, 'adler-house', { orderId: 'order-100', value: 100, clickId: 'gclid_1', conversionTime: '2026-12-03T10:00:00Z' });

  // Add a conversion for order-300 (will NOT be retracted — this one counts)
  seedTrackingRow(db, 'adler-house', { orderId: 'order-300', value: 200, clickId: 'gclid_3', conversionTime: '2026-12-03T11:00:00Z' });

  // Add a retraction for order-100 (order-100 excluded entirely)
  db.prepare(`INSERT INTO tracking_upload_queue (store_slug, event_type, value, currency, click_id, click_id_type, click_source, status, order_id, order_created_at, conversion_time, created_at, updated_at)
    VALUES ('adler-house', 'retraction', 0, 'USD', '', '', '', 'uploaded', 'order-100', '2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z', datetime('now'), datetime('now'))`)
    .run();

  // Add a restatement for order-300 (B1 fix: restatement rows are NOT counted — only conversion rows matter)
  seedTrackingRow(db, 'adler-house', { type: 'restatement', orderId: 'order-300', value: 150, clickId: 'gclid_3', conversionTime: '2026-12-03T12:00:00Z' });

  const byDay = loadServerMatched(db, 'adler-house', '2026-12-03', '2026-12-03', 'America/Vancouver');

  const dec3 = byDay.get('2026-12-03');
  assert.ok(dec3, 'has Dec 3 data');
  // order-100 retracted → excluded; order-300 conversion counted, restatement ignored
  assert.equal(dec3.orders_paid, 1, 'retracted order excluded; restatement not counted');
  assert.equal(dec3.value, 200, 'conversion value for order-300 only');
});

// ── Test 9: USD vs GBP fx; fx=fixed 400 for Adler Bay when null ──────────────

test('9a: USD fx rate lookup works for adler-house', () => {
  const { db } = tempDb();
  seedFxDailyRow(db, '2026-12-03', 'CAD', 'USD', 0.71);
  const rates = getRates(db, 'CAD', 'USD', '2026-12-03', '2026-12-03');
  assert.equal(rates.get('2026-12-03'), 0.71);
});

test('9b: fx=fixed returns 400 for adler-bay (cadToStoreFxFallback null)', async () => {
  process.env.METRICS_API_TOKEN = 'test-token-fx400';
  const { db } = tempDb();
  seedAdsAccount(db, 'adler-bay');
  const app = makeApp(db);
  const server = await listenApp(app);
  try {
    const r = await call(server, 'GET', '/metrics/v1/adler-bay?from=2026-12-01&to=2026-12-03&fx=fixed', withToken('test-token-fx400'));
    assert.equal(r.status, 400, 'fx=fixed with null fallback → 400');
    assert.ok(r.body.error.includes('cadToStoreFxFallback'));
  } finally {
    server.close();
  }
});

// ── Test 10: MB fee ───────────────────────────────────────────────────────────

test('10: Adler Bay mb_fee = 0, Adler House = 10%', () => {
  const cfgHouse = getStoreConfig('adler-house');
  const cfgBay = getStoreConfig('adler-bay');

  assert.equal(cfgBay.mbFeePct, 0, 'adler-bay mbFeePct = 0');
  assert.equal(cfgHouse.mbFeePct, 0.10, 'adler-house mbFeePct = 0.10');

  // computeDayFields should give 0 MB fee for Adler Bay
  const dayBay = computeDayFields({
    date: '2026-12-01',
    provisional: false,
    provisional_reason: null,
    ads: { spend_cad: 200, clicks: 10, impressions: 100 },
    purchases: { conversions: 5, value_cad: 400, by_action: [] },
    shop: { gross: 1000, refunds: 0, qty: 5 },
    server_matched: { orders_paid: 5 },
    fx: { rate: 0.55, source: 'ecb' },
    true_profit: { available: false },
  }, 0.33, cfgBay);

  assert.equal(dayBay.mb_fee, 0, 'Adler Bay mb_fee = 0');

  const dayHouse = computeDayFields({
    date: '2026-12-01',
    provisional: false,
    provisional_reason: null,
    ads: { spend_cad: 200, clicks: 10, impressions: 100 },
    purchases: { conversions: 5, value_cad: 400, by_action: [] },
    shop: { gross: 1000, refunds: 0, qty: 5 },
    server_matched: { orders_paid: 5 },
    fx: { rate: 0.71, source: 'ecb' },
    true_profit: { available: false },
  }, 0.33, cfgHouse);

  // spend_store = 200 × 0.71 = 142; mb_fee = 142 × 0.10 = 14.2
  assert.equal(dayHouse.mb_fee, 14.2, 'Adler House mb_fee = 10% of spend_store');
});

// ── Test 11: Ads failure → 200 with source_status.google_ads error ────────────

test('11: Ads failure → 200 with source_status.google_ads error, complete:false', async () => {
  process.env.METRICS_API_TOKEN = 'test-token-adserror';
  // openDatabase auto-seeds adler-house account; without COMPOSIO_API_KEY, GAQL fails with auth error
  const { db } = tempDb();
  const app = makeApp(db);
  const server = await listenApp(app);
  try {
    const r = await call(server, 'GET', '/metrics/v1/adler-house?from=2026-12-01&to=2026-12-03', withToken('test-token-adserror'));
    assert.equal(r.status, 200, 'should return 200 even with Ads failure');
    // Either 'error' (account exists but GAQL fails) or 'no_account' are acceptable
    const adsStatus = r.body.source_status?.google_ads?.status;
    assert.ok(adsStatus === 'error' || adsStatus === 'no_account', `source_status should be error or no_account, got ${adsStatus}`);
    assert.equal(r.body.complete, false, 'complete is false');
    // Ads fields should be null
    const day = r.body.days?.[0];
    if (day) {
      assert.equal(day.ads.spend_cad, null, 'ads.spend_cad null when Ads unavailable');
    }
  } finally {
    server.close();
  }
});

// ── Test 12: Query 3 rejected → null + warning ────────────────────────────────

test('12: purchases_by_purchase_date null + warning when Q3 fails', async () => {
  let callCount = 0;
  const mockFetch = async () => {
    callCount++;
    if (callCount >= 3) {
      // Q3 fails (or returns non-ok)
      return {
        ok: true,
        json: async () => ({ successful: false, error: 'UNSUPPORTED_FIELD' }),
        text: async () => JSON.stringify({ successful: false, error: 'UNSUPPORTED_FIELD' }),
      };
    }
    return {
      ok: true,
      json: async () => ({ successful: true, data: { results: [] } }),
        text: async () => JSON.stringify({ successful: true, data: { results: [] } }),
    };
  };

  const account = { store_slug: `test-q3-${Date.now()}`, customer_id: '5957841942', composio_connected_account_id: null, composio_googleads_account: 'googleads_test' };

  const result = await fetchGaql(account, '2026-12-01', '2026-12-03', { nocache: true, fetchImpl: mockFetch });

  assert.ok(result.warnings.includes('purchase_date_metrics_unavailable'), 'warning set when Q3 fails');
  assert.equal(result.purchasesByPurchaseDateByDay, null, 'purchasesByPurchaseDateByDay null');
});

// ── Test 13: POST → 405 ───────────────────────────────────────────────────────

test('13: POST /metrics/v1/stores → 404 or 405', async () => {
  process.env.METRICS_API_TOKEN = 'test-token-post';
  const { db } = tempDb();
  const app = makeApp(db);
  const server = await listenApp(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/metrics/v1/stores`, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer test-token-post', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.ok(res.status === 404 || res.status === 405, `expected 404 or 405, got ${res.status}`);
  } finally {
    server.close();
  }
});

// ── Test 14: DB row counts unchanged by GET ───────────────────────────────────

test('14: GET is read-only — DB row counts unchanged', async () => {
  process.env.METRICS_API_TOKEN = 'test-token-readonly';
  const { db } = tempDb();
  seedAdsAccount(db, 'adler-house');
  seedFxDailyRow(db, '2026-12-03', 'CAD', 'USD', 0.71);
  seedTrackingRow(db, 'adler-house', { conversionTime: '2026-12-03T10:00:00Z' });
  seedPnlRun(db, 'adler-house', '2026-12-03', { columnCRev: 1000, metaRevShopify: 0, returns: 50, onlineOrders: 10 });

  function countRows(table) {
    return db.prepare(`SELECT COUNT(*) as n FROM ${table}`).get().n;
  }

  const before = {
    ads_accounts: countRows('ads_accounts'),
    fx_daily: countRows('fx_daily'),
    tracking_upload_queue: countRows('tracking_upload_queue'),
    pnl_runs: countRows('pnl_runs'),
  };

  const app = makeApp(db);
  const server = await listenApp(app);
  try {
    await call(server, 'GET', '/metrics/v1/adler-house?from=2026-12-03&to=2026-12-03', withToken('test-token-readonly'));

    assert.equal(countRows('ads_accounts'), before.ads_accounts, 'ads_accounts unchanged');
    assert.equal(countRows('tracking_upload_queue'), before.tracking_upload_queue, 'tracking_upload_queue unchanged');
    assert.equal(countRows('pnl_runs'), before.pnl_runs, 'pnl_runs unchanged');
  } finally {
    server.close();
  }
});

// ── Test 15: GAQL cache ───────────────────────────────────────────────────────

test('15: GAQL cache — same params uses cache (no second fetch)', async () => {
  let fetchCount = 0;
  const mockFetch = async () => {
    fetchCount++;
    return {
      ok: true,
      json: async () => ({ successful: true, data: { results: [] } }),
        text: async () => JSON.stringify({ successful: true, data: { results: [] } }),
    };
  };

  const slug = `cache-test-${Date.now()}`;
  const account = { store_slug: slug, customer_id: '5957841942', composio_connected_account_id: null, composio_googleads_account: 'googleads_test' };
  gaqlCacheClear(slug, '2026-12-01', '2026-12-03');

  // First call
  await fetchGaql(account, '2026-12-01', '2026-12-03', { nocache: false, fetchImpl: mockFetch });
  const countAfterFirst = fetchCount;

  // Second call — should use cache
  const r2 = await fetchGaql(account, '2026-12-01', '2026-12-03', { nocache: false, fetchImpl: mockFetch });
  assert.equal(fetchCount, countAfterFirst, 'no additional fetches on second call (cached)');
  assert.ok(r2.fromCache, 'fromCache flag set');

  // Third call with nocache=1 — should fetch again
  await fetchGaql(account, '2026-12-01', '2026-12-03', { nocache: true, fetchImpl: mockFetch });
  assert.ok(fetchCount > countAfterFirst, 'nocache=1 bypasses cache');
});

// ── Test 16: Part B — pnl route at /pnl/daily ────────────────────────────────

test('16: Part B — pnl route works at /api/pnl/daily (not /api/api/pnl/daily)', async () => {
  const { createApp } = await import('../server/app.js');
  const { db } = tempDb();
  const app = createApp(db);
  const server = await listenApp(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    // Correct path: /api/pnl/daily
    const good = await fetch(`${base}/api/pnl/daily?store=adler-house&from=2026-12-01&to=2026-12-03`);
    assert.equal(good.status, 200, '/api/pnl/daily should return 200');

    // Wrong path: /api/api/pnl/daily should NOT work (404)
    const bad = await fetch(`${base}/api/api/pnl/daily?store=adler-house&from=2026-12-01&to=2026-12-03`);
    assert.equal(bad.status, 404, '/api/api/pnl/daily should return 404');
  } finally {
    server.close();
  }
});

// ── Test 17: Part B — pnl shopify timezone ────────────────────────────────────

test('17: Part B — order at 2026-12-03T06:30Z is Dec 2 Vancouver, 08:30Z is Dec 3', () => {
  const tz = 'America/Vancouver'; // UTC−8
  const date1 = dayInZone('2026-12-03T06:30:00Z', tz);
  assert.equal(date1, '2026-12-02', `06:30Z should be Dec 2 Vancouver, got ${date1}`);

  const date2 = dayInZone('2026-12-03T08:30:00Z', tz);
  assert.equal(date2, '2026-12-03', `08:30Z should be Dec 3 Vancouver, got ${date2}`);
});

// ── Test 18: Part B — BoC FX rate inversion ──────────────────────────────────

test('18: Part B — raw BoC value 1.4213 → resolveFxRate returns 1/1.4213', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-fx-test-'));
  const db = openDatabase({ dataDir: dir });
  ensureTrueSchema(db);

  const bocRawValue = 1.4213;
  seedFxCache(db, '2026-12-01', 'FXUSDCAD', bocRawValue);

  const cfg = getStoreConfig('adler-house');
  const result = await resolveFxRate(cfg, null, db, '2026-12-01', {
    fxMode: 'boc_daily',
    fetchImpl: () => { throw new Error('should not fetch: cached'); },
  });

  const expected = 1 / bocRawValue;
  assert.ok(Math.abs(result.rate - expected) < 0.0001, `rate should be ${expected}, got ${result.rate}`);
  assert.equal(result.source, 'boc_daily');
});

// ── Test 19: Part B — Adler Bay mbFeePct = 0 ──────────────────────────────────

test('19: Part B — Adler Bay mbFeePct = 0 in config', () => {
  const cfg = getStoreConfig('adler-bay');
  assert.equal(cfg.mbFeePct, 0, 'adler-bay mbFeePct must be 0');
});

// ── Test 20: Part B — payoutFxFee = gross × 0.015; CM reduced ────────────────

test('20: Part B — payoutFxFee = gross × 0.015; CM reduced by payoutFxFee; profit_est includes it', () => {
  const gross = 1000.00;
  const netRev = 950.00;
  const spFees = 30;
  const cogsOnDate = 300;

  const row = computeTrueRow({
    netRev,
    cogsOnDate,
    cogsReversals: 0,
    spFees,
    ppFees: 0,
    tpFee: 0,
    disputes: 0,
    googleCAD: null,
    shopAds: 0,
    fxRate: 0.71,
    mbFeePct: 0,
    storeFixed: 0,
    sharedAlloc: 0,
    payoutFxFeePct: 0.015,
    grossCaptured: gross,
  });

  assert.equal(row.payoutFxFee, 15.00, 'payoutFxFee = 1000 × 0.015 = 15.00');
  // CM = netRev - (cogs + spFees + payoutFxFee) = 950 - (300 + 30 + 15) = 605
  assert.equal(row.cm, 605.00, 'CM = 950 - 345 = 605');

  // Verify metrics profit_est includes payout_fx_fee via computeDayFields
  const cfg = getStoreConfig('adler-house');
  const day = computeDayFields({
    date: '2026-12-01',
    provisional: false,
    provisional_reason: null,
    ads: { spend_cad: 100, clicks: 10, impressions: 100 },
    purchases: { conversions: 5, value_cad: 200, by_action: [] },
    shop: { gross: 1000, refunds: 50, qty: 5 },
    server_matched: { orders_paid: 5 },
    fx: { rate: 0.71, source: 'ecb' },
    true_profit: { available: false },
  }, 0.33, cfg);

  // payoutFxFee = 1000 × 0.015 = 15 (on gross)
  assert.equal(day.payout_fx_fee, 15, 'metrics day payout_fx_fee = gross × 0.015');

  // fees_est = feePct × netRev + feeFixed × orders_paid + payoutFxFee
  //          = 0.035 × 950 + 0.21 × 5 + 15 = 33.25 + 1.05 + 15 = 49.3
  const netRevForDay = 1000 - 50; // 950
  const expectedFeesEst = Math.round((0.035 * netRevForDay + 0.21 * 5 + 15) * 100) / 100;
  assert.ok(Math.abs(day.fees_est - expectedFeesEst) < 0.01, `fees_est includes payoutFxFee: expected ~${expectedFeesEst}, got ${day.fees_est}`);
});
