// R80 Attribution dashboard — table, 3 models, backfill, optional Meta ATC/IC forwarding. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../server/db.js';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { ensureAdsSchema } from '../server/ads/schema.js';
import { ensureMetaSchema } from '../server/meta/schema.js';
import { upsertEntityRows } from '../server/metrics/entities.js';
import { dateRange } from '../server/metrics/storeDays.js';
import { buildAttributionTable } from '../server/metrics/attributionTable.js';
import { mountAttribution } from '../server/metrics/attributionRoutes.js';
import { attributeAndStore } from '../server/tracking/attribution.js';
import { backfillOrderAttributionV2 } from '../server/tracking/funnelMaintenance.js';
import { buildPixelJs, handlePixelPost } from '../server/tracking/pixel.js';
import { runMetaQueue, metaStatus, forwardFunnelToMeta, buildFunnelCapiEvent } from '../server/tracking/metaCapi.js';

process.env.COMPOSIO_TRANSPORT = 'rest';
delete process.env.COMPOSIO_API_KEY;
process.env.NODE_ENV = 'test';

const NOW = '2026-12-10T20:00:00Z';
const deps = (over = {}) => ({ nowIso: NOW, fxFetchImpl: async () => { throw new Error('offline'); }, ...over });
const HOUSE = 'adler-house';
const BAY = 'adler-bay';
const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r80-'));
  return openDatabase({ dataDir: dir });
}
function seedFx(db, from = '2026-10-01', to = '2026-12-10', { gbpUsd = 1.25 } = {}) {
  const ins = db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, ?, ?, ?, ?, 'ecb', datetime('now'))`);
  for (const d of dateRange(from, to)) {
    ins.run(d, 'CAD', 'USD', 0.71, d); ins.run(d, 'CAD', 'GBP', 0.55, d); ins.run(d, 'GBP', 'USD', gbpUsd, d);
  }
}
const ts = (iso) => new Date(iso).getTime();
// 12:00 local on 12-08 / 12-09 for House (Los Angeles) = 20:00Z
const D8 = ts('2026-12-08T20:00:00Z');
const D9 = ts('2026-12-09T20:00:00Z');

let orderSeq = 0;
function seedOrder(db, slug, o) {
  const row = {
    order_id: `o${++orderSeq}`, order_ts: D9, value: 0, last_click_channel: '', last_paid_channel: '',
    attr_campaign: '', attr_adset: '', attr_ad: '', attr_v: 1, last_click_campaign: '', last_click_adset: '', last_click_ad: '',
    first_click_channel: '', first_click_campaign: '', first_click_adset: '', first_click_ad: '', attr_v2: 1, ...o,
  };
  db.prepare(`INSERT INTO tracking_order_attribution
    (store_slug, order_id, order_ts, value, last_click_channel, last_paid_channel, attr_campaign, attr_adset, attr_ad, attr_v,
     last_click_campaign, last_click_adset, last_click_ad, first_click_channel, first_click_campaign, first_click_adset, first_click_ad, attr_v2)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    slug, row.order_id, row.order_ts, row.value, row.last_click_channel, row.last_paid_channel,
    row.attr_campaign, row.attr_adset, row.attr_ad, row.attr_v, row.last_click_campaign, row.last_click_adset, row.last_click_ad,
    row.first_click_channel, row.first_click_campaign, row.first_click_adset, row.first_click_ad, row.attr_v2,
  );
  return row.order_id;
}
const metaOrder = (db, slug, c, a, d, value, over = {}) => seedOrder(db, slug, {
  value, last_paid_channel: 'meta', last_click_channel: 'meta', attr_campaign: c, attr_adset: a, attr_ad: d,
  last_click_campaign: c, last_click_adset: a, last_click_ad: d, first_click_channel: 'meta', first_click_campaign: c, first_click_adset: a, first_click_ad: d, ...over,
});
function seedEntity(db, channel, slug, date, level, id, parent, name, spend, clicks, extra = {}) {
  upsertEntityRows(db, channel === 'meta' ? 'metrics_meta_entities_daily' : 'metrics_google_entities_daily', [{
    store_slug: slug, date, level, entity_id: id, parent_id: parent, name, spend, clicks, impressions: 0,
    platform_conv: extra.conv ?? 0, platform_value: extra.value ?? 0, currency: extra.currency ?? 'USD',
    spend_store: 'spend_store' in extra ? extra.spend_store : spend, store_currency: extra.store_currency ?? 'USD',
    platform_value_store: 'pvs' in extra ? extra.pvs : (extra.value ?? 0),
  }]);
}
function seedFunnel(db, slug, date, channel, c, t, n, sessions, atc = 0, ic = 0) {
  db.prepare(`INSERT INTO tracking_funnel_daily (store_slug, date, channel, utm_campaign, utm_term, utm_content, sessions, atc, ic, atc_value, ic_value, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,0,0,'')`).run(slug, date, channel, c, t, n, sessions, atc, ic);
}
const flat = (rows, out = []) => { for (const r of rows) { out.push(r); flat(r.children || [], out); } return out; };
const find = (res, pred) => flat(res.rows).find(pred);
const chan = (res, ch) => res.rows.find((r) => r.level === 'channel' && r.channel === ch);
const kid = (node, pred) => (node?.children || []).find(pred);
function assertFinite(v, where = 'root') {
  if (v === undefined) assert.fail(`undefined at ${where}`);
  if (typeof v === 'number') assert.ok(Number.isFinite(v), `non-finite at ${where}`);
  else if (Array.isArray(v)) v.forEach((x, i) => assertFinite(x, `${where}[${i}]`));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) assertFinite(x, `${where}.${k}`);
}
const q = (db, query, d = deps()) => buildAttributionTable(db, { store: HOUSE, range: undefined, from: '2026-12-08', to: '2026-12-09', ...query }, d);

