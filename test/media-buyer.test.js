import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { mediaBuyerSnapshot } from '../server/ads/mediaBuyer.js';
import { deskQuery, deskSchema } from '../server/mcp/deskQuery.js';

const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-media-buyer-')) });
const NOW = '2026-12-26T18:00:00Z';
const STAMP = '2026-12-26T00:00:00Z';

function day(n) {
  const d = new Date('2026-12-25T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

// Three products: a winter coat that sells, a summer sundress that spends and never sells,
// and a draft that still spends.
const addProduct = db.prepare(`INSERT INTO ads_products (store_slug, product_id, title, image_url, status, product_type, tags_json, price_min, price_max, compare_max, currency, updated_at)
  VALUES ('adler-house', ?, ?, ?, ?, ?, '[]', ?, ?, ?, 'USD', ?)`);
addProduct.run('1', 'Wool Wrap Coat', 'https://cdn.example/coat.jpg', 'ACTIVE', 'Coats', 89.99, 89.99, 179, STAMP);
addProduct.run('2', 'Linen Sundress', 'https://cdn.example/dress.jpg', 'ACTIVE', 'Dresses', 44.99, 44.99, 89, STAMP);
addProduct.run('3', 'Knit Beanie', 'https://cdn.example/beanie.jpg', 'DRAFT', 'Hats', 29.99, 29.99, null, STAMP);
const addCost = db.prepare(`INSERT INTO pnl_products (store_slug, product_id, title, status, unit_cost, synced_at) VALUES ('adler-house', ?, '', 'ACTIVE', ?, ?)`);
addCost.run('gid://shopify/Product/1', 28, STAMP);
addCost.run('gid://shopify/Product/2', 14, STAMP);

const addAds = db.prepare(`INSERT INTO ads_daily (store_slug, channel, date, item_id, product_id, title, impressions, clicks, cost_micros, conversions, conversions_value, currency, fetched_at)
  VALUES ('adler-house', 'google', ?, ?, ?, ?, ?, ?, ?, 0, 0, 'CAD', ?)`);
const addShop = db.prepare(`INSERT INTO ads_shop_daily (store_slug, date, product_id, qty, revenue, currency, fetched_at) VALUES ('adler-house', ?, ?, ?, ?, 'USD', ?)`);
const addFx = db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, 'CAD', 'USD', 0.7, ?, 'test', ?)`);
for (let n = 0; n < 14; n += 1) {
  const d = day(n);
  addFx.run(d, d, STAMP);
  addAds.run(d, `c${n}`, '1', 'Wool Wrap Coat - Black / M', 1000, 20, 20_000_000, STAMP); // 20 CAD = 14 USD
  addAds.run(d, `d${n}`, '2', 'Linen Sundress', 800, 10, 10_000_000, STAMP); // 7 USD
  if (n < 3) addAds.run(d, `b${n}`, '3', 'Knit Beanie', 100, 2, 2_000_000, STAMP);
  if (n % 2 === 0) addShop.run(d, '1', 1, 89.99, STAMP);
}
addAds.run(day(0), 'u0', '', 'Unmapped', 10, 1, 5_000_000, STAMP);

test('snapshot: one call gives per-product spend, sales, image, season fit and flags', async () => {
  const snap = await mediaBuyerSnapshot(db, { store: 'adler-house', nowIso: NOW });
  assert.equal(snap.stores.length, 1);
  const s = snap.stores[0];
  assert.equal(s.cur, 'USD');
  assert.equal(s.to, '2026-12-25');
  assert.equal(s.dates.length, 14);
  assert.equal(s.season_now, 'winter');

  const coat = s.products.find((p) => p.id === '1');
  const dress = s.products.find((p) => p.id === '2');
  const beanie = s.products.find((p) => p.id === '3');
  assert.equal(s.products[0].id, '1', 'sorted by spend');
  assert.equal(coat.img, 'https://cdn.example/coat.jpg');
  assert.equal(coat.spend, 196); // 14 days × 14 USD
  assert.equal(coat.qty, 7);
  assert.equal(coat.roas, Math.round((7 * 89.99 / 196) * 100) / 100);
  assert.equal(coat.fit, 'now');
  assert.ok(coat.be > 1, 'break-even from price and unit cost');
  assert.equal(coat.d.sp.length, 14);
  assert.equal(coat.d3.sp, 42);
  assert.equal(coat.hint, undefined);

  assert.equal(dress.season, 'summer');
  assert.equal(dress.fit, 'off');
  assert.ok(dress.flags.includes('off_season'));
  assert.ok(dress.flags.includes('no_sales'));
  assert.equal(dress.hint, 'draft?');

  assert.equal(beanie.status, 'DRAFT');
  assert.ok(beanie.flags.includes('not_active_spending'));
  assert.ok(beanie.flags.includes('no_cost'));

  assert.equal(s.totals.unmapped_spend, 3.5);
  assert.deepEqual(s.totals.draft_hints, ['2']);
  assert.equal(s.day.google.length, 14);
});

test('snapshot: compact options and zoom on one product', async () => {
  const snap = await mediaBuyerSnapshot(db, { store: 'adler-house', product_ids: ['2'], daily: false, images: false, nowIso: NOW });
  const rows = snap.stores[0].products;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].d, undefined);
  assert.equal(rows[0].img, undefined);
  const active = await mediaBuyerSnapshot(db, { store: 'adler-house', active_only: true, nowIso: NOW });
  assert.ok(!active.stores[0].products.some((p) => p.status !== 'ACTIVE'));
  await assert.rejects(() => mediaBuyerSnapshot(db, { store: 'nope', nowIso: NOW }), /Unknown store/);
});

test('desk_query: reads performance tables, refuses writes, secrets and customer data', () => {
  const out = deskQuery(db, { sql: 'SELECT product_id, SUM(cost_micros) / 1e6 AS cad FROM ads_daily WHERE store_slug = ? GROUP BY product_id ORDER BY cad DESC', params: ['adler-house'] });
  assert.deepEqual(out.columns, ['product_id', 'cad']);
  assert.equal(out.rows[0][0], '1');

  assert.throws(() => deskQuery(db, { sql: 'DELETE FROM ads_daily' }), /Only SELECT/);
  assert.throws(() => deskQuery(db, { sql: 'WITH x AS (SELECT 1) DELETE FROM ads_daily' }), /Read-only/);
  assert.throws(() => deskQuery(db, { sql: 'SELECT 1; DROP TABLE ads_daily' }), /One statement/);
  assert.throws(() => deskQuery(db, { sql: 'SELECT access_token_enc FROM stores' }), /not readable/);
  assert.throws(() => deskQuery(db, { sql: 'SELECT * FROM stores' }), /not readable/);
  assert.throws(() => deskQuery(db, { sql: 'SELECT x FROM (SELECT shopify_client_secret_enc AS x FROM stores)' }), /not readable/);
  assert.throws(() => deskQuery(db, { sql: 'SELECT * FROM cs_tickets' }), /not readable/);
  assert.throws(() => deskQuery(db, { sql: 'SELECT * FROM "settings"' }), /not readable/);
  assert.equal(deskQuery(db, { sql: "SELECT slug, name FROM stores WHERE name != 'delete'" }).row_count > 0, true, 'words inside strings are fine');
  assert.equal(deskQuery(db, { sql: 'SELECT product_id FROM ads_daily', limit: 3 }).truncated, true);
});

test('desk_schema hides blocked tables and secret columns', () => {
  const schema = deskSchema(db);
  const names = schema.tables.map((t) => t.table);
  assert.ok(names.includes('ads_daily'));
  assert.ok(!names.includes('settings'));
  assert.ok(!names.includes('cs_tickets'));
  const stores = schema.tables.find((t) => t.table === 'stores');
  assert.ok(!stores.columns.some((c) => /_enc\b/.test(c)));
});

test('MCP endpoint and REST route serve the snapshot to any agent', async () => {
  const express = (await import('express')).default;
  const { createApp } = await import('../server/app.js');
  const { mountMetrics } = await import('../server/metrics/routes.js');
  process.env.MCP_TOKEN = 'm'.repeat(40);
  process.env.METRICS_API_TOKEN = 'mb-test-token';

  const app = createApp(db, { nowIso: NOW });
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  try {
    const rpc = async (method, params) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/mcp/${process.env.MCP_TOKEN}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const t = await r.text();
      const line = t.split('\n').find((l) => l.startsWith('data:'));
      return JSON.parse(line ? line.slice(5) : t).result;
    };
    const list = await rpc('tools/list', {});
    const names = list.tools.map((t) => t.name);
    for (const n of ['media_buyer_snapshot', 'ads_set_draft', 'desk_schema', 'desk_query']) assert.ok(names.includes(n), n);

    const snap = await rpc('tools/call', { name: 'media_buyer_snapshot', arguments: { store: 'adler-house' } });
    assert.ok(!snap.isError, snap.content?.[0]?.text);
    const body = JSON.parse(snap.content[0].text);
    assert.equal(body.stores[0].products[0].title, 'Wool Wrap Coat');

    const dry = await rpc('tools/call', { name: 'ads_set_draft', arguments: { store: 'adler-house', product_ids: ['2'] } });
    const dryBody = JSON.parse(dry.content[0].text);
    assert.equal(dryBody.dry_run, true);
    assert.equal(dryBody.would_draft[0].title, 'Linen Sundress');
    const noConfirm = JSON.parse((await rpc('tools/call', { name: 'ads_set_draft', arguments: { store: 'adler-house', product_ids: ['2'], dry_run: false } })).content[0].text);
    assert.equal(noConfirm.dry_run, true, 'no confirm → still a dry run');

    const q = await rpc('tools/call', { name: 'desk_query', arguments: { sql: 'SELECT COUNT(*) AS n FROM ads_products' } });
    assert.equal(JSON.parse(q.content[0].text).rows[0][0], 3);
  } finally { server.close(); }

  const rest = express();
  mountMetrics(rest, db, { nowIso: NOW });
  const rs = await new Promise((ok) => { const s = rest.listen(0, '127.0.0.1', () => ok(s)); });
  try {
    const base = `http://127.0.0.1:${rs.address().port}`;
    assert.equal((await fetch(`${base}/metrics/v1/media-buyer`)).status, 401);
    const r = await fetch(`${base}/metrics/v1/media-buyer?store=adler-house&daily=0&limit=2`, { headers: { authorization: 'Bearer mb-test-token' } });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.stores[0].products.length, 2);
    assert.equal(j.stores[0].products[0].d, undefined);
  } finally { rs.close(); }
});
