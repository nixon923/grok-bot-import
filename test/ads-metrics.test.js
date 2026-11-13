import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { deriveMetrics, queryProducts } from '../server/ads/query.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-metrics-'));
  return openDatabase({ dataDir: dir });
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

test('golden numbers from spec 2.1', () => {
  const m = deriveMetrics(
    { impressions: 5599, clicks: 187, cost_ads: 147.76, cost_store: 103.68, conv: 4, google_cv_ads: 173.54 },
    { qty: 4, cv_store: 199.96, cv_ads: 199.96 / (103.68 / 147.76) },
  );
  assert.equal(m.roas, 1.93); // 199.96 / 103.68, rounded at the end
  assert.equal(round2(m.cpa_ads), 36.94); // 147.76 / 4 — uses Shopify QTY
  assert.equal(round2(m.cpc_ads), 0.79); // 147.76 / 187
  assert.equal(Math.round(m.ctr * 10000) / 10000, 3.3399); // 187 / 5599 * 100
});

test('CPA uses Shopify QTY, not Google conversions', () => {
  const m = deriveMetrics(
    { impressions: 100, clicks: 10, cost_ads: 100, cost_store: 100, conv: 2.5 },
    { qty: 5, cv_store: 0 },
  );
  assert.equal(m.cpa_ads, 20); // 100 / 5 qty, not 100 / 2.5 conversions
  const noSales = deriveMetrics({ impressions: 100, clicks: 10, cost_ads: 100, cost_store: 100 }, null);
  assert.equal(noSales.cpa_ads, null, 'no qty means dash');
});

test('ROAS is null (dash) with no spend, even with revenue', () => {
  const m = deriveMetrics({ impressions: 0, clicks: 0, cost_ads: 0, cost_store: 0 }, { qty: 3, cv_store: 120 });
  assert.equal(m.roas, null);
  assert.equal(m.ctr, null);
  assert.equal(m.cpc_ads, null);
});

test('7D / 14D / 30D windows end on the range end and cut exactly', () => {
  const db = tempDb();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO ads_products (store_slug, product_id, title, status, currency, updated_at)
              VALUES ('adler-house', '42', 'Window test', 'ACTIVE', 'CAD', ?)`).run(now);
  const insert = db.prepare(
    `INSERT INTO ads_daily (store_slug, channel, date, item_id, product_id, variant_id, title, impressions, clicks, cost_micros, conversions, conversions_value, currency, fetched_at)
     VALUES ('adler-house', 'google', ?, ?, '42', '1', 'Window test', 10, 1, ?, 0, 0, 'CAD', ?)`,
  );
  const to = '2026-03-31';
  // 1 CAD on each boundary-relevant day. Store currency is CAD too, so rate is 1.
  const days = {
    '2026-03-31': 1_000_000, // in all windows
    '2026-03-25': 1_000_000, // to-6: last day inside 7D
    '2026-03-24': 1_000_000, // to-7: outside 7D, inside 14D
    '2026-03-18': 1_000_000, // to-13: last day inside 14D
    '2026-03-17': 1_000_000, // to-14: outside 14D, inside 30D
    '2026-03-02': 1_000_000, // to-29: last day inside 30D
    '2026-03-01': 1_000_000, // to-30: outside 30D
  };
  for (const [date, micros] of Object.entries(days)) insert.run(date, `shopify_us_42_1:${date}`, micros, now);

  const result = queryProducts(db, { store: 'adler-house', from: '2026-02-25', to });
  assert.deepEqual(result.windows.d7, ['2026-03-25', '2026-03-31']);
  assert.deepEqual(result.windows.d14, ['2026-03-18', '2026-03-31']);
  assert.deepEqual(result.windows.d30, ['2026-03-02', '2026-03-31']);

  const row = result.rows.find((r) => r.product_id === '42');
  assert.equal(row.d7.cost_ads, 2); // 03-31 + 03-25
  assert.equal(row.d14.cost_ads, 4); // + 03-24 + 03-18
  assert.equal(row.d30.cost_ads, 6); // + 03-17 + 03-02
  assert.equal(row.range.cost_ads, 7); // the explicit range reaches back to 02-25
});

test('cost_store converts per day with that day rate, then sums', () => {
  const db = tempDb();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO ads_products (store_slug, product_id, title, status, currency, updated_at)
              VALUES ('adler-house', '7', 'FX test', 'ACTIVE', 'USD', ?)`).run(now);
  const fx = db.prepare(`INSERT INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, 'CAD', 'USD', ?, ?, 'ecb', ?)`);
  fx.run('2026-03-02', 0.70, '2026-03-02', now);
  fx.run('2026-03-03', 0.80, '2026-03-03', now);
  const insert = db.prepare(
    `INSERT INTO ads_daily (store_slug, channel, date, item_id, product_id, variant_id, title, impressions, clicks, cost_micros, conversions, conversions_value, currency, fetched_at)
     VALUES ('adler-house', 'google', ?, ?, '7', '1', 'FX test', 10, 1, ?, 0, 0, 'CAD', ?)`,
  );
  insert.run('2026-03-02', 'a', 100_000_000, now); // 100 CAD at 0.70
  insert.run('2026-03-03', 'b', 50_000_000, now); // 50 CAD at 0.80
  const result = queryProducts(db, { store: 'adler-house', from: '2026-03-02', to: '2026-03-03' });
  const row = result.rows.find((r) => r.product_id === '7');
  assert.equal(row.range.cost_ads, 150);
  assert.ok(Math.abs(row.range.cost_store - 110) < 1e-9, 'per-day conversion: 70 + 40');
  // One rate on the total would give 105 or 120, never 110.
  assert.notEqual(round2(row.range.cost_store), round2(150 * 0.70));
  assert.notEqual(round2(row.range.cost_store), round2(150 * 0.80));
});