function seedTree(db) {
  // Meta campaign C1 (2 days × spend 50, clicks 50, platform value 200, conv 2)
  for (const d of ['2026-12-08', '2026-12-09']) {
    seedEntity(db, 'meta', HOUSE, d, 'campaign', 'C1', '', 'Camp One', 50, 50, { value: 200, conv: 2 });
    seedEntity(db, 'meta', HOUSE, d, 'adset', 'S1', 'C1', 'Set One', 30, 30);
    seedEntity(db, 'meta', HOUSE, d, 'adset', 'S2', 'C1', 'Set Two', 20, 20);
    seedEntity(db, 'meta', HOUSE, d, 'ad', 'A1', 'S1', 'Ad One', 20, 20);
    seedEntity(db, 'meta', HOUSE, d, 'ad', 'A2', 'S1', 'Ad Two', 10, 10);
    seedEntity(db, 'meta', HOUSE, d, 'ad', 'A3', 'S2', 'Ad Three', 20, 20);
    seedEntity(db, 'google', HOUSE, d, 'campaign', 'G1', '', 'Search', 10, 5);
    seedEntity(db, 'google', HOUSE, d, 'adset', 'GA1', 'G1', 'Group', 10, 5);
    seedEntity(db, 'google', HOUSE, d, 'ad', 'GAD1', 'GA1', 'Google Ad', 10, 5);
  }
  metaOrder(db, HOUSE, 'C1', 'S1', 'A1', 100);
  metaOrder(db, HOUSE, 'C1', 'S1', 'A1', 100, { order_ts: D8 });
  metaOrder(db, HOUSE, 'C1', 'S1', 'A1', 50);
  metaOrder(db, HOUSE, 'C1', '', '', 80);
  metaOrder(db, HOUSE, 'C1', 'S1', 'A3', 30); // ad A3 belongs to S2 in the entity tree → parent ≠ sum of children
  seedOrder(db, HOUSE, { value: 60, last_paid_channel: 'google', last_click_channel: 'google', attr_campaign: 'G1', attr_adset: 'GA1' });
  seedFunnel(db, HOUSE, '2026-12-08', 'meta', 'C1', 'S1', 'A1', 100, 10, 5);
  seedFunnel(db, HOUSE, '2026-12-09', 'meta', 'C1', 'S2', 'A3', 50, 5, 2);
  seedFunnel(db, HOUSE, '2026-12-09', 'meta', 'C1', '', '', 20, 1, 0);
  seedFunnel(db, HOUSE, '2026-12-09', 'google', 'G1', '', 'GA1', 40, 4, 2);
}

test('1 tree aggregation: channel → campaign → ad set → ad numbers, synthetic child, totals', async () => {
  const db = tempDb(); seedFx(db); seedTree(db);
  const res = await q(db, { model: 'last_paid' });
  assert.equal(res.currency, 'USD');
  const meta = chan(res, 'meta');
  // spend 100, clicks 100, platform value 400; sessions 170, atc 16, ic 7; 5 orders = 100+100+50+80+30 = 360
  assert.equal(meta.spend, 100); assert.equal(meta.clicks, 100); assert.equal(meta.cpc, 1);
  assert.equal(meta.sessions, 170); assert.equal(meta.atc, 16); assert.equal(meta.ic, 7);
  assert.equal(meta.purchases, 5); assert.equal(meta.revenue, 360);
  assert.equal(meta.cpa, 20); assert.equal(meta.server_roas, 3.6); assert.equal(meta.platform_roas, 4);
  const c1 = kid(meta, (r) => r.id === 'C1');
  assert.equal(c1.name, 'Camp One'); assert.equal(c1.spend, 100); assert.equal(c1.purchases, 5);
  const s1 = kid(c1, (r) => r.id === 'S1');
  // S1: spend 60, orders 100+100+50+30 = 280 (4), sessions 100
  assert.equal(s1.spend, 60); assert.equal(s1.purchases, 4); assert.equal(s1.revenue, 280); assert.equal(s1.sessions, 100);
  assert.equal(s1.cpa, 15); assert.equal(s1.server_roas, 4.6667);
  const a1 = kid(s1, (r) => r.id === 'A1');
  // A1: spend 40, 250 from 3 orders, sessions 100
  assert.equal(a1.spend, 40); assert.equal(a1.purchases, 3); assert.equal(a1.revenue, 250); assert.equal(a1.server_roas, 6.25);
  // parent attributed totals ≠ sum of children (order (C1,S1,A3) lands on S1 and on A3 under S2)
  assert.equal(s1.purchases, 4);
  assert.equal(s1.children.reduce((s, c) => s + (c.purchases || 0), 0), 3);
  const a3 = flat(res.rows).find((r) => r.id === 'A3');
  assert.equal(a3.purchases, 1); assert.equal(a3.revenue, 30);
  const noSet = kid(c1, (r) => r.unattributed && r.level === 'adset');
  assert.equal(noSet.name, '(no ad set)'); assert.equal(noSet.purchases, 1); assert.equal(noSet.revenue, 80); assert.equal(noSet.sessions, 20); assert.equal(noSet.spend, null);
  // Google: ad group gets attributed numbers, ad rows only spend
  const google = chan(res, 'google');
  const g1 = kid(google, (r) => r.id === 'G1');
  const ga1 = kid(g1, (r) => r.id === 'GA1');
  assert.equal(ga1.purchases, 1); assert.equal(ga1.revenue, 60); assert.equal(ga1.sessions, 40);
  const gad = kid(ga1, (r) => r.id === 'GAD1');
  assert.equal(gad.spend, 20);
  assert.equal(gad.purchases, null); assert.equal(gad.revenue, null); assert.equal(gad.sessions, null);
  assert.equal(kid(ga1, (r) => r.unattributed), undefined);
  // Totals: spend 120, revenue 420 (paid 420), server ROAS 420/120, platform 400/120
  assert.equal(res.totals.spend, 120); assert.equal(res.totals.revenue, 420); assert.equal(res.totals.paid_revenue, 420);
  assert.equal(res.totals.server_roas, 3.5); assert.equal(res.totals.platform_roas, 3.3333);
  assert.equal(res.totals.purchases, 6); assert.equal(res.totals.sessions, 210);
  assertFinite(res);
});

