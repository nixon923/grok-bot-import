// R79 Command Center — shared engine, Meta in profit, summary endpoint. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { mountMetrics } from '../server/metrics/routes.js';
import { buildStoreDays, dateRange } from '../server/metrics/storeDays.js';
import { loadServerMeta } from '../server/metrics/channels.js';
import { buildCommandSummary, resolveRange, toLite, sumLite } from '../server/metrics/commandSummary.js';
import { mountCommandCenter } from '../server/metrics/commandRoutes.js';
import { getStoreConfig } from '../server/pnl/config.js';

process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;

const NOW = '2026-12-10T20:00:00Z';
const HOUSE = getStoreConfig('adler-house');

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r79-'));
  return openDatabase({ dataDir: dir });
}

function seedV2(db, slug, date, { online_net = 100, returns = 0, orders = 2 } = {}) {
  db.prepare(`INSERT OR REPLACE INTO metrics_shop_daily
    (store_slug, date, online_net, online_gross, returns, orders, source, fetched_at, schema_v, discounts, shop_refunds, shop_orders, refund_list_json, finalized, shop_provisional)
    VALUES (?, ?, ?, ?, ?, ?, 'shopifyql_final', '2026-12-10T00:00:00.000Z', 2, NULL, NULL, NULL, '[]', 1, 0)`)
    .run(slug, date, online_net, online_net + returns, returns, orders);
}
function seedShop(db, slug, from = '2026-10-20', to = '2026-12-10', opts) {
  for (const d of dateRange(from, to)) seedV2(db, slug, d, opts);
}
function seedFx(db, from = '2026-10-01', to = '2026-12-10', { cadUsd = 0.71, cadGbp = 0.55, gbpUsd = 1.25 } = {}) {
  const ins = db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, ?, ?, ?, ?, 'ecb', datetime('now'))`);
  for (const d of dateRange(from, to)) {
    ins.run(d, 'CAD', 'USD', cadUsd, d); ins.run(d, 'CAD', 'GBP', cadGbp, d); ins.run(d, 'GBP', 'USD', gbpUsd, d);
  }
}
function seedAds(db, slug) {
  db.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, ads_time_zone, last_synced_through, enabled, created_at, updated_at)
    VALUES (?, 'google', '123', 'CAD', 'America/Vancouver', '2026-12-03', 1, datetime('now'), datetime('now'))`).run(slug);
}
function seedMeta(db, slug, date, spend_store, extra = {}) {
  db.prepare(`INSERT OR REPLACE INTO metrics_meta_spend_daily (store_slug, date, spend, currency, clicks, impressions, fetched_at, spend_store, store_currency, fx_rate)
    VALUES (?, ?, ?, ?, 0, 0, '', ?, ?, NULL)`).run(slug, date, extra.spend ?? spend_store ?? 0, extra.currency ?? 'USD', spend_store, extra.store_currency ?? 'USD');
}
function seedAttr(db, slug, orderId, ts, value, paid = 'meta') {
  db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, value, last_paid_channel, last_click_channel) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(slug, orderId, ts, value, paid, paid);
}
function seedRefund(db, slug, orderId, at, amount) {
  db.prepare(`INSERT INTO tracking_refund_log (store_slug, order_id, refund_id, refunded_at, amount) VALUES (?, ?, ?, ?, ?)`)
    .run(slug, orderId, `r-${orderId}-${at}`, at, amount);
}
function seedGoogleConv(db, slug, orderId, iso, value) {
  db.prepare(`INSERT INTO tracking_upload_queue (store_slug, event_type, value, currency, click_id, click_id_type, click_source, status, order_id, order_created_at, conversion_time, created_at, updated_at)
    VALUES (?, 'conversion', ?, 'USD', 'gclid1', 'gclid', 'google', 'uploaded', ?, ?, ?, datetime('now'), datetime('now'))`).run(slug, value, orderId, iso, iso);
}
const fakeGaql = (spendCad = 10, skip = new Set()) => async (_a, from, to) => {
  const spendByDay = new Map();
  for (const d of dateRange(from, to)) if (!skip.has(d)) spendByDay.set(d, { spend_cad: spendCad, clicks: 10, impressions: 100 });
  return { spendByDay, purchasesByDay: new Map(), purchasesByPurchaseDateByDay: null, warnings: [], queryCount: 1 };
};
// R92: Command Center serves from metrics_daily_snapshot unless a legacy test injects buildStoreDays.
const baseDeps = (over = {}) => ({
  buildStoreDays,
  nowIso: NOW,
  fetchImpl: async () => { throw new Error('offline'); },
  fetchGaql: fakeGaql(),
  loadDisputesForStore: async () => ({ list: [], count: 0, amounts_available: true }),
  ...over,
});
function setup() {
  const db = tempDb();
  seedFx(db);
  seedShop(db, 'adler-house'); seedShop(db, 'adler-bay');
  seedAds(db, 'adler-house'); seedAds(db, 'adler-bay');
  return db;
}
const day = (r, date) => r.days.find((d) => d.date === date);
const run = (db, opts = {}) => buildStoreDays(db, HOUSE, { from: '2026-12-08', to: '2026-12-09', nowIso: NOW, deps: baseDeps(), ...opts });

