// R92 — snapshots, penny-reconciling profit, shared spend, tz channels, refresh cooldown, widget + MCP.
// No network: every external source is an injected fake.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { mountMetrics } from '../server/metrics/routes.js';
import { mountCommandCenter } from '../server/metrics/commandRoutes.js';
import { mountMetricsSyncAdmin } from '../server/metrics/syncAdmin.js';
import { buildCommandSummary } from '../server/metrics/commandSummary.js';
import { buildAttributionTable } from '../server/metrics/attributionTable.js';
import { channelRollups } from '../server/metrics/channels.js';
import { dateRange } from '../server/metrics/storeDays.js';
import {
  refreshDailySnapshots, readSnapshots, sumSnapshotRows, buildWidgetPayload, fixedFeeInStoreCurrency, reconcile,
} from '../server/metrics/snapshots.js';
import { getStoreConfig } from '../server/pnl/config.js';
import { ensureTrueSchema } from '../server/pnl/true/schema.js';

process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;

const NOW = '2026-12-17T20:00:00Z';
const cents = (n) => Math.round(n * 100);
const r2 = (n) => Math.round(n * 100) / 100;

function tempDb() {
  return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r92-')) });
}

function seedShop(db, slug, from = '2026-11-25', to = '2026-12-17') {
  const ins = db.prepare(`INSERT OR REPLACE INTO metrics_shop_daily
    (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at, schema_v, discounts, gross_sales_pre_discount,
     shop_gross, shop_refunds, shop_orders, refund_list_json, finalized, shop_provisional)
    VALUES (?, ?, 100, 110, 10, 2, 'shopifyql_final', '2026-12-10T00:00:00.000Z', 2, 20, 130, 30, 5, 1, '[]', 1, 0)`);
  for (const d of dateRange(from, to)) ins.run(slug, d);
}
function seedFx(db) {
  const ins = db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, ?, ?, ?, ?, 'ecb', datetime('now'))`);
  for (const d of dateRange('2026-10-01', '2026-12-18')) {
    ins.run(d, 'CAD', 'USD', 0.71, d); ins.run(d, 'CAD', 'GBP', 0.55, d); ins.run(d, 'GBP', 'USD', 1.25, d);
  }
}
function seedAds(db, slug) {
  db.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, ads_time_zone, last_synced_through, enabled, created_at, updated_at)
    VALUES (?, 'google', '123', 'CAD', 'America/Vancouver', '2026-12-03', 1, datetime('now'), datetime('now'))`).run(slug);
}
function setup() {
  const db = tempDb();
  seedFx(db);
  for (const slug of ['adler-house', 'adler-bay']) { seedShop(db, slug); seedAds(db, slug); }
  return db;
}
function fakes() {
  const calls = { gaql: 0, graphql: 0, queries: [] };
  return {
    calls,
    deps: {
      nowIso: NOW,
      fetchImpl: async () => { throw new Error('offline'); },
      searchGaql: async (q) => {
        calls.gaql += 1; calls.queries.push(q);
        const [, from, to] = q.match(/BETWEEN '(\d{4}-\d{2}-\d{2})' AND '(\d{4}-\d{2}-\d{2})'/);
        return dateRange(from, to).map((date) => ({ segments: { date }, metrics: { costMicros: 10_000_000, clicks: 5, impressions: 50 } }));
      },
      makeGraphql: () => async () => { calls.graphql += 1; throw new Error('no shopify in tests'); },
      loadDisputesForStore: async () => ({ list: [], count: 0, amounts_available: true }),
    },
  };
}

test('1 snapshot rows reconcile to the penny (native and USD) incl. Shop App + discounts', async () => {
  const db = setup();
  const { deps } = fakes();
  await refreshDailySnapshots(db, 'adler-house', { from: '2026-12-01', to: '2026-12-17', deps, nowIso: NOW });
  const rows = readSnapshots(db, 'adler-house', '2026-12-01', '2026-12-17');
  assert.equal(rows.length, 17);
  const r = rows[5];
  assert.equal(r.gross_sales, 160); // 110 post-discount + 20 discounts + 30 Shop App
  assert.equal(r.discounts, 20);
  assert.equal(r.refunds, 15); // 10 online + 5 Shop App
  assert.equal(r.net_revenue, 125);
  assert.equal(r.orders, 3); assert.equal(r.online_orders, 2); assert.equal(r.shop_app_orders, 1);
  for (const x of rows) {
    assert.equal(cents(x.gross_sales) - cents(x.discounts) - cents(x.refunds) - cents(x.chargebacks), cents(x.net_revenue));
    assert.equal(
      cents(x.net_revenue) - cents(x.cogs) - cents(x.payment_fees) - cents(x.google_spend) - cents(x.meta_spend) - cents(x.mb_fee) - cents(x.chargeback_fees),
      cents(x.net_profit),
    );
  }
  // Aggregated native + USD (Adler Bay GBP → USD) also add up with zero drift.
  await refreshDailySnapshots(db, 'adler-bay', { from: '2026-12-01', to: '2026-12-17', deps, nowIso: NOW });
  const bay = readSnapshots(db, 'adler-bay', '2026-12-01', '2026-12-17');
  for (const b of [sumSnapshotRows(rows), sumSnapshotRows(bay), sumSnapshotRows(bay, { useUsd: true })]) {
    assert.equal(cents(b.gross) - cents(b.discounts) - cents(b.refunds) - cents(b.chargebacks), cents(b.revenue_net));
    assert.equal(
      cents(b.revenue_net) - cents(b.cogs) - cents(b.fees) - cents(b.google_spend) - cents(b.meta_spend) - cents(b.mb_fee) - cents(b.chargeback_fees),
      cents(b.profit),
    );
  }
  assert.equal(reconcile({ gross_sales: 0.1 + 0.2, discounts: 0 }).gross_sales, 0.3);
});