test('2 three models route one order to meta / email / google; touch metrics unchanged', async () => {
  const db = tempDb(); seedFx(db);
  seedOrder(db, HOUSE, {
    value: 90, first_click_channel: 'google', first_click_campaign: 'G9', first_click_adset: 'G1',
    last_click_channel: 'email', last_click_campaign: 'NEWS',
    last_paid_channel: 'meta', attr_campaign: 'M1', attr_adset: 'M2', attr_ad: 'M3',
  });
  seedFunnel(db, HOUSE, '2026-12-09', 'meta', 'M1', 'M2', 'M3', 7, 3, 1);
  const lp = await q(db, { model: 'last_paid' });
  const lc = await q(db, { model: 'last_click' });
  const fc = await q(db, { model: 'first_click' });
  assert.equal(chan(lp, 'meta').purchases, 1);
  assert.equal(chan(lp, 'email'), undefined);
  assert.equal(chan(lc, 'email').purchases, 1);
  assert.equal(kid(chan(lc, 'email'), (r) => r.id === 'NEWS').revenue, 90);
  assert.equal(chan(lc, 'email').children.length, 1);
  assert.equal(chan(fc, 'google').purchases, 1);
  const g9 = kid(chan(fc, 'google'), (r) => r.id === 'G9');
  assert.equal(g9.unmatched, true);
  assert.equal(kid(g9, (r) => r.id === 'G1').purchases, 1);
  for (const r of [lp, lc, fc]) {
    assert.equal(r.totals.sessions, 7); assert.equal(r.totals.atc, 3); assert.equal(r.totals.ic, 1);
    assert.equal(chan(r, 'meta')?.sessions ?? 7, 7);
  }
  assert.ok(!lp.warnings.includes('first_click_backfill_pending'));
});

test('3 legacy rows (attr_v2=0) fall back and warn', async () => {
  const db = tempDb(); seedFx(db);
  seedOrder(db, HOUSE, { value: 50, attr_v2: 0, last_click_channel: 'email', last_paid_channel: 'meta', attr_campaign: 'M1', attr_adset: 'S', attr_ad: 'A' });
  seedOrder(db, HOUSE, { value: 70, attr_v2: 0, last_click_channel: 'meta', last_paid_channel: 'meta', attr_campaign: 'M1', attr_adset: 'S', attr_ad: 'A' });
  const lc = await q(db, { model: 'last_click' });
  assert.equal(chan(lc, 'email').purchases, 1);
  assert.equal(chan(lc, 'email').children.length, 0);
  const m = chan(lc, 'meta');
  assert.equal(kid(m, (r) => r.id === 'M1').revenue, 70);
  assert.ok(!lc.warnings.includes('first_click_backfill_pending'));
  const fc = await q(db, { model: 'first_click' });
  assert.equal(chan(fc, 'email').purchases, 1);
  assert.ok(fc.warnings.includes('first_click_backfill_pending'));
});

test('4 refunds lower revenue (floor 0) but not purchases', async () => {
  const db = tempDb(); seedFx(db);
  const o1 = metaOrder(db, HOUSE, 'C1', '', '', 100);
  const o2 = metaOrder(db, HOUSE, 'C1', '', '', 40);
  const ins = db.prepare(`INSERT INTO tracking_refund_log (store_slug, order_id, refund_id, refunded_at, amount) VALUES (?,?,?,?,?)`);
  ins.run(HOUSE, o1, 'r1', '2026-12-10T01:00:00Z', 30);
  ins.run(HOUSE, o2, 'r2', '2026-12-10T01:00:00Z', 90);
  const res = await q(db, {});
  const m = chan(res, 'meta');
  assert.equal(m.purchases, 2); assert.equal(m.revenue, 70); assert.equal(m.refunds, 120);
});