test('1 parity: no Meta → profit unchanged and /metrics/v1 totals match hand calc', async () => {
  const db = setup();
  const r = await run(db);
  const d = day(r, '2026-12-09');
  // 100 - 33 - (3.5 + 0 + 1.5) - 7.1 - 0.71 = 54.19
  assert.equal(d.spend_store, 7.1);
  assert.equal(d.cogs_est, 33);
  assert.equal(d.profit_est, 54.19);
  assert.equal(d.meta_spend_store, 0);
  assert.equal(d.ad_cost_store, 7.1);
  assert.equal(d.server_roas, null);
  process.env.METRICS_API_TOKEN = 't0k';
  const app = express(); mountMetrics(app, db, baseDeps());
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/metrics/v1/adler-house?from=2026-12-08&to=2026-12-09`, { headers: { Authorization: 'Bearer t0k' } });
  const body = await res.json();
  server.close();
  assert.equal(res.status, 200);
  assert.equal(body.totals.sums.profit_est, 108.38);
});

test('2 Meta spend reduces profit by exactly spend; mb_fee unchanged; missing FX warns', async () => {
  const db = setup();
  const without = day(await run(db), '2026-12-09');
  seedMeta(db, 'adler-house', '2026-12-09', 20);
  const r = await run(db, { nocache: true });
  const d = day(r, '2026-12-09');
  assert.equal(d.meta_spend_store, 20);
  assert.equal(d.ad_cost_store, 27.1);
  assert.equal(d.profit_est, Math.round((without.profit_est - 20) * 100) / 100);
  assert.equal(d.mb_fee, without.mb_fee);
  const db2 = setup();
  db2.prepare(`INSERT INTO metrics_meta_spend_daily (store_slug, date, spend, currency, fetched_at, spend_store, store_currency) VALUES ('adler-house','2026-12-09',50,'CAD','',NULL,'USD')`).run();
  const r2 = await run(db2);
  assert.equal(day(r2, '2026-12-09').meta_spend_store, 0);
  assert.ok(r2.warnings.includes('meta_fx_missing'));
});

test('3 cogsResolver seam', async () => {
  const db = setup();
  const r = await run(db, { cogsResolver: () => ({ amount: 40, source: 'supplier_invoice' }) });
  const d = day(r, '2026-12-09');
  assert.equal(d.cogs_est, 40);
  assert.equal(d.cogs_source, 'supplier_invoice');
  assert.equal(d.profit_est, 47.19);
  assert.equal(day(await run(db), '2026-12-09').cogs_source, 'estimate_pct');
});

test('4 zeroFillAds', async () => {
  const db = setup();
  const deps = baseDeps({ fetchGaql: fakeGaql(10, new Set(['2026-12-09'])) });
  const on = day(await run(db, { deps, zeroFillAds: true }), '2026-12-09');
  assert.equal(on.spend_store, 0);
  assert.notEqual(on.profit_est, null);
  const off = day(await run(db, { deps, zeroFillAds: false, nocache: true }), '2026-12-09');
  assert.equal(off.spend_store, null);
  assert.equal(off.profit_est, null);
});

test('5 loadServerMeta', () => {
  const db = tempDb();
  const tz = 'America/Los_Angeles';
  // 2026-12-09 23:30 PST = 2026-12-10T07:30Z → bucket 12-09
  seedAttr(db, 's', 'a', Date.parse('2026-12-10T07:30:00Z'), 60);
  seedAttr(db, 's', 'b', Date.parse('2026-12-09T18:00:00Z'), 40);
  seedAttr(db, 's', 'c', Date.parse('2026-12-09T18:00:00Z'), 999, 'google');
  seedRefund(db, 's', 'a', '2026-12-10T18:00:00Z', 15);
  seedRefund(db, 's', 'c', '2026-12-10T18:00:00Z', 500);
  const m = loadServerMeta(db, 's', '2026-12-08', '2026-12-10', tz);
  assert.deepEqual(m.get('2026-12-09'), { orders: 2, value: 100, refunds: 0, net_value: 100 });
  assert.equal(m.get('2026-12-10').refunds, 15);
  assert.equal(m.get('2026-12-10').net_value, -15);
});

test('6 momentum ROAS Today/3d/7d; Google unavailable → null; zero spend → null', async () => {
  const db = setup();
  seedMeta(db, 'adler-house', '2026-12-10', 100);
  seedAttr(db, 'adler-house', 'm1', Date.parse('2026-12-10T10:00:00Z'), 300);
  seedMeta(db, 'adler-house', '2026-12-08', 50);
  seedAttr(db, 'adler-house', 'm2', Date.parse('2026-12-08T10:00:00Z'), 100);
  seedGoogleConv(db, 'adler-house', 'g1', '2026-12-10T10:00:00Z', 142);
  const s = await buildCommandSummary(db, { range: 'today', stores: 'adler-house', nocache: '1' }, baseDeps({ fetchGaql: fakeGaql(100) }));
  const m = s.stores[0].momentum.native;
  assert.equal(m.meta.d1.roas, 3);
  assert.equal(m.meta.d3.roas, Math.round((400 / 150) * 10000) / 10000);
  assert.equal(m.google.d1.roas, 2); // 142 / (100 CAD × 0.71)
  assert.equal(m.google.d3.roas, Math.round((142 / 213) * 10000) / 10000);
  // zero Meta spend → null
  const bay = await buildCommandSummary(db, { range: 'today', stores: 'adler-bay', nocache: '1' }, baseDeps());
  assert.equal(bay.stores[0].momentum.native.meta.d1.roas, null);
  // Google unavailable (ads currency mismatch) → Google null, Meta unaffected
  const db2 = tempDb(); seedFx(db2); seedShop(db2, 'adler-house');
  db2.prepare("INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, ads_time_zone, last_synced_through, enabled, created_at, updated_at) VALUES ('adler-house','google','1','USD','America/Vancouver','2026-12-03',1,datetime('now'),datetime('now'))").run();
  seedMeta(db2, 'adler-house', '2026-12-10', 100);
  seedAttr(db2, 'adler-house', 'm1', Date.parse('2026-12-10T10:00:00Z'), 300);
  const s2 = await buildCommandSummary(db2, { range: 'today', stores: 'adler-house' }, baseDeps());
  assert.deepEqual(s2.stores[0].momentum.native.google, { d1: null, d3: null, d7: null });
  assert.equal(s2.stores[0].momentum.native.meta.d1.roas, 3);
  assert.equal(s2.stores[0].ad_status.google, 'unavailable');
});

test('7 USD rollup per-day rates, ratios from sums', async () => {
  const db = setup();
  db.prepare("UPDATE fx_daily SET rate = 1.5 WHERE base='GBP' AND quote='USD' AND date = '2026-12-09'").run();
  seedV2(db, 'adler-bay', '2026-12-09', { online_net: 200, orders: 4 });
  seedV2(db, 'adler-house', '2026-12-09', { online_net: 100, orders: 2 });
  seedV2(db, 'adler-house', '2026-12-10', { online_net: 100, orders: 2 });
  seedV2(db, 'adler-bay', '2026-12-10', { online_net: 100, orders: 1 });
  const s = await buildCommandSummary(db, { from: '2026-12-09', to: '2026-12-10', nocache: '1' }, baseDeps());
  const bay = s.stores.find((x) => x.slug === 'adler-bay');
  assert.equal(bay.totals.usd.revenue_net, 200 * 1.5 + 100 * 1.25);
  assert.equal(s.all.totals.revenue_net, 200 + 425);
  assert.equal(s.all.totals.orders, 2 + 2 + 4 + 1);
  assert.equal(s.all.totals.aov, Math.round((625 / 9) * 100) / 100);
  const t = s.all.totals;
  assert.equal(t.margin_pct, Math.round((t.profit / t.revenue_net) * 10000) / 10000);
  assert.equal(s.all.currency, 'USD');
});

test('8 presets + custom + invalid', async () => {
  assert.deepEqual(resolveRange('today', null, null, '2026-12-10'), { from: '2026-12-10', to: '2026-12-10' });
  assert.deepEqual(resolveRange('yesterday', null, null, '2026-12-10'), { from: '2026-12-09', to: '2026-12-09' });
  assert.deepEqual(resolveRange('3d', null, null, '2026-12-10'), { from: '2026-12-08', to: '2026-12-10' });
  assert.deepEqual(resolveRange('7d', null, null, '2026-12-10'), { from: '2026-12-04', to: '2026-12-10' });
  assert.deepEqual(resolveRange('14d', null, null, '2026-12-10'), { from: '2026-11-27', to: '2026-12-10' });
  assert.deepEqual(resolveRange('30d', null, null, '2026-12-10'), { from: '2026-11-11', to: '2026-12-10' });
  assert.deepEqual(resolveRange('mtd', null, null, '2026-12-10'), { from: '2026-12-01', to: '2026-12-10' });
  assert.deepEqual(resolveRange('mtd', null, null, '2026-12-01'), { from: '2026-12-01', to: '2026-12-01' });
  const db = setup();
  const router = express.Router(); mountCommandCenter(router, db, baseDeps());
  const app = express(); app.use(express.json()); app.use('/api', router);
  const server = await new Promise((ok) => { const x = app.listen(0, '127.0.0.1', () => ok(x)); });
  const get = async (q) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/command/summary?${q}`); return { status: r.status, body: await r.json() }; };
  const ok = await get('from=2026-12-01&to=2026-12-05&nocache=1');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.stores[0].range.from, '2026-12-01');
  for (const q of ['range=bogus', 'from=2026-12-09&to=2026-12-01', 'from=2026-10-01&to=2026-12-03', 'from=2026-12-01', 'stores=nope']) {
    assert.equal((await get(q)).status, 400, q);
  }
  server.close();
});