test('2 GBP converts the $0.21 fixed fee; real COGS flips cogs_is_estimate', async () => {
  assert.equal(fixedFeeInStoreCurrency(0.21, 'USD', 1), 0.21);
  assert.equal(r2(fixedFeeInStoreCurrency(0.21, 'GBP', 1.25)), 0.17);
  assert.equal(r2(fixedFeeInStoreCurrency(0.21, 'GBP', null)), 0.17); // 0.79 fallback

  const db = setup();
  const { deps } = fakes();
  await refreshDailySnapshots(db, 'adler-bay', { from: '2026-12-15', to: '2026-12-16', deps, nowIso: NOW });
  const cfg = getStoreConfig('adler-bay', db);
  const row = readSnapshots(db, 'adler-bay', '2026-12-16', '2026-12-16')[0];
  assert.equal(row.currency, 'GBP');
  assert.equal(row.usd_fx_rate, 1.25);
  const expected = r2(row.net_revenue * (cfg.feePct ?? 0.035) + row.orders * (0.21 / 1.25) + row.gross_sales * (cfg.payoutFxFeePct ?? 0));
  assert.ok(Math.abs(row.payment_fees - expected) <= 0.011, `${row.payment_fees} vs ${expected}`);
  const flat = r2(row.net_revenue * (cfg.feePct ?? 0.035) + row.orders * 0.21 + row.gross_sales * (cfg.payoutFxFeePct ?? 0));
  assert.notEqual(row.payment_fees, flat); // never £0.21 per order
  assert.equal(row.cogs_is_estimate, 1);
  assert.equal(row.fees_is_estimate, 1);

  // True P&L runs are per Shopify day, so they only replace days with the same hours: Store
  // time here, or the shared clock when it has the shop's hours.
  ensureTrueSchema(db);
  db.prepare(`INSERT INTO pnl_true_runs (store, date, mode, status, row_json) VALUES ('adler-bay', '2026-12-16', 'live', 'ok', ?)`)
    .run(JSON.stringify({ netCogs: 41.5, spFees: 6.25 }));
  await refreshDailySnapshots(db, 'adler-bay', { from: '2026-12-15', to: '2026-12-16', deps, nowIso: NOW });
  const real = readSnapshots(db, 'adler-bay', '2026-12-16', '2026-12-16', 'store')[0];
  assert.equal(readSnapshots(db, 'adler-bay', '2026-12-16', '2026-12-16')[0].cogs_is_estimate, 1);
  assert.equal(real.cogs, 41.5); assert.equal(real.cogs_is_estimate, 0);
  assert.equal(real.payment_fees, 6.25); assert.equal(real.fees_is_estimate, 0);
  const est = readSnapshots(db, 'adler-bay', '2026-12-15', '2026-12-15', 'store')[0];
  assert.equal(est.cogs_is_estimate, 1);
  const summary = await buildCommandSummary(db, { range: 'yesterday', stores: 'adler-bay', clock: 'store' }, { nowIso: NOW });
  assert.equal(summary.stores[0].totals.native.cogs_is_estimate, false);
});