test('5 All Stores USD: per-day conversion, merged channels, ratio of sums, excluded store', async () => {
  const db = tempDb(); seedFx(db);
  const fx = db.prepare(`INSERT OR REPLACE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, 'GBP', 'USD', ?, ?, 'ecb', datetime('now'))`);
  fx.run('2026-12-08', 1.2, '2026-12-08'); fx.run('2026-12-09', 1.3, '2026-12-09');
  // Bay (GBP): 12-08 order 100 → 120 USD; 12-09 order 100 → 130; spend 50/50 GBP → 60 + 65; clicks 10/10
  for (const d of ['2026-12-08', '2026-12-09']) {
    seedEntity(db, 'meta', BAY, d, 'campaign', 'BC1', '', 'Bay Camp', 50, 10, { currency: 'GBP', store_currency: 'GBP', spend_store: 50 });
  }
  metaOrder(db, BAY, 'BC1', '', '', 100, { order_ts: D8 });
  metaOrder(db, BAY, 'BC1', '', '', 100);
  // House: spend 100 total, one 100 order
  seedEntity(db, 'meta', HOUSE, '2026-12-08', 'campaign', 'HC1', '', 'House Camp', 100, 40);
  metaOrder(db, HOUSE, 'HC1', '', '', 100);
  const all = await buildAttributionTable(db, { store: 'all', from: '2026-12-08', to: '2026-12-09', model: 'last_paid' }, deps());
  assert.equal(all.currency, 'USD');
  const m = chan(all, 'meta');
  // spend 60 + 65 + 100 = 225; clicks 20 + 40 = 60; revenue 120 + 130 + 100 = 350 (ratio of sums, not average of 2.0 and 1.0)
  assert.equal(m.spend, 225); assert.equal(m.clicks, 60); assert.equal(m.revenue, 350);
  assert.equal(m.server_roas, 1.5556);
  assert.equal(kid(m, (r) => r.id === 'BC1').store, BAY);
  assert.equal(kid(m, (r) => r.id === 'HC1').store, HOUSE);
  assert.equal(all.stores_included.length, 2);
  // Missing GBP→USD → Bay excluded, House intact
  db.prepare(`DELETE FROM fx_daily WHERE base='GBP' AND quote='USD'`).run();
  const part = await buildAttributionTable(db, { store: 'all', from: '2026-12-08', to: '2026-12-09', nocache: '1' }, deps());
  assert.deepEqual(part.stores_excluded.map((e) => [e.slug, e.reason]), [[BAY, 'usd_fx_missing']]);
  assert.ok(part.warnings.some((w) => w.includes('usd_fx_missing')));
  assert.equal(chan(part, 'meta').revenue, 100);
  // Single store: USD without rate → native + warning; native default keeps GBP
  const bayUsd = await buildAttributionTable(db, { store: BAY, currency: 'USD', from: '2026-12-08', to: '2026-12-09' }, deps());
  assert.equal(bayUsd.currency, 'GBP'); assert.ok(bayUsd.warnings.includes('usd_fx_missing'));
  assert.equal(chan(bayUsd, 'meta').revenue, 200);
  seedFx(db);
  fx.run('2026-12-08', 1.2, '2026-12-08'); fx.run('2026-12-09', 1.3, '2026-12-09');
  const bayConv = await buildAttributionTable(db, { store: BAY, currency: 'USD', from: '2026-12-08', to: '2026-12-09', nocache: '1' }, deps());
  assert.equal(bayConv.currency, 'USD'); assert.equal(chan(bayConv, 'meta').revenue, 250);
  const bayNative = await buildAttributionTable(db, { store: BAY, from: '2026-12-08', to: '2026-12-09', nocache: '1' }, deps());
  assert.equal(bayNative.currency, 'GBP'); assert.equal(chan(bayNative, 'meta').spend, 100);
});

test('6 null safety: zero spend / clicks, empty store, everything finite', async () => {
  const db = tempDb(); seedFx(db);
  seedEntity(db, 'meta', HOUSE, '2026-12-09', 'campaign', 'Z1', '', 'Zero', 0, 0);
  metaOrder(db, HOUSE, 'Z1', '', '', 25);
  const res = await q(db, {});
  const z = kid(chan(res, 'meta'), (r) => r.id === 'Z1');
  assert.equal(z.spend, 0); assert.equal(z.purchases, 1);
  assert.equal(z.server_roas, null); assert.equal(z.platform_roas, null); assert.equal(z.cpa, null); assert.equal(z.cpc, null);
  assertFinite(res);
  const empty = await buildAttributionTable(db, { store: BAY, from: '2026-12-08', to: '2026-12-09' }, deps());
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.totals.spend, 0); assert.equal(empty.totals.server_roas, null); assert.equal(empty.totals.cpc, null);
  assertFinite(empty);
});

test('7 unmatched, non-paid channels, (no campaign)', async () => {
  const db = tempDb(); seedFx(db);
  seedEntity(db, 'meta', HOUSE, '2026-12-09', 'campaign', 'K1', '', 'Known', 10, 5);
  metaOrder(db, HOUSE, '99887766', '', '', 10);
  metaOrder(db, HOUSE, 'campaign-name-x', '', '', 11);
  metaOrder(db, HOUSE, '', '', '', 12);
  seedOrder(db, HOUSE, { value: 20, last_paid_channel: 'email', last_click_channel: 'email', attr_campaign: 'KLAV' });
  for (const ch of ['organic', 'direct', 'shop_app', '']) seedOrder(db, HOUSE, { value: 5, last_paid_channel: ch, last_click_channel: ch, attr_campaign: '', attr_adset: 'x' });
  const res = await q(db, {});
  const meta = chan(res, 'meta');
  const um = kid(meta, (r) => r.id === '99887766');
  assert.equal(um.unmatched, true); assert.equal(um.name, 'Campaign 99887766'); assert.equal(um.spend, null);
  assert.equal(kid(meta, (r) => r.id === 'campaign-name-x').name, 'campaign-name-x');
  assert.equal(kid(meta, (r) => r.unattributed).name, '(no campaign)');
  assert.equal(kid(chan(res, 'email'), (r) => r.id === 'KLAV').revenue, 20);
  for (const ch of ['organic', 'direct', 'shop_app', 'unattributed']) {
    const n = chan(res, ch);
    assert.equal(n.purchases, 1, ch); assert.equal(n.children.length, 0); assert.equal(n.spend, null); assert.equal(n.server_roas, null);
  }
});

test('8 entity FX: null spend_store in a foreign currency is skipped and warned; same currency falls back', async () => {
  const db = tempDb(); seedFx(db);
  seedEntity(db, 'meta', HOUSE, '2026-12-08', 'campaign', 'F1', '', 'Foreign', 40, 4, { currency: 'CAD', store_currency: 'USD', spend_store: null, pvs: null, value: 100 });
  seedEntity(db, 'meta', HOUSE, '2026-12-09', 'campaign', 'F1', '', 'Foreign', 30, 3, { currency: 'USD', store_currency: 'USD', spend_store: null, pvs: null, value: 90 });
  metaOrder(db, HOUSE, 'F1', '', '', 10, { order_ts: D8 });
  metaOrder(db, HOUSE, 'F1', '', '', 10, { order_ts: D9 });
  const res = await q(db, {});
  const f1 = kid(chan(res, 'meta'), (r) => r.id === 'F1');
  // only the 12-09 row counts: spend 30 (fallback), value 90; clicks from both rows stay
  assert.equal(f1.spend, 30); assert.equal(f1.platform_value, 90);
  assert.ok(res.warnings.includes('entity_fx_missing'));
});

