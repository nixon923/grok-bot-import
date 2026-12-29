// R101 — Composio usage: once-a-day sync, one shared Refresh, combined Google queries.
// No network: every external source is an injected fake.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { mountMetricsSyncAdmin } from '../server/metrics/syncAdmin.js';
import { mountCommandCenter } from '../server/metrics/commandRoutes.js';
import { mountAttribution } from '../server/metrics/attributionRoutes.js';
import { dateRange } from '../server/metrics/storeDays.js';
import { refreshDailySnapshots, readSnapshots } from '../server/metrics/snapshots.js';
import {
  runDailyMetricsSync, dailySyncDue, markDailySync, maybeRunDailySync, vancouverClock,
} from '../server/metrics/syncJobs.js';

process.env.COMPOSIO_TRANSPORT = 'rest';

const NOW = '2026-12-17T20:00:00Z';

function tempDb() {
  return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r101-')) });
}
function setup() {
  const db = tempDb();
  const fx = db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, ?, ?, ?, ?, 'ecb', datetime('now'))`);
  for (const d of dateRange('2026-10-01', '2026-12-18')) {
    fx.run(d, 'CAD', 'USD', 0.71, d); fx.run(d, 'CAD', 'GBP', 0.55, d); fx.run(d, 'GBP', 'USD', 1.25, d);
  }
  const shop = db.prepare(`INSERT OR REPLACE INTO metrics_shop_daily
    (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at, schema_v, discounts, gross_sales_pre_discount,
     shop_gross, shop_refunds, shop_orders, refund_list_json, finalized, shop_provisional)
    VALUES (?, ?, 100, 110, 10, 2, 'shopifyql_final', '2026-12-10T00:00:00.000Z', 2, 20, 130, 30, 5, 1, '[]', 1, 0)`);
  for (const slug of ['adler-house', 'adler-bay']) {
    for (const d of dateRange('2026-11-25', '2026-12-17')) shop.run(slug, d);
    db.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, ads_time_zone, last_synced_through, enabled, created_at, updated_at)
      VALUES (?, 'google', '123', 'CAD', 'America/Vancouver', '2026-12-03', 1, datetime('now'), datetime('now'))`).run(slug);
    // One-time catch-ups already done (as in production).
    db.prepare(`INSERT OR REPLACE INTO metrics_sync_state (store_slug, job, status, detail, rows, ran_at) VALUES (?, 'google_entities_backfill', 'ok', '', 0, ?)`).run(slug, NOW);
  }
  return db;
}

/** Customer query: 10 CAD/day. Campaign query: two campaigns × 5 CAD/day (same total). */
function fakes() {
  const calls = { gaql: 0, queries: [], fetch: 0 };
  return {
    calls,
    deps: {
      nowIso: NOW,
      adsMock: false,
      fetchImpl: async () => { calls.fetch += 1; throw new Error('offline'); },
      searchGaql: async (q) => {
        calls.gaql += 1; calls.queries.push(q);
        const [, from, to] = q.match(/BETWEEN '(\d{4}-\d{2}-\d{2})' AND '(\d{4}-\d{2}-\d{2})'/);
        const days = dateRange(from, to);
        if (/conversion_action_category/.test(q)) return [];
        if (/FROM customer/.test(q)) return days.map((date) => ({ segments: { date }, metrics: { costMicros: 10_000_000, clicks: 6, impressions: 60 } }));
        const ids = ['1', '2'];
        return days.flatMap((date) => ids.map((id) => ({
          segments: { date }, campaign: { id, name: `C${id}` }, adGroup: { id: `g${id}`, name: `G${id}` },
          adGroupAd: { ad: { id: `a${id}`, name: `A${id}` } },
          metrics: { costMicros: 5_000_000, clicks: 3, impressions: 30 },
        })));
      },
      makeGraphql: () => async () => { throw new Error('no shopify in tests'); },
      loadDisputesForStore: async () => ({ list: [], count: 0, amounts_available: true }),
    },
  };
}