test('3 one GAQL query per store; summary endpoint makes zero external calls', async () => {
  const db = setup();
  const { deps, calls } = fakes();
  for (const slug of ['adler-house', 'adler-bay']) {
    const before = calls.gaql;
    await refreshDailySnapshots(db, slug, { from: '2026-12-10', to: '2026-12-17', deps, nowIso: NOW });
    assert.equal(calls.gaql - before, 1, `${slug} must use exactly one GAQL query`);
  }
  assert.ok(calls.queries.every((q) => /FROM customer/.test(q) && !/conversion/.test(q)));

  const gaqlBefore = calls.gaql; const gqlBefore = calls.graphql;
  const router = express.Router();
  mountCommandCenter(router, db, { ...deps, searchGaql: deps.searchGaql, makeGraphql: deps.makeGraphql });
  const app = express(); app.use('/api', router);
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  try {
    for (const q of ['range=mtd', 'range=7d&nocache=1', 'range=today&stores=adler-bay', 'from=2026-12-01&to=2026-12-05']) {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/command/summary?${q}`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.synced_at, 'synced_at comes from the snapshot table');
    }
  } finally { server.close(); }
  assert.equal(calls.gaql, gaqlBefore); assert.equal(calls.graphql, gqlBefore);
});

test('3b a brand-new store reports snapshot_pending with synced_at null', async () => {
  const db = tempDb();
  const s = await buildCommandSummary(db, { range: 'today', stores: 'adler-house' }, { nowIso: NOW });
  assert.equal(s.synced_at, null);
  assert.ok(s.warnings.includes('adler-house:snapshot_pending'));
  assert.equal(s.stores[0].totals.native.orders, 0);
});

test('4 channels bucket by store timezone (not UTC)', async () => {
  const db = setup();
  const ins = db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, value, last_paid_channel, last_click_channel) VALUES ('adler-house', ?, ?, ?, 'google', 'google')`);
  ins.run('late', Date.parse('2026-12-17T03:58:07Z'), 50); // 7:58 PM PT on Dec 16
  ins.run('noon', Date.parse('2026-12-17T20:00:00Z'), 60); // Dec 17 PT
  ins.run('old', Date.parse('2026-12-05T18:00:00Z'), 70);
  const tz = 'America/Los_Angeles';
  assert.equal(channelRollups(db, 'adler-house', '2026-12-17', '2026-12-17', tz).last_paid_click.google.orders, 1);
  assert.equal(channelRollups(db, 'adler-house', '2026-12-16', '2026-12-16', tz).last_paid_click.google.orders, 1);
  const q = (range) => buildCommandSummary(db, { range, stores: 'adler-house' }, { nowIso: NOW }).then((s) => s.stores[0].channels.google.orders);
  assert.equal(await q('today'), 1);
  assert.equal(await q('yesterday'), 1);
  assert.equal(await q('7d'), 2);
  assert.equal(await q('mtd'), 3);
});

test('5 Attribution spend equals Command Center spend; coverage warning', async () => {
  const db = setup();
  const { deps } = fakes();
  await refreshDailySnapshots(db, 'adler-house', { from: '2026-12-01', to: '2026-12-17', deps, nowIso: NOW });
  // Entity rows exist only for Dec 10-17 (the pre-fix gap was Dec 1-10).
  const ent = db.prepare(`INSERT INTO metrics_google_entities_daily (store_slug, date, level, entity_id, name, spend, currency, spend_store, store_currency, clicks, updated_at)
    VALUES ('adler-house', ?, 'campaign', '111', 'Brand', 10, 'CAD', 7.1, 'USD', 5, '')`);
  for (const d of dateRange('2026-12-10', '2026-12-17')) ent.run(d);
  db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, value, last_paid_channel, last_click_channel) VALUES ('adler-house', 'o1', ?, 80, 'google', 'google')`)
    .run(Date.parse('2026-12-10T18:00:00Z'));

  const cc = await buildCommandSummary(db, { range: 'mtd', stores: 'adler-house' }, { nowIso: NOW });
  const at = await buildAttributionTable(db, { range: 'mtd', store: 'adler-house' }, { nowIso: NOW });
  const ccSpend = cc.stores[0].totals.native.google_spend;
  assert.equal(ccSpend, 120.7);
  assert.equal(at.totals.spend, ccSpend);
  const google = at.rows.find((r) => r.channel === 'google');
  assert.equal(google.spend, ccSpend);
  const un = google.children.find((c) => c.name === '(unallocated spend)');
  assert.equal(un.spend, r2(ccSpend - 8 * 7.1));
  assert.equal(at.synced_at, cc.synced_at);
  assert.match(at.coverage_warning, /Tracked orders start 2026-12-10/);

  const later = await buildAttributionTable(db, { from: '2026-12-11', to: '2026-12-17', store: 'adler-house' }, { nowIso: NOW });
  assert.equal(later.coverage_warning, null);
});

test('6 POST /api/metrics/refresh has a 60 s cooldown', async () => {
  const db = setup();
  const { deps, calls } = fakes();
  let nowMs = Date.parse(NOW);
  const router = express.Router();
  router.use(express.json());
  mountMetricsSyncAdmin(router, db, { ...deps, nowMs: () => nowMs });
  const app = express(); app.use('/api', router);
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const post = (qs = '') => fetch(`http://127.0.0.1:${server.address().port}/api/metrics/refresh${qs}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const first = await post('?wait=1');
    assert.equal(first.status, 200);
    assert.equal(first.body.status, 'refreshed');
    assert.ok(first.body.synced_at);
    const after = calls.gaql;
    assert.equal(after, 2); // one query per store
    nowMs += 20_000;
    const second = await post();
    assert.equal(second.body.status, 'cooldown');
    assert.equal(second.body.retry_after_sec, 40);
    assert.equal(calls.gaql, after);
    nowMs += 41_000;
    const third = await post('?wait=1');
    assert.equal(third.body.status, 'refreshed');
    assert.equal(calls.gaql, after + 2);
  } finally { server.close(); }
});