test('9 query validation and presets', async () => {
  const db = tempDb(); seedFx(db);
  const bad = async (query) => assert.rejects(buildAttributionTable(db, query, deps()), (e) => e.name === 'Error' && e.constructor.name === 'CommandQueryError');
  await bad({ store: 'nope' }); await bad({ range: 'bogus' }); await bad({ model: 'bogus' });
  await bad({ from: '2026-12-09', to: '2026-12-08' }); await bad({ from: '2026-10-01', to: '2026-12-02' }); await bad({ from: '2026-12-01' });
  await bad({ from: '2026-10-10', to: '2026-12-12' });
  const ok62 = await buildAttributionTable(db, { store: HOUSE, from: '2026-10-10', to: '2026-12-10' }, deps());
  assert.equal(ok62.range.per_store[HOUSE].from, '2026-10-10');
  const exp = { today: ['2026-12-10', '2026-12-10'], yesterday: ['2026-12-09', '2026-12-09'], '3d': ['2026-12-08', '2026-12-10'], '7d': ['2026-12-04', '2026-12-10'], '14d': ['2026-11-27', '2026-12-10'], '30d': ['2026-11-11', '2026-12-10'], mtd: ['2026-12-01', '2026-12-10'] };
  for (const [preset, [from, to]] of Object.entries(exp)) {
    const r = await buildAttributionTable(db, { store: HOUSE, range: preset }, deps());
    assert.deepEqual([r.range.per_store[HOUSE].from, r.range.per_store[HOUSE].to], [from, to], preset);
    assert.equal(r.range.preset, preset);
  }
  const custom = await buildAttributionTable(db, { store: HOUSE, from: '2026-12-01', to: '2026-12-03' }, deps());
  assert.equal(custom.range.preset, null); assert.equal(custom.range.from, '2026-12-01');
  // MTD at month start: nowIso on the 1st gives a single day
  const first = await buildAttributionTable(db, { store: HOUSE, range: 'mtd' }, deps({ nowIso: '2026-12-01T20:00:00Z' }));
  assert.equal(first.range.per_store[HOUSE].from, '2026-12-01');
});

test('10 today comes from raw funnel rows; the stale daily row is not double counted', async () => {
  const db = tempDb(); seedFx(db);
  seedFunnel(db, HOUSE, '2026-12-09', 'meta', 'C1', '', '', 5, 1, 0);
  seedFunnel(db, HOUSE, '2026-12-10', 'meta', 'C1', '', '', 999, 99, 99); // stale rollup for today
  const tp = db.prepare(`INSERT INTO tracking_touchpoints (store_slug, client_id, ts, kind, channel, utm_campaign, created_at) VALUES (?,?,?,'visit','meta','C1','')`);
  tp.run(HOUSE, 'a', ts('2026-12-10T10:00:00Z')); tp.run(HOUSE, 'b', ts('2026-12-10T11:00:00Z'));
  db.prepare(`INSERT INTO tracking_funnel_events (store_slug, client_id, ts, event, event_id, channel, utm_campaign, created_at) VALUES (?,?,?,?,?,'meta','C1','')`)
    .run(HOUSE, 'a', ts('2026-12-10T10:30:00Z'), 'atc', 'e1');
  db.prepare(`INSERT INTO tracking_funnel_events (store_slug, client_id, ts, event, event_id, channel, utm_campaign, created_at) VALUES (?,?,?,?,?,'meta','C1','')`)
    .run(HOUSE, 'a', ts('2026-12-10T10:40:00Z'), 'ic', 'e2');
  const res = await buildAttributionTable(db, { store: HOUSE, from: '2026-12-09', to: '2026-12-10' }, deps());
  const c1 = kid(chan(res, 'meta'), (r) => r.id === 'C1');
  assert.equal(c1.sessions, 7); assert.equal(c1.atc, 2); assert.equal(c1.ic, 1);
  const today = await buildAttributionTable(db, { store: HOUSE, range: 'today' }, deps());
  assert.equal(chan(today, 'meta').sessions, 2);
});