function allFinite(v, p = '') {
  if (typeof v === 'number') assert.ok(Number.isFinite(v), `${p} not finite`);
  else if (Array.isArray(v)) v.forEach((x, i) => allFinite(x, `${p}[${i}]`));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) allFinite(x, `${p}.${k}`);
}

test('9 empty store is safe; failing stores do not break the response', async () => {
  const db = tempDb();
  const s = await buildCommandSummary(db, { range: '7d', nocache: '1' }, baseDeps({ makeGraphql: undefined }));
  assert.equal(s.stores.length, 2);
  allFinite(s);
  assert.deepEqual(s.stores[0].funnel, { sessions: 0, atc: 0, ic: 0, purchases: 0 });
  // Google error → card present, flagged
  const db2 = setup();
  const throwing = baseDeps({ fetchGaql: async () => { throw new Error('boom'); } });
  const s2 = await buildCommandSummary(db2, { range: 'today', nocache: '1' }, throwing);
  assert.equal(s2.stores.length, 2);
  assert.ok(s2.stores[0].warnings.includes('google_ads_error'));
  assert.equal(s2.stores[0].ad_status.google, 'unavailable');
  // hard rejection → excluded
  const real = (await import('../server/metrics/storeDays.js')).buildStoreDays;
  const s3 = await buildCommandSummary(db2, { range: 'today', nocache: '1' }, baseDeps({
    buildStoreDays: (d, cfg, o) => (cfg.slug === 'adler-bay' ? Promise.reject(new Error('shop down')) : real(d, cfg, o)),
  }));
  assert.equal(s3.stores[1].error, 'shop down');
  assert.deepEqual(s3.all.stores_included, ['adler-house']);
  assert.deepEqual(s3.all.stores_excluded, [{ slug: 'adler-bay', reason: 'error' }]);
});