async function listen(mount) {
  const router = express.Router();
  router.use(express.json());
  mount(router);
  const app = express(); app.use('/api', router);
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return { server, base };
}

test('1 Refresh: all stores, 2 report calls + 1 budget read per store, same spend as the single customer query', async () => {
  const ref = setup();
  const r = fakes();
  await refreshDailySnapshots(ref, 'adler-house', { from: '2026-12-16', to: '2026-12-17', deps: r.deps, nowIso: NOW });
  const expected = readSnapshots(ref, 'adler-house', '2026-12-16', '2026-12-17');

  const db = setup();
  const { deps, calls } = fakes();
  let nowMs = Date.parse(NOW);
  const { server, base } = await listen((api) => mountMetricsSyncAdmin(api, db, { ...deps, nowMs: () => nowMs }));
  try {
    const post = () => fetch(`${base}/metrics/refresh?wait=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((x) => x.json());
    const first = await post();
    assert.equal(first.status, 'refreshed');
    // 2 stores × (campaign spend + campaign purchases + R113 current budgets + R107 hourly spend for the shop day;
    // Vancouver Ads is UTC−7 all year, so it differs from both LA and London)
    assert.equal(calls.gaql, 8);
    assert.ok(calls.queries.every((q) => /FROM campaign /.test(q) || /segments\.hour.*FROM customer/.test(q)));
    assert.equal(calls.queries.filter((q) => /segments\.hour/.test(q)).length, 2);
    const got = readSnapshots(db, 'adler-house', '2026-12-16', '2026-12-17');
    assert.deepEqual(got.map((x) => [x.date, x.google_spend, x.google_clicks, x.google_impressions]),
      expected.map((x) => [x.date, x.google_spend, x.google_clicks, x.google_impressions]));
    assert.ok(db.prepare("SELECT COUNT(*) n FROM metrics_google_entities_daily WHERE level = 'campaign' AND date = '2026-12-17'").get().n >= 2);

    nowMs += 30_000;
    const second = await post();
    assert.equal(second.status, 'cooldown');
    assert.equal(calls.gaql, 8);

    const st = await fetch(`${base}/metrics/refresh-status`).then((x) => x.json());
    assert.ok(st.synced_at);
    assert.equal(st.retry_after_sec, 30);
  } finally { server.close(); }
});

test('2 daily sync: 6 report calls (3 levels × spend + purchases) + 1 budget read per store, snapshots need no extra query', async () => {
  const db = setup();
  const { deps, calls } = fakes();
  const out = await runDailyMetricsSync(db, {
    nowIso: NOW, searchGaqlImpl: deps.searchGaql, fetchImpl: deps.fetchImpl, adsMock: false,
    snapshotDeps: { makeGraphql: deps.makeGraphql, loadDisputesForStore: deps.loadDisputesForStore },
  });
  assert.equal(out.length, 2);
  // 6 per store + R113: 1 current budgets + R107: 1 hourly shop-day spend + 1 change_event (budget log) per store
  assert.equal(calls.gaql, 18);
  assert.ok(!calls.queries.some((q) => /FROM customer/.test(q) && !/segments\.hour/.test(q)));
  assert.equal(calls.queries.filter((q) => /FROM change_event/.test(q)).length, 2);
  const rows = readSnapshots(db, 'adler-house', '2026-12-10', '2026-12-17');
  assert.equal(rows.length, 8); // today + last 7 days
  for (const level of ['campaign', 'adset', 'ad']) {
    assert.ok(db.prepare('SELECT COUNT(*) n FROM metrics_google_entities_daily WHERE level = ?').get(level).n > 0, level);
  }
});

test('3 daily schedule: once per Vancouver day, early morning only', async () => {
  const db = setup();
  // Vancouver is UTC−7 or UTC−8 depending on tzdata; these times hold for both.
  assert.equal(vancouverClock('2026-12-17T09:00:00Z').date, '2026-12-17');
  assert.ok(vancouverClock('2026-12-17T09:00:00Z').hour <= 2);
  assert.equal(dailySyncDue(db, '2026-12-17T09:00:00Z'), false); // 01–02 local
  assert.equal(dailySyncDue(db, '2026-12-17T13:00:00Z'), true); // 05–06 local
  markDailySync(db, '2026-12-17T13:00:00Z');
  assert.equal(dailySyncDue(db, '2026-12-17T20:00:00Z'), false);
  assert.equal(dailySyncDue(db, '2026-12-18T06:00:00Z'), false); // 22–23 Dec 17 local
  assert.equal(dailySyncDue(db, '2026-12-18T13:00:00Z'), true);

  const { deps, calls } = fakes();
  markDailySync(db, '2026-12-18T12:00:00Z');
  const res = await maybeRunDailySync(db, { nowIso: '2026-12-18T15:00:00Z', searchGaqlImpl: deps.searchGaql, fetchImpl: deps.fetchImpl, adsMock: false });
  assert.equal(res.status, 'not_due');
  assert.equal(calls.gaql, 0);
});

test('4 page loads, range and store changes never call Composio, Shopify or Meta', async () => {
  const db = setup();
  const { deps } = fakes();
  await runDailyMetricsSync(db, {
    nowIso: NOW, searchGaqlImpl: deps.searchGaql, fetchImpl: deps.fetchImpl, adsMock: false,
    snapshotDeps: { makeGraphql: deps.makeGraphql, loadDisputesForStore: deps.loadDisputesForStore },
  });
  const boom = { calls: 0 };
  const trap = () => { boom.calls += 1; throw new Error('external call from a page read'); };
  const readDeps = { nowIso: NOW, searchGaql: trap, searchGaqlImpl: trap, fetchImpl: trap, fxFetchImpl: trap, makeGraphql: trap };
  const { server, base } = await listen((api) => { mountCommandCenter(api, db, readDeps); mountAttribution(api, db, readDeps); });
  try {
    for (const qs of ['range=today', 'range=7d', 'range=mtd&stores=adler-house', 'range=yesterday&stores=adler-bay']) {
      const r = await fetch(`${base}/command/home?${qs}`);
      assert.equal(r.status, 200, qs);
    }
    for (const qs of ['range=today', 'range=7d&store=adler-house', 'range=mtd&store=adler-bay']) {
      const r = await fetch(`${base}/attribution/table?${qs}`);
      assert.equal(r.status, 200, qs);
    }
    assert.equal(boom.calls, 0);
  } finally { server.close(); }
});

test('5 scheduler source: no 15-minute or hourly metrics timers', () => {
  const src = fs.readFileSync(new URL('../server/metrics/syncJobs.js', import.meta.url), 'utf8');
  const sched = src.slice(src.indexOf('export function startMetricsSyncScheduler'));
  assert.ok(!/15 \* 60 \* 1000/.test(sched));
  assert.ok(!/60 \* 60 \* 1000/.test(sched));
  assert.ok(/maybeRunDailySync/.test(sched));
});

test('6 UI: one shared Refresh button; Attribution has a column picker and channel drill-down', () => {
  const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  const btn = read('src/RefreshButton.jsx');
  assert.ok(btn.includes("'/api/metrics/refresh'") && btn.includes('/api/metrics/refresh-status'));
  assert.ok(btn.includes('Synced'));
  assert.ok(btn.includes('60_000'));
  for (const f of ['src/CommandCenter.jsx', 'src/AttributionPage.jsx']) {
    const src = read(f);
    assert.ok(src.includes('<RefreshButton'), f);
    assert.ok(!src.includes("'/api/metrics/refresh'"), `${f} must not POST refresh itself`);
  }
  const at = read('src/AttributionPage.jsx');
  for (const s of ['at.cols', 'ColumnPicker', 'DEFAULT_COLS', 'platform_purchases', 'cost_atc', 'Campaign']) assert.ok(at.includes(s), s);
});