test('11 HTTP shape, available_stores, 20 s cache and nocache', async () => {
  const db = tempDb(); seedFx(db);
  const api = express.Router();
  mountAttribution(api, db, deps());
  const app = express(); app.use('/api', api);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/attribution/table`;
  try {
    const url = `${base}?store=adler-house&from=2026-12-08&to=2026-12-09`;
    const r1 = await fetch(url);
    assert.equal(r1.status, 200); assert.equal(r1.headers.get('cache-control'), 'no-store');
    const j1 = await r1.json();
    assert.equal(j1.available_stores.length, 2);
    assert.equal(j1.rows.length, 0);
    metaOrder(db, HOUSE, 'C1', '', '', 10);
    const j2 = await (await fetch(url)).json();
    assert.equal(j2.totals.purchases, 0); // served from cache
    const j3 = await (await fetch(`${url}&nocache=1`)).json();
    assert.equal(j3.totals.purchases, 1);
    assert.equal((await fetch(`${base}?store=nope`)).status, 400);
  } finally { await new Promise((r) => server.close(r)); }
});

// ── Part A1: attribution columns + backfill ─────────────────────────────────

function trackingDb() {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db); ensureAdsSchema(db); ensureMetaSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS stores (slug TEXT PRIMARY KEY, name TEXT NOT NULL, market TEXT NOT NULL, currency TEXT NOT NULL DEFAULT 'GBP', shopify_domain TEXT NOT NULL DEFAULT '', feed_domain TEXT NOT NULL DEFAULT '')`);
  const ins = db.prepare('INSERT OR IGNORE INTO stores (slug, name, market, currency, shopify_domain, feed_domain) VALUES (?,?,?,?,?,?)');
  ins.run(BAY, 'Adler Bay', 'UK', 'GBP', 'adlerbay.myshopify.com', 'adlerbay.com');
  ins.run(HOUSE, 'Adler House', 'US', 'USD', 'adlerhouse.myshopify.com', '');
  return db;
}
function seedTouch(db, t) {
  db.prepare(`INSERT INTO tracking_touchpoints (store_slug, client_id, ts, kind, channel, click_type, click_id,
               utm_source, utm_medium, utm_campaign, utm_content, utm_term, utm_id, referrer_host, landing_path, created_at)
              VALUES (?,?,?,'visit',?,?,?,?,?,?,?,?,?,?,?,'')`).run(
    t.store_slug || BAY, t.client_id || 'cl', t.ts, t.channel, t.click_type || '', t.click_id || '',
    t.utm_source || '', t.utm_medium || '', t.utm_campaign || '', t.utm_content || '', t.utm_term || '', t.utm_id || '',
    t.referrer_host || '', t.landing_path || '');
}

test('12 attributeAndStore writes first/last click columns; backfill V2 is idempotent', async () => {
  const db = trackingDb();
  const orderTs = ts('2026-12-05T12:00:00Z');
  const order = {
    id: 'gid://shopify/Order/700', name: '#700', processedAt: '2026-12-05T12:00:00Z', sourceName: 'web',
    currencyCode: 'GBP', currentSubtotalPriceSet: { shopMoney: { amount: '50', currencyCode: 'GBP' } },
    currentTotalTaxSet: { shopMoney: { amount: '0', currencyCode: 'GBP' } },
  };
  seedTouch(db, { ts: orderTs - 9 * 3600_000, channel: 'google', click_type: 'gclid', click_id: 'g1', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'G9', utm_content: 'G1' });
  seedTouch(db, { ts: orderTs - 5 * 3600_000, channel: 'email', utm_source: 'klaviyo', utm_medium: 'email', utm_campaign: 'NEWS' });
  seedTouch(db, { ts: orderTs - 3600_000, channel: 'meta', click_type: 'fbclid', click_id: 'fb', utm_source: 'facebook', utm_medium: 'paid', utm_campaign: 'MC', utm_term: 'MS', utm_content: 'MA' });
  attributeAndStore(db, { slug: BAY, market: 'UK' }, order, { pixelRow: { client_id: 'cl' } });
  const row = db.prepare('SELECT * FROM tracking_order_attribution WHERE order_id = ?').get('700');
  assert.equal(row.attr_v2, 1);
  assert.equal(row.first_click_channel, 'google'); assert.equal(row.first_click_campaign, 'G9'); assert.equal(row.first_click_adset, 'G1'); assert.equal(row.first_click_ad, '');
  assert.equal(row.first_click_ts, orderTs - 9 * 3600_000);
  assert.equal(row.last_click_channel, 'meta'); assert.equal(row.last_click_campaign, 'MC'); assert.equal(row.last_click_adset, 'MS'); assert.equal(row.last_click_ad, 'MA');
  assert.equal(row.last_paid_channel, 'meta'); assert.equal(row.attr_campaign, 'MC'); assert.equal(row.attr_adset, 'MS'); assert.equal(row.attr_ad, 'MA');

  // Legacy rows
  const ins = db.prepare(`INSERT INTO tracking_order_attribution (store_slug, order_id, order_ts, value, last_click_channel, last_paid_channel, path_json, first_touch_json, last_touch_json, attr_v, attr_v2)
    VALUES (?,?,?,?,?,?,?,?,?,1,0)`);
  const t1 = ts('2026-12-01T10:00:00Z'); const t2 = ts('2026-12-01T12:00:00Z');
  seedTouch(db, { ts: t1, client_id: 'x1', channel: 'google', click_type: 'gclid', click_id: 'g2', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'GA', utm_content: 'GB' });
  seedTouch(db, { ts: t2, client_id: 'x2', channel: 'meta', click_type: 'fbclid', click_id: 'f2', utm_source: 'facebook', utm_medium: 'paid', utm_campaign: 'MA1', utm_term: 'MA2', utm_content: 'MA3' });
  ins.run(BAY, 'L1', t2 + 1000, 10, 'meta', 'meta', JSON.stringify([{ ts: t1, channel: 'google' }, { ts: t2, channel: 'meta' }]), '{}', '{}');
  ins.run(BAY, 'L2', t2 + 2000, 10, 'meta', 'meta', '[]',
    JSON.stringify({ ts: 5, utm: { source: 'google', medium: 'cpc', campaign: 'FG', content: 'FGG' }, click_type: '', click_id: '' }),
    JSON.stringify({ ts: 6, utm: { source: 'facebook', medium: 'paid', campaign: 'LM', term: 'LS', content: 'LA' } }));
  const r1 = await backfillOrderAttributionV2(db, {});
  assert.equal(r1.processed, 2);
  const l1 = db.prepare('SELECT * FROM tracking_order_attribution WHERE order_id = ?').get('L1');
  assert.equal(l1.attr_v2, 1); assert.equal(l1.first_click_channel, 'google'); assert.equal(l1.first_click_campaign, 'GA'); assert.equal(l1.first_click_adset, 'GB');
  assert.equal(l1.last_click_campaign, 'MA1'); assert.equal(l1.last_click_adset, 'MA2'); assert.equal(l1.last_click_ad, 'MA3');
  const l2 = db.prepare('SELECT * FROM tracking_order_attribution WHERE order_id = ?').get('L2');
  assert.equal(l2.first_click_channel, 'google'); assert.equal(l2.first_click_campaign, 'FG'); assert.equal(l2.first_click_adset, 'FGG');
  assert.equal(l2.last_click_campaign, 'LM'); assert.equal(l2.last_click_ad, 'LA');
  assert.equal((await backfillOrderAttributionV2(db, {})).processed, 0);
});

