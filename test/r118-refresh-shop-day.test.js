// R118 — the shared Refresh also pulls Performance (yesterday + today). Google spend is on
// the reporting day (the Ads account's, Vancouver); the shop's own day is Store time only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { mockFetch } from '../server/ads/mock.js';
import { syncStore, yesterdayIn, todayIn, lastFullSyncThrough } from '../server/ads/sync.js';
import { mountMetricsSyncAdmin } from '../server/metrics/syncAdmin.js';
import { dateRange } from '../server/metrics/storeDays.js';
import { refreshDailySnapshots, readSnapshots } from '../server/metrics/snapshots.js';

process.env.COMPOSIO_TRANSPORT = 'rest';
const NOW = '2026-12-17T20:00:00Z';

function tempDb() {
  return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r118-')) });
}

function setup() {
  const db = tempDb();
  const fx = db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, ?, ?, ?, ?, 'ecb', datetime('now'))`);
  for (const d of dateRange('2026-11-01', '2026-12-18')) {
    fx.run(d, 'CAD', 'USD', 0.71, d); fx.run(d, 'CAD', 'GBP', 0.55, d); fx.run(d, 'GBP', 'USD', 1.25, d);
  }
  db.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, ads_time_zone, last_synced_through, enabled, created_at, updated_at)
    VALUES ('adler-bay', 'google', '123', 'CAD', 'America/Vancouver', '2026-12-16', 1, datetime('now'), datetime('now'))`).run();
  return db;
}

const deps = {
  adsMock: false,
  fetchImpl: async () => { throw new Error('offline'); },
  // Ads-day spend: 10 CAD a day.
  searchGaql: async (q) => {
    const [, from, to] = q.match(/BETWEEN '(\d{4}-\d{2}-\d{2})' AND '(\d{4}-\d{2}-\d{2})'/);
    if (/conversion_action_category/.test(q)) return [];
    return dateRange(from, to).map((date) => ({ segments: { date }, metrics: { costMicros: 10_000_000, clicks: 6, impressions: 60 } }));
  },
  makeGraphql: () => async () => { throw new Error('no shopify in tests'); },
  loadDisputesForStore: async () => ({ list: [], count: 0, amounts_available: true }),
};

test('snapshot Google spend is on the reporting day; the shop-day spend is used only in Store time', async () => {
  const db = setup();
  // London 17 Dec started 7 hours before Google's 17 Dec: 4 CAD so far in the shop's day.
  db.prepare(`INSERT INTO pnl_ads_shopday (store_slug, channel, date, spend_ads, clicks, ads_currency, complete, synced_at)
    VALUES ('adler-bay', 'google', '2026-12-17', 4, 3, 'CAD', 1, ?)`).run(NOW);
  await refreshDailySnapshots(db, 'adler-bay', { from: '2026-12-16', to: '2026-12-17', deps, nowIso: NOW });
  const [d16, d17] = readSnapshots(db, 'adler-bay', '2026-12-16', '2026-12-17');
  assert.equal(d16.google_spend, 5.5, '10 CAD × 0.55');
  assert.equal(d17.google_spend, 5.5, 'the same clock as the sales, never the shop-day 4 CAD');
  assert.equal(d17.google_clicks, 6);
  const [own] = readSnapshots(db, 'adler-bay', '2026-12-17', '2026-12-17', 'store');
  assert.equal(own.google_spend, 2.2, 'Store time: 4 CAD × 0.55');
  assert.equal(own.google_clicks, 3);
  assert.equal(d17.google_spend_ads, 10, 'Ads-day spend unchanged (Attribution reconciles against it)');
});

test('syncStore includeToday pulls today but marks only yesterday as complete', async () => {
  process.env.ADS_MOCK = '1';
  try {
    const db = tempDb();
    await syncStore(db, 'adler-house', { days: 2, fetchImpl: mockFetch });
    const { run } = await syncStore(db, 'adler-house', { days: 2, includeToday: true, kind: 'refresh', fetchImpl: mockFetch });
    assert.equal(run.status, 'ok');
    const tz = db.prepare(`SELECT ads_time_zone FROM ads_accounts WHERE store_slug = 'adler-house'`).get().ads_time_zone;
    const max = db.prepare(`SELECT MAX(date) m FROM ads_daily WHERE store_slug = 'adler-house'`).get().m;
    assert.equal(max, todayIn(tz));
    const acct = db.prepare(`SELECT last_synced_through FROM ads_accounts WHERE store_slug = 'adler-house'`).get();
    assert.equal(acct.last_synced_through, yesterdayIn(tz));
    // A Refresh never counts as the 7-day re-pull.
    assert.equal(lastFullSyncThrough(db, 'adler-house'), yesterdayIn(tz));
    db.prepare(`DELETE FROM ads_sync_runs WHERE kind != 'refresh'`).run();
    assert.equal(lastFullSyncThrough(db, 'adler-house'), '');
  } finally { delete process.env.ADS_MOCK; }
});

test('Refresh waits for the Performance pull (yesterday + today) for every connected store', async () => {
  const db = setup();
  const calls = [];
  const productSync = async (_db, slug, opts) => { await new Promise((r) => setTimeout(r, 20)); calls.push({ slug, ...opts }); return { run: { status: 'ok' } }; };
  const router = express.Router();
  router.use(express.json());
  mountMetricsSyncAdmin(router, db, { ...deps, nowIso: NOW, productSync, snapshotDeps: { makeGraphql: deps.makeGraphql } });
  const app = express(); app.use('/api', router);
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/metrics/refresh?wait=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((x) => x.json());
    assert.equal(res.status, 'refreshed');
    const slugs = db.prepare(`SELECT store_slug FROM ads_accounts WHERE enabled = 1 AND channel = 'google' AND customer_id != '' ORDER BY store_slug`).all().map((r) => r.store_slug);
    assert.ok(slugs.includes('adler-bay'));
    assert.deepEqual(calls.map((c) => c.slug).sort(), slugs);
    assert.ok(calls.every((c) => c.days === 2 && c.includeToday === true && c.kind === 'refresh'));
    assert.deepEqual(res.products.map((p) => p.status), slugs.map(() => 'ok'), 'answered only after every pull finished');
  } finally { server.close(); }
});

test('Refresh without wait answers at once; refresh-status says when it is done', async () => {
  const db = setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  const productSync = async () => { await gate; return { run: { status: 'ok' } }; };
  const router = express.Router();
  router.use(express.json());
  mountMetricsSyncAdmin(router, db, { ...deps, nowIso: NOW, productSync, snapshotDeps: { makeGraphql: deps.makeGraphql } });
  const app = express(); app.use('/api', router);
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const start = await fetch(`${base}/metrics/refresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(start.status, 202);
    const { refresh_id: id } = await start.json();
    let st = await fetch(`${base}/metrics/refresh-status`).then((x) => x.json());
    assert.equal(st.refresh.id, id);
    assert.equal(st.refresh.running, true);
    release();
    for (let i = 0; i < 50 && st.refresh.running; i++) {
      await new Promise((r) => setTimeout(r, 20));
      st = await fetch(`${base}/metrics/refresh-status`).then((x) => x.json());
    }
    assert.equal(st.refresh.running, false);
    assert.equal(st.refresh.status, 'done');
    assert.ok(st.refresh.finished_at);
  } finally { server.close(); }
});
