import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { mockFetch } from '../server/ads/mock.js';
import { syncStore, yesterdayIn } from '../server/ads/sync.js';

process.env.ADS_MOCK = '1';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-sync-'));
  return openDatabase({ dataDir: dir });
}

test('a mock backfill fills ads, shop, products and fx tables and counts composio calls', async () => {
  const db = tempDb();
  const { run } = await syncStore(db, 'adler-house', { backfill: true, fetchImpl: mockFetch });
  assert.equal(run.status, 'ok');
  assert.equal(run.kind, 'backfill');
  // 30 daily GAQL calls + 1 customer currency/time-zone call.
  assert.equal(run.composio_calls, 31);
  assert.ok(run.rows_ads > 0);
  assert.ok(run.rows_shop > 0);

  const span = db.prepare(`SELECT MIN(date) AS min, MAX(date) AS max, COUNT(DISTINCT date) AS days FROM ads_daily WHERE store_slug = 'adler-house'`).get();
  assert.equal(span.days, 30);
  assert.equal(span.max, yesterdayIn('America/Toronto'), 'ends on yesterday in the account time zone');

  const products = db.prepare(`SELECT COUNT(*) AS n FROM ads_products WHERE store_slug = 'adler-house'`).get();
  assert.equal(products.n, 12, 'full catalog snapshot');
  const fx = db.prepare(`SELECT COUNT(*) AS n FROM fx_daily WHERE base = 'CAD' AND quote = 'USD'`).get();
  assert.equal(fx.n, 30, 'one FX row per calendar day in the span');

  const account = db.prepare(`SELECT * FROM ads_accounts WHERE store_slug = 'adler-house'`).get();
  assert.equal(account.ads_currency, 'CAD');
  assert.equal(account.ads_time_zone, 'America/Toronto');
  assert.equal(account.last_synced_through, span.max);
  assert.equal(account.last_error, '');
});

test('a re-pull replaces only the re-pulled days', async () => {
  const db = tempDb();
  await syncStore(db, 'adler-house', { backfill: true, fetchImpl: mockFetch });
  const yesterday = yesterdayIn('America/Toronto');
  const oldDate = db.prepare(`SELECT MIN(date) AS min FROM ads_daily WHERE store_slug = 'adler-house'`).get().min;

  // Tamper with one row inside and one outside the next 2-day pull.
  db.prepare(`UPDATE ads_daily SET impressions = 999999 WHERE store_slug = 'adler-house' AND date = ?`).run(yesterday);
  db.prepare(`UPDATE ads_daily SET impressions = 888888 WHERE store_slug = 'adler-house' AND date = ?`).run(oldDate);

  const { run } = await syncStore(db, 'adler-house', { days: 2, fetchImpl: mockFetch });
  assert.equal(run.status, 'ok');
  assert.equal(run.composio_calls, 2, 'currency already cached, only 2 daily calls');

  const repulled = db.prepare(`SELECT MAX(impressions) AS max FROM ads_daily WHERE store_slug = 'adler-house' AND date = ?`).get(yesterday);
  assert.ok(repulled.max < 999999, 're-pulled day was replaced with fresh rows');
  const untouched = db.prepare(`SELECT MAX(impressions) AS max FROM ads_daily WHERE store_slug = 'adler-house' AND date = ?`).get(oldDate);
  assert.equal(untouched.max, 888888, 'days outside the pull are untouched');
});

test('deterministic mock: re-pulled rows equal the original rows', async () => {
  const db = tempDb();
  await syncStore(db, 'adler-house', { days: 3, fetchImpl: mockFetch });
  const before = db.prepare(`SELECT date, item_id, impressions, clicks, cost_micros FROM ads_daily WHERE store_slug = 'adler-house' ORDER BY date, item_id`).all();
  await syncStore(db, 'adler-house', { days: 3, fetchImpl: mockFetch });
  const after = db.prepare(`SELECT date, item_id, impressions, clicks, cost_micros FROM ads_daily WHERE store_slug = 'adler-house' ORDER BY date, item_id`).all();
  assert.deepEqual(JSON.parse(JSON.stringify(after)), JSON.parse(JSON.stringify(before)));
});

test('the lock prevents two runs at once', async () => {
  const db = tempDb();
  const first = syncStore(db, 'adler-house', { days: 2, fetchImpl: mockFetch });
  const second = await syncStore(db, 'adler-house', { days: 2, fetchImpl: mockFetch });
  assert.equal(second.already, true, 'second call returns the running run');
  assert.equal(second.run.status, 'running');
  await first;
  const runs = db.prepare(`SELECT COUNT(*) AS n FROM ads_sync_runs WHERE store_slug = 'adler-house'`).get();
  assert.equal(runs.n, 1, 'only one run row was created');
});

test('a failed sync records the error on the run and the account, and releases the lock', async () => {
  const db = tempDb();
  const failFetch = () => Promise.resolve(new Response(JSON.stringify({ successful: false, error: 'PERMISSION_DENIED: no access' }), { status: 200 }));
  await assert.rejects(() => syncStore(db, 'adler-house', { days: 1, fetchImpl: failFetch }));
  const run = db.prepare(`SELECT * FROM ads_sync_runs WHERE store_slug = 'adler-house' ORDER BY id DESC LIMIT 1`).get();
  assert.equal(run.status, 'error');
  assert.match(run.detail, /5957841942/, 'permission errors name the account');
  const account = db.prepare(`SELECT last_error FROM ads_accounts WHERE store_slug = 'adler-house'`).get();
  assert.match(account.last_error, /5957841942/);
  // Lock released: a mock run can start right after.
  const { run: next } = await syncStore(db, 'adler-house', { days: 1, fetchImpl: mockFetch });
  assert.equal(next.status, 'ok');
});