// ── Part C: optional Meta ATC / IC forwarding ───────────────────────────────

const HOUSE_SHOP = 'adlerhouse.myshopify.com';
const BAY_SHOP = 'adlerbay.myshopify.com';
function lookupStore(db, domain) {
  return db.prepare('SELECT slug, name, market, currency, shopify_domain, feed_domain FROM stores WHERE shopify_domain = ?').get(domain) || null;
}
function postPixel(db, body) {
  const res = { _status: 200, status(c) { this._status = c; return this; }, json() { return this; }, set() { return this; }, end() { return this; } };
  handlePixelPost(db, { body, headers: { origin: '' }, ip: '203.0.113.9', socket: { remoteAddress: '203.0.113.9' } }, res,
    { pixelRateLimit: () => true, getStoreByDomain: lookupStore });
  return res;
}
const metaRows = (db, kind) => db.prepare('SELECT * FROM tracking_meta_events WHERE kind = ? ORDER BY id').all(kind);
const atcBody = (over = {}) => ({
  shop: HOUSE_SHOP, event: 'atc', event_id: 'atc-1', client_id: 'cid1', product_id: '111', variant_id: '222', quantity: 1,
  value: '25.00', currency: 'USD', user_agent: 'UA/1.0', fbclid: 'abc123', fbp: 'fb.1.100.200', consent_marketing: '1', ...over,
});
const icBody = (over = {}) => ({
  shop: HOUSE_SHOP, event: 'checkout_started', checkout_token: 'tok-9', client_id: 'cid1', value: '80.00', currency: 'USD', user_agent: 'UA/1.0', consent_marketing: '1', ...over,
});
function setFlags(db, slug, { atc = 0, ic = 0, dataset = '123', code = 'TEST1' } = {}) {
  db.prepare('UPDATE tracking_meta_config SET forward_atc=?, forward_ic=?, dataset_id=?, test_event_code=? WHERE store_slug=?').run(atc, ic, dataset, code, slug);
}
function capture() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ events_received: 1, fbtrace_id: 'x' }) };
  };
  return { calls, fetchImpl };
}