test('10 funnel: daily rows for past days + raw for today, no double count', async () => {
  const db = setup();
  const ins = db.prepare(`INSERT INTO tracking_funnel_daily (store_slug, date, channel, sessions, atc, ic) VALUES ('adler-house', ?, 'meta', ?, ?, ?)`);
  ins.run('2026-12-08', 100, 10, 5); ins.run('2026-12-09', 50, 4, 2);
  ins.run('2026-12-10', 999, 99, 99); // today's rollup must be ignored
  const t = Date.parse('2026-12-10T18:00:00Z');
  db.prepare(`INSERT INTO tracking_touchpoints (store_slug, client_id, ts) VALUES ('adler-house','c1',?), ('adler-house','c2',?)`).run(t, t);
  db.prepare(`INSERT INTO tracking_funnel_events (store_slug, client_id, ts, event) VALUES ('adler-house','c1',?, 'atc'), ('adler-house','c1',?, 'ic'), ('adler-house','c2',?, 'atc')`).run(t, t, t);
  const s = await buildCommandSummary(db, { range: '3d', stores: 'adler-house', nocache: '1' }, baseDeps());
  const f = s.stores[0].funnel;
  assert.equal(f.sessions, 152); assert.equal(f.atc, 16); assert.equal(f.ic, 8);
  assert.equal(f.purchases, s.stores[0].totals.native.orders);
});