test('7 widget endpoint (auth, size, shape) and the MCP tool read the same DB numbers', async () => {
  const db = setup();
  const { deps, calls } = fakes();
  for (const slug of ['adler-house', 'adler-bay']) await refreshDailySnapshots(db, slug, { from: '2026-11-25', to: '2026-12-17', deps, nowIso: NOW });
  const before = { ...calls };
  process.env.METRICS_API_TOKEN = 'widget-test-token';
  process.env.MCP_TOKEN = 'm'.repeat(40);
  process.env.ADMIN_PASSWORD = 'secret-admin';
  const app = express();
  mountMetrics(app, db, { nowIso: NOW });
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/metrics/v1/widget`)).status, 401);
    assert.equal((await fetch(`${base}/metrics/v1/widget`, { headers: { authorization: 'Bearer nope' } })).status, 401);
    const ok = await fetch(`${base}/metrics/v1/widget`, { headers: { authorization: 'Bearer widget-test-token' } });
    assert.equal(ok.status, 200);
    const text = await ok.text();
    assert.ok(Buffer.byteLength(text) < 2048, `${Buffer.byteLength(text)} bytes`);
    const body = JSON.parse(text);
    assert.ok(body.synced_at && body.today && body.mtd && Array.isArray(body.stores));
    assert.equal(body.currency, 'USD');
    assert.equal(body.stores.length, 2);
    assert.deepEqual(body, buildWidgetPayload(db, { nowIso: NOW }));
    // MTD = Dec 1-17 on both stores; spot-check the reconciliation: net profit is not NaN and orders add up.
    assert.equal(body.mtd.orders, body.stores.reduce((s, x) => s + x.mtd.orders, 0));
    const active = await (await fetch(`${base}/metrics/v1/widget?active_only=1`, { headers: { authorization: 'Bearer widget-test-token' } })).json();
    assert.ok(active.stores.length <= body.stores.length);
  } finally { server.close(); }

  // MCP tool: same numbers, no external calls.
  const mcpApp = createApp(db);
  const mcpServer = await new Promise((ok) => { const s = mcpApp.listen(0, '127.0.0.1', () => ok(s)); });
  try {
    const rpc = async (name, args) => {
      const r = await fetch(`http://127.0.0.1:${mcpServer.address().port}/mcp/${process.env.MCP_TOKEN}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const t = await r.text();
      const line = t.split('\n').find((l) => l.startsWith('data:'));
      return JSON.parse(line ? line.slice(5) : t).result;
    };
    const w = await rpc('command_center_snapshot', {});
    assert.ok(!w.isError);
    const widget = JSON.parse(w.content[0].text);
    const expected = buildWidgetPayload(db, {});
    assert.deepEqual(widget.mtd, expected.mtd);
    assert.deepEqual(widget.stores.map((s) => s.slug), ['adler-house', 'adler-bay']);
    const one = JSON.parse((await rpc('command_center_snapshot', { store: 'adler-bay', range: 'mtd' })).content[0].text);
    assert.equal(one.range, 'mtd');
    assert.deepEqual(one.stores.map((s) => s.slug), ['adler-bay']);
    // tools/list advertises it as read-only, non-destructive.
    const lr = await fetch(`http://127.0.0.1:${mcpServer.address().port}/mcp/${process.env.MCP_TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    const lt = await lr.text();
    const ll = lt.split('\n').find((l) => l.startsWith('data:'));
    const tools = JSON.parse(ll ? ll.slice(5) : lt).result.tools;
    const cc = tools.find((t) => t.name === 'command_center_snapshot');
    assert.equal(cc.annotations.readOnlyHint, true);
    assert.equal(cc.annotations.destructiveHint, false);
    assert.ok(cc.inputSchema.properties.range, 'input schema kept');
  } finally { mcpServer.close(); }
  assert.equal(calls.gaql, before.gaql); assert.equal(calls.graphql, before.graphql);
});