test('13 Meta ATC/IC forwarding is off by default, consented, deduped and sent with the right names', async () => {
  const saved = process.env.META_ACCESS_TOKEN;
  delete process.env.META_ACCESS_TOKEN_ADLER_HOUSE; delete process.env.META_ACCESS_TOKEN_ADLER_BAY;
  process.env.META_ACCESS_TOKEN = 'tok-test';
  try {
    const db = trackingDb();
    // (a) defaults off
    for (const s of [HOUSE, BAY]) {
      const c = db.prepare('SELECT forward_atc, forward_ic FROM tracking_meta_config WHERE store_slug = ?').get(s);
      assert.deepEqual({ ...c }, { forward_atc: 0, forward_ic: 0 });
    }
    assert.equal(postPixel(db, atcBody())._status, 200);
    assert.equal(postPixel(db, icBody())._status, 200);
    assert.equal(metaRows(db, 'atc').length + metaRows(db, 'ic').length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM tracking_funnel_events').get().n, 2);

    // (b) flag on
    setFlags(db, HOUSE, { atc: 1, ic: 1 });
    postPixel(db, atcBody({ event_id: 'atc-2' }));
    const atc = metaRows(db, 'atc');
    assert.equal(atc.length, 1);
    assert.equal(atc[0].order_id, 'atc-2'); assert.equal(atc[0].status, 'queued');
    const ud = JSON.parse(atc[0].user_data_json);
    assert.equal(ud.client_ip_address, '203.0.113.9'); assert.equal(ud.client_user_agent, 'UA/1.0');
    assert.ok(ud.fbc.startsWith('fb.1.') && ud.fbc.endsWith('.abc123')); assert.equal(ud.fbp, 'fb.1.100.200');
    assert.equal(ud.em, undefined); assert.equal(ud.ph, undefined);
    const cd = JSON.parse(atc[0].custom_data_json);
    assert.equal(cd.value, 25); assert.deepEqual(cd.content_ids, ['shopify_gb_111_222']);
    postPixel(db, atcBody({ event_id: 'atc-2' }));
    assert.equal(metaRows(db, 'atc').length, 1);
    postPixel(db, icBody({ checkout_token: 'tok-10' }));
    postPixel(db, icBody({ checkout_token: 'tok-10' }));
    const ic = metaRows(db, 'ic');
    assert.equal(ic.length, 1); assert.equal(ic[0].order_id, 'tok-10');

    // (c) gates
    db.exec(`DELETE FROM tracking_meta_events`);
    setFlags(db, BAY, { atc: 1, ic: 1 });
    postPixel(db, atcBody({ shop: BAY_SHOP, event_id: 'uk-1', consent_marketing: '' }));
    assert.equal(metaRows(db, 'atc').length, 1); // R108: UK with no cookie answer is forwarded (banner off)
    postPixel(db, atcBody({ shop: BAY_SHOP, event_id: 'uk-2', consent_marketing: '1' }));
    assert.equal(metaRows(db, 'atc').length, 2); // UK with explicit consent
    postPixel(db, atcBody({ shop: BAY_SHOP, event_id: 'uk-3', consent_decision: 'declined' }));
    assert.equal(metaRows(db, 'atc').length, 2); // UK explicit decline is never forwarded
    db.exec(`DELETE FROM tracking_meta_events`);
    postPixel(db, atcBody({ event_id: 'no-consent', consent_marketing: '0' }));
    postPixel(db, atcBody({ event_id: 'no-ua', user_agent: '' }));
    assert.equal(metaRows(db, 'atc').length, 0);
    setFlags(db, HOUSE, { atc: 1, ic: 1, dataset: '' });
    postPixel(db, atcBody({ event_id: 'no-dataset' }));
    assert.equal(metaRows(db, 'atc').length, 0);
    assert.equal(forwardFunnelToMeta(db, { slug: HOUSE, market: 'US' }, { kind: 'atc', body: atcBody() }), 'not_ready');
    assert.equal(forwardFunnelToMeta(db, { slug: 'unknown', market: 'US' }, { kind: 'atc', body: atcBody() }), 'off');

    // (d) queue: event names, ordering, flag-off
    setFlags(db, HOUSE, { atc: 1, ic: 1 });
    postPixel(db, atcBody({ event_id: 'q-atc' }));
    postPixel(db, icBody({ checkout_token: 'q-ic' }));
    db.prepare(`UPDATE tracking_meta_events SET created_at = '2026-01-01T00:00:00.000Z'`).run();
    db.prepare(`INSERT INTO tracking_meta_events (store_slug, order_id, kind, event_time, value, currency, user_data_json, custom_data_json, status, created_at, updated_at)
      VALUES (?, '5551', 'order', ?, 10, 'USD', '{"client_user_agent":"x"}', '{"value":10}', 'queued', '2026-12-01T00:00:00.000Z', '')`).run(HOUSE, Math.floor(Date.now() / 1000));
    const first = capture();
    await runMetaQueue(db, HOUSE, { fetchImpl: first.fetchImpl, limit: 1 });
    assert.equal(first.calls.length, 1);
    assert.equal(first.calls[0].data[0].event_name, 'Purchase'); assert.equal(first.calls[0].data[0].event_id, '5551');
    const rest = capture();
    await runMetaQueue(db, HOUSE, { fetchImpl: rest.fetchImpl, limit: 10 });
    const sent = rest.calls.map((c) => [c.data[0].event_name, c.data[0].event_id]).sort();
    assert.deepEqual(sent, [['AddToCart', 'q-atc'], ['InitiateCheckout', 'q-ic']]);
    // flag off leaves queued funnel rows unsent
    postPixel(db, atcBody({ event_id: 'late-atc' }));
    setFlags(db, HOUSE, { atc: 0, ic: 1 });
    const off = capture();
    await runMetaQueue(db, HOUSE, { fetchImpl: off.fetchImpl });
    assert.equal(off.calls.length, 0);
    assert.equal(db.prepare(`SELECT status FROM tracking_meta_events WHERE order_id='late-atc'`).get().status, 'queued');

    // (e) status
    const st = metaStatus(db, HOUSE);
    assert.ok(st.recent.every((r) => r.kind === 'order' || r.kind === 'test'));
    assert.equal(st.funnel.atc.queued, 1); assert.equal(st.funnel.atc.test_sent, 1); assert.equal(st.funnel.ic.test_sent, 1);

    // builder
    const ev = buildFunnelCapiEvent({ kind: 'ic', eventId: 'e', eventTimeSec: 1, value: 3, currency: 'usd' });
    assert.equal(ev.event_name, 'InitiateCheckout'); assert.deepEqual(ev.custom_data, { value: 3, currency: 'USD' });

    // (f) pixel template
    const js = buildPixelJs('x');
    assert.ok(js.includes('// R78: adds product_added_to_cart + checkout value'));
    assert.ok(js.includes('// R80: adds fbp/fbc to add-to-cart + checkout events'));
    const fn = js.slice(js.indexOf('async function postFunnelEvent'), js.indexOf("analytics.subscribe('checkout_started'"));
    assert.ok(fn.includes('fbp: _fbp'));
    assert.doesNotThrow(() => new Function('analytics', 'init', 'browser', 'customerPrivacy', js));
  } finally {
    if (saved === undefined) delete process.env.META_ACCESS_TOKEN; else process.env.META_ACCESS_TOKEN = saved;
  }
});

test('14 wiring checks', () => {
  const app = read('src/App.jsx');
  assert.match(fs.readFileSync('src/route.js', 'utf8'), /SECTIONS = \[[^\]]*'attribution'/);
  assert.ok(app.includes('<AttributionPage />'));
  const shell = read('src/Shell.jsx');
  assert.ok(/\['command', 'Command Center', 'radar'\], \['attribution', 'Attribution', 'chart'\]/.test(shell));
  assert.match(shell, /'command', 'attribution'\]\.includes\(section\)/);
  const meta = read('src/tracking/MetaCapiSection.jsx');
  assert.ok(meta.includes('forward_atc') && meta.includes('forward_ic'));
  assert.ok(!meta.includes('JSON.stringify'));
  const css = read('src/styles.css');
  const block = css.slice(css.indexOf('/* R80 attribution */'));
  assert.ok(block.length > 30);
  const selectors = block.split('\n').filter((l) => /\{\s*$|\{.*\}/.test(l) && !l.startsWith('@media') && !l.startsWith('/*'));
  for (const l of selectors) {
    const sel = l.slice(0, l.indexOf('{')).trim();
    for (const part of sel.split(',')) assert.match(part.trim(), /^(\.at-|\.at\b)/, part);
  }
  const appJs = read('server/app.js');
  assert.ok(appJs.includes("import { mountAttribution } from './metrics/attributionRoutes.js';"));
  assert.ok(appJs.includes('mountAttribution(api, db'));
});