test('11 sync status', async () => {
  const db = setup();
  const set = (slug, job, status, ran_at) => db.prepare('INSERT OR REPLACE INTO metrics_sync_state (store_slug, job, status, detail, rows, ran_at) VALUES (?,?,?,?,0,?)').run(slug, job, status, status === 'error' ? 'bad' : '', ran_at);
  const st = async (slug) => (await buildCommandSummary(db, { range: 'today', stores: slug, nocache: '1' }, baseDeps())).stores[0].sync;
  assert.equal((await st('adler-house')).status, 'never');
  set('adler-house', 'meta_spend', 'ok', '2026-12-10T19:00:00Z');
  assert.equal((await st('adler-house')).status, 'ok');
  set('adler-house', 'meta_spend', 'ok', '2026-12-10T15:00:00Z');
  assert.equal((await st('adler-house')).status, 'stale');
  set('adler-house', 'meta_entities', 'skipped', '2026-12-10T19:50:00Z');
  assert.equal((await st('adler-house')).status, 'stale'); // skipped ignored
  set('adler-house', 'funnel_rollup', 'error', '2026-12-10T19:50:00Z');
  assert.equal((await st('adler-house')).status, 'error');
});

test('12 HTTP shape + 20 s cache', async () => {
  const db = setup();
  let calls = 0;
  const g = fakeGaql();
  const deps = baseDeps({ fetchGaql: async (...a) => { calls++; return g(...a); } });
  const router = express.Router(); mountCommandCenter(router, db, deps);
  const app = express(); app.use('/api', router);
  const server = await new Promise((ok) => { const x = app.listen(0, '127.0.0.1', () => ok(x)); });
  const get = async (q) => (await fetch(`http://127.0.0.1:${server.address().port}/api/command/summary?${q}`)).json();
  const a = await get('range=7d');
  assert.equal(a.all.currency, 'USD');
  assert.equal(a.stores.length, 2);
  for (const c of a.stores) {
    assert.ok(c.totals.native && c.momentum.native.google.d1 && c.channels && c.funnel && c.sync);
  }
  const first = calls;
  assert.ok(first >= 2);
  await get('range=7d');
  assert.equal(calls, first);
  await get('range=7d&nocache=1');
  assert.ok(calls > first);
  server.close();
});

test('13 wiring', () => {
  const app = fs.readFileSync('src/App.jsx', 'utf8');
  const shell = fs.readFileSync('src/Shell.jsx', 'utf8');
  assert.match(fs.readFileSync('src/route.js', 'utf8'), /SECTIONS = \[[^\]]*'command'/);
  assert.match(app, /<CommandCenter \/>/);
  assert.match(shell, /const ADS = \[\['command'/);
});

test('toLite / sumLite are pure and skip nulls', () => {
  const lites = [
    toLite({ date: 'a', shop: { orders: 1, net_revenue: 10 }, profit_est: 5, spend_store: 2, meta_spend_store: 1 }),
    toLite({ date: 'b', shop: { orders: 1, net_revenue: 10 }, profit_est: null }),
  ];
  const s = sumLite(lites);
  assert.equal(s.revenue_net, 20);
  assert.equal(s.profit, 5);
  assert.equal(s.profit_days_missing, 1);
  assert.equal(s.ad_cost, 3);
});
