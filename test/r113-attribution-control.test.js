// R113: purchases on the right campaign, and budgets / pause from the Attribution page.
// Every Google, Meta and Composio call is mocked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { orderTouches, mergeOrderTouches } from '../server/tracking/orderTouches.js';
import { attributeAndStore, classifyOrderTouch } from '../server/tracking/attribution.js';
import { syncClickCampaigns } from '../server/tracking/clickCampaigns.js';
import { backfillMissingCampaigns } from '../server/tracking/funnelMaintenance.js';
import { loadCampaignMap, resolvePath } from '../server/tracking/campaignMap.js';
import { upsertEntityRows } from '../server/metrics/entities.js';
import { buildAttributionTable } from '../server/metrics/attributionTable.js';
import { mountAttribution } from '../server/metrics/attributionRoutes.js';
import { googleSettings, metaSettings, saveSettings, syncGoogleSettings, syncMetaSettings } from '../server/ads/campaignSettings.js';
import { setAdBudget, setAdStatus, STATUS_SLUG } from '../server/ads/adControl.js';
import { metaAccess, metaList, metaRequest } from '../server/meta/access.js';
import { syncStoreRecent } from '../server/metrics/syncJobs.js';

process.env.COMPOSIO_TRANSPORT = 'rest';
process.env.NODE_ENV = 'test';
delete process.env.COMPOSIO_API_KEY;
for (const k of Object.keys(process.env)) if (k.startsWith('META_ACCESS_TOKEN')) delete process.env[k];

const S = 'adler-house';
const NOW = '2026-12-10T20:00:00Z';
const T = Date.parse('2026-12-09T20:00:00Z');
const GCLID = 'Cj0KCQiA_test-gclid_0123456789abcdefXYZ';
const PMAX = '23000000001'; const SHOP = '23000000002'; const GROUP = '190000000001'; const CREATIVE = '780000000001';

function db() {
  const d = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r113-')) });
  d.prepare(`INSERT OR REPLACE INTO ads_accounts (store_slug, channel, customer_id, ads_currency, composio_googleads_account, enabled, created_at, updated_at)
    VALUES (?, 'google', '123-456-7890', 'CAD', 'googleads_test', 1, ?, ?)`).run(S, NOW, NOW);
  d.prepare('DELETE FROM meta_launch_settings WHERE store_slug = ?').run(S);
  return d;
}
function metaAccount(d) {
  const cols = d.prepare('PRAGMA table_info(meta_launch_settings)').all().filter((c) => c.notnull && c.dflt_value == null && !['store_slug', 'ad_account_id'].includes(c.name)).map((c) => c.name);
  d.prepare(`INSERT INTO meta_launch_settings (store_slug, ad_account_id${cols.map((c) => `, ${c}`).join('')}) VALUES (?, 'act_555'${cols.map(() => ", ''").join('')})`).run(S);
}
const entity = (d, ch, level, id, parent, name, spend = 0, date = '2026-12-09') => upsertEntityRows(d, `metrics_${ch}_entities_daily`, [{
  store_slug: S, date, level, entity_id: id, parent_id: parent, name, spend, clicks: 1, currency: 'USD', spend_store: spend, store_currency: 'USD', platform_value_store: 0,
}]);
function order(d, o) {
  const row = { store_slug: S, order_id: 'o1', order_ts: T, value: 100, window_days: 7, attr_v2: 1, last_paid_channel: 'google', last_click_channel: 'google', first_click_channel: 'google', ...o };
  const k = Object.keys(row);
  d.prepare(`INSERT INTO tracking_order_attribution (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...Object.values(row));
}
const getOrder = (d, id = 'o1') => d.prepare('SELECT * FROM tracking_order_attribution WHERE order_id = ?').get(id);
const table = (d, q = {}) => buildAttributionTable(d, { store: S, range: '3d', nocache: '1', ...q }, { nowIso: NOW, adControl: { env: ON } });
const ON = { GOOGLE_ADS_WRITES: '1', META_ADS_WRITES: '1' };
const code = async (p) => { try { await p; return 'ok'; } catch (e) { return e.code || e.message; } };

// ── Purchases → campaign ─────────────────────────────────────────────────────

test('an order with no pixel visit is matched from its own landing page', () => {
  const d = db();
  const o = {
    id: 'gid://shopify/Order/9001', createdAt: '2026-12-09T20:00:00Z', currencyCode: 'USD', totalPriceSet: { shopMoney: { amount: '90.00' } },
    customerJourneySummary: { lastVisit: { landingPage: `https://x.com/products/a?gclid=${GCLID}&gad_source=1&gad_campaignid=${PMAX}`, occurredAt: '2026-12-09T19:00:00Z' } },
  };
  const touches = orderTouches(o);
  assert.equal(touches.length, 1);
  assert.equal(touches[0].gad_campaignid, PMAX);
  attributeAndStore(d, { slug: S }, o);
  const row = d.prepare('SELECT last_paid_channel, attr_campaign, attr_match FROM tracking_order_attribution').get();
  assert.deepEqual({ ...row }, { last_paid_channel: 'google', attr_campaign: PMAX, attr_match: 'order' });
});

test('order evidence: the same click is enriched, not counted twice', () => {
  const opts = { orderTs: T, windowDays: 7, classify: classifyOrderTouch, isPaid: (c) => c === 'google' || c === 'meta' };
  const at = (iso) => orderTouches({ customerJourneySummary: { lastVisit: { landingPage: `https://x.com/?gclid=${GCLID}&gad_campaignid=${PMAX}`, occurredAt: iso } } });
  const seen = { ts: T - 3_600_000, channel: 'google', click_type: 'gclid', click_id: GCLID, utm_campaign: '' };
  const merged = mergeOrderTouches([seen], at('2026-12-09T19:00:00Z'), opts);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].gad_campaignid, PMAX, 'the visit we already had now knows its campaign');
});

test("Google's click log names the campaign; a second run costs nothing", async () => {
  const d = db();
  order(d, { last_paid_click_id: GCLID, last_paid_click_type: 'gclid', last_paid_ts: T - 3_600_000 });
  const asked = [];
  const searchGaqlImpl = async (q) => { asked.push(q); return [{ clickView: { gclid: GCLID }, campaign: { id: PMAX }, adGroup: { id: '0' } }]; };
  const r = await syncClickCampaigns(d, S, { searchGaqlImpl, adsMock: false, nowIso: NOW });
  assert.equal(r.found, 1);
  assert.match(asked[0], /FROM click_view WHERE segments\.date = '2026-12-09'/);
  const o = getOrder(d);
  assert.deepEqual([o.attr_campaign, o.attr_adset, o.attr_match, o.last_click_campaign], [PMAX, '', 'click_log', PMAX], 'PMax has no ad group');
  await syncClickCampaigns(d, S, { searchGaqlImpl, adsMock: false, nowIso: NOW });
  assert.equal(asked.length, 1);
});

test('a click Google does not know is tried a few times, then left alone; bad IDs are never sent', async () => {
  const d = db();
  order(d, { last_paid_click_id: GCLID, last_paid_click_type: 'gclid', last_paid_ts: T });
  order(d, { order_id: 'o2', last_paid_click_id: "x' OR 1=1", last_paid_click_type: 'gclid', last_paid_ts: T });
  let n = 0;
  const run = () => syncClickCampaigns(d, S, { searchGaqlImpl: async (q) => { n++; assert.ok(!q.includes('OR')); return []; }, adsMock: false, nowIso: NOW });
  for (let i = 0; i < 6; i++) await run();
  assert.equal(n, 3);
  assert.equal(getOrder(d).attr_campaign, '');
});

test('an order saved as direct although it carried a Google click in the window is Google; an old click is not', async () => {
  const d = db();
  const q = d.prepare(`INSERT INTO tracking_upload_queue (store_slug, order_id, event_type, click_id, click_id_type, click_ts, created_at, updated_at) VALUES (?, ?, 'conversion', ?, 'gclid', ?, ?, ?)`);
  for (const [id, days] of [['near', 2], ['old', 20]]) {
    order(d, { order_id: id, last_paid_channel: 'direct', last_click_channel: 'direct', first_click_channel: 'direct' });
    q.run(S, id, GCLID, String(T - days * 86_400_000), NOW, NOW);
  }
  await syncClickCampaigns(d, S, { searchGaqlImpl: async () => [{ clickView: { gclid: GCLID }, campaign: { id: SHOP }, adGroup: { id: GROUP } }], adsMock: false, nowIso: NOW });
  assert.deepEqual([getOrder(d, 'near').last_paid_channel, getOrder(d, 'near').attr_campaign, getOrder(d, 'near').last_click_channel], ['google', SHOP, 'direct']);
  assert.equal(getOrder(d, 'old').last_paid_channel, 'direct');
});

test('filling a missing Google campaign never writes it on an email last click', () => {
  const d = db();
  order(d, { last_click_channel: 'email', last_paid_click_id: GCLID, last_paid_click_type: 'gclid', last_paid_ts: T - 1000 });
  d.prepare(`INSERT INTO tracking_touchpoints (store_slug, client_id, ts, channel, click_type, click_id, utm_campaign) VALUES (?, 'c', ?, 'google', 'gclid', ?, ?)`).run(S, T - 1000, GCLID, PMAX);
  backfillMissingCampaigns(d, S);
  assert.deepEqual([getOrder(d).attr_campaign, getOrder(d).last_click_campaign], [PMAX, '']);
});

test('campaign map: creative id → ad group → campaign, unique names → id, repeated names stay as they are', () => {
  const d = db();
  entity(d, 'google', 'campaign', SHOP, '', 'Shopping US'); entity(d, 'google', 'campaign', PMAX, '', 'Twin'); entity(d, 'google', 'campaign', '23000000003', '', 'Twin');
  entity(d, 'google', 'adset', GROUP, SHOP, 'All products'); entity(d, 'google', 'ad', CREATIVE, GROUP, '');
  const m = loadCampaignMap(d, S, 'google');
  assert.deepEqual(resolvePath(m, 'google', SHOP, CREATIVE, ''), [SHOP, GROUP, '']);
  assert.deepEqual(resolvePath(m, 'google', '', CREATIVE, ''), [SHOP, GROUP, '']);
  assert.deepEqual(resolvePath(m, 'google', 'shopping+us', '', ''), [SHOP, '', '']);
  assert.deepEqual(resolvePath(m, 'google', 'Twin', '', ''), ['Twin', '', '']);
  assert.deepEqual(resolvePath(m, 'google', PMAX, GROUP, ''), [PMAX, '', ''], 'a known campaign wins over a stray ad group');
});

// ── Table ────────────────────────────────────────────────────────────────────

test('table: purchases land on the campaign, budgets show, an active campaign stays with zero spend', async () => {
  const d = db();
  entity(d, 'google', 'campaign', SHOP, '', 'Shopping US', 50); entity(d, 'google', 'adset', GROUP, SHOP, 'All products', 50); entity(d, 'google', 'ad', CREATIVE, GROUP, '', 50);
  order(d, { attr_campaign: SHOP, attr_adset: CREATIVE });
  order(d, { order_id: 'o2' });
  d.prepare("INSERT INTO pnl_order_refunds (store_slug, refund_id, order_id, day, amount) VALUES (?, 'r1', 'o1', '2026-12-10', 40)").run(S);
  saveSettings(d, S, 'google', googleSettings([
    { campaign: { id: SHOP, name: 'Shopping US', status: 'ENABLED' }, campaignBudget: { amountMicros: '4050000', period: 'DAILY' } },
    { campaign: { id: PMAX, name: 'PMax', status: 'ENABLED', maximizeConversionValue: { targetRoas: 2 } }, campaignBudget: { amountMicros: '55950000', period: 'DAILY' } },
    { campaign: { id: '9', name: 'Old', status: 'PAUSED' }, campaignBudget: { amountMicros: '1000000', period: 'DAILY' } },
  ], 'CAD'), NOW);
  const t = await table(d);
  const g = t.rows.find((r) => r.channel === 'google');
  const by = Object.fromEntries(g.children.map((c) => [c.name, c]));
  assert.deepEqual([by['Shopping US'].purchases, by['Shopping US'].revenue, by['Shopping US'].budget, by['Shopping US'].budget_currency, by['Shopping US'].status], [1, 60, 4.05, 'CAD', 'active']);
  assert.equal(by['Shopping US'].children.find((c) => c.id === GROUP).purchases, 1, 'the creative id became its ad group');
  assert.equal(by.PMax.budget, 55.95); assert.equal(by.PMax.target_roas, 2);
  assert.equal(by.Old, undefined, 'paused with no activity stays hidden');
  assert.deepEqual([g.budget, g.budget_sum], [60, true]);
  assert.deepEqual(t.match, { orders: 2, matched: 1 });
  assert.equal(t.controls[S].google, '');
  assert.match(t.controls[S].meta, /No Meta ad account/);
});

test('Meta settings: cents, ad set budgets add up on the campaign, currencies without cents', async () => {
  const list = [{ id: '1', name: 'ABO', status: 'ACTIVE', adsets: { data: [{ id: '11', name: 'A', status: 'ACTIVE', daily_budget: '2000' }, { id: '12', name: 'B', status: 'ACTIVE', daily_budget: '3050' }, { id: '13', name: 'C', status: 'PAUSED', daily_budget: '900' }] } }];
  assert.equal(metaSettings([{ id: '1', status: 'ACTIVE', daily_budget: '5000' }], 'JPY')[0].budget, 5000);
  const d = db();
  saveSettings(d, S, 'meta', metaSettings(list, 'USD'), NOW);
  const m = (await table(d)).rows.find((r) => r.channel === 'meta').children[0];
  assert.deepEqual([m.budget, m.budget_sum, m.children.length], [50.5, true, 2]);
});

// ── Controls ─────────────────────────────────────────────────────────────────

function googleMock(status = 'ENABLED') {
  const calls = []; let now = status;
  return { calls, deps: { env: ON, nowIso: NOW,
    searchGaqlImpl: async (q) => { calls.push('read'); return [{ campaign: { id: PMAX, name: 'PMax', status: now }, campaignBudget: { resourceName: 'customers/1234567890/campaignBudgets/9', amountMicros: '50000000', period: 'DAILY' } }]; },
    mutateImpl: async (a) => { calls.push(a.validate_only ? 'validate' : 'write'); },
    mutateStatusImpl: async (a) => { calls.push([a.validate_only ? 'validate' : 'write', a.operations]); if (!a.validate_only) now = a.operations[0].update.status === 'paused' ? 'PAUSED' : 'ENABLED'; } } };
}

test('Google: budget and pause are off without the flag, and update the saved row when on', async () => {
  const d = db();
  saveSettings(d, S, 'google', [{ level: 'campaign', id: PMAX, name: 'PMax', status: 'active', budget: 50, budget_kind: 'daily', currency: 'CAD' }], NOW);
  const saved = () => d.prepare('SELECT status, budget FROM ads_entity_settings').get();
  const m = googleMock();
  const body = { store: S, channel: 'google', id: PMAX };
  assert.equal(await code(setAdBudget(d, { ...body, to_value: 60 }, { ...m.deps, env: {} })), 'writes_off');
  assert.equal(await code(setAdStatus(d, { ...body, status: 'paused' }, { ...m.deps, env: {} })), 'writes_off');
  assert.equal(m.calls.length, 0);
  assert.equal((await setAdBudget(d, { ...body, to_value: 60, expect_from: 50 }, m.deps)).to_value, 60);
  assert.equal(saved().budget, 60);
  m.calls.length = 0;
  const out = await setAdStatus(d, { ...body, status: 'paused' }, m.deps);
  assert.deepEqual([out.status, out.verified, saved().status], ['paused', true, 'paused']);
  assert.deepEqual(m.calls, ['read', ...['validate', 'write'].map((k) => [k, [{ operation_type: 'update', update: { resource_name: `customers/1234567890/campaigns/${PMAX}`, status: 'paused' } }]]), 'read']);
  assert.equal(await code(setAdStatus(d, { ...body, status: 'paused' }, m.deps)), 'no_change');
  assert.equal(await code(setAdStatus(d, { ...body, status: 'removed' }, m.deps)), 'bad_request');
  assert.equal(await code(setAdStatus(d, { ...body, level: 'adset', status: 'paused' }, m.deps)), 'bad_request');
  assert.deepEqual(d.prepare("SELECT kind FROM pnl_change_log WHERE source = 'desk-live' ORDER BY id").all().map((r) => r.kind), ['budget', 'pause']);
  assert.equal(STATUS_SLUG, 'GOOGLEADS_MUTATE_CAMPAIGNS');
});

/** Composio Connect mock: answers COMPOSIO_PROXY_EXECUTE as the Graph API would. */
function composioMeta(objects, { connected = true } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const { name, arguments: a } = JSON.parse(init.body).params;
    assert.match(String(url), /composio/); assert.equal(name, 'COMPOSIO_PROXY_EXECUTE'); assert.equal(a.toolkit_slug, 'metaads');
    const p = a.endpoint.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+\//, '');
    calls.push([a.method, p, a.body]);
    let payload;
    if (!connected) payload = { successful: false, error: "No active connection found for toolkit(s) 'metaads' in this session" };
    else {
      let data = objects[p];
      if (a.method === 'POST') { if (!a.body.execution_options) Object.assign(objects[p], a.body); data = { success: true }; }
      if (typeof data === 'function') data = data(a);
      payload = { successful: true, data: data === 'BIG' ? { status: 200, data: 'preview…', remote_file_info: {} } : { status: data ? 200 : 404, data: data || { error: { message: 'nope', code: 100 } } } };
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } }), { status: 200 });
  };
  return { calls, fetchImpl, deps: { env: ON, nowIso: NOW, fetchImpl } };
}
async function withComposio(fn) { process.env.COMPOSIO_API_KEY = 'ck_test'; try { return await fn(); } finally { delete process.env.COMPOSIO_API_KEY; } }

test('Meta through Composio: ad set budget in cents, pause, and the guards', () => withComposio(async () => {
  const d = db(); metaAccount(d);
  const mk = () => ({
    act_555: { id: 'act_555', currency: 'USD' },
    11: { id: '11', name: 'Set A', status: 'ACTIVE', daily_budget: '2000', account_id: '555', campaign_id: '1' },
    1: { id: '1', name: 'ABO', status: 'ACTIVE', account_id: '555' },
    77: { id: '77', name: 'Other', status: 'ACTIVE', daily_budget: '2000', account_id: '999' },
  });
  saveSettings(d, S, 'meta', [{ level: 'adset', id: '11', parent: '1', name: 'Set A', status: 'active', budget: 20, budget_kind: 'daily', currency: 'USD' }], NOW);
  const m = composioMeta(mk());
  const at = (id, level = 'adset') => ({ store: S, channel: 'meta', level, id });
  const out = await setAdBudget(d, { ...at('11'), to_value: 30, expect_from: 20 }, m.deps);
  assert.deepEqual([out.from_value, out.to_value, out.currency, out.verified], [20, 30, 'USD', true]);
  assert.deepEqual(m.calls.filter((c) => c[0] === 'POST').map((c) => c[2]), [{ daily_budget: 3000, execution_options: ['validate_only'] }, { daily_budget: 3000 }]);
  assert.equal(d.prepare('SELECT budget FROM ads_entity_settings').get().budget, 30);
  assert.equal(await code(setAdBudget(d, { ...at('11'), to_value: 40 }, m.deps)), 'too_soon');
  assert.equal((await setAdStatus(d, { ...at('11'), status: 'paused' }, m.deps)).status, 'paused');

  const w = composioMeta(mk());
  assert.equal(await code(setAdBudget(d, { ...at('1', 'campaign'), to_value: 30 }, w.deps)), 'budget_elsewhere');
  assert.equal(await code(setAdBudget(d, { ...at('77', 'campaign'), to_value: 30 }, w.deps)), 'wrong_account');
  assert.equal(await code(setAdStatus(d, { ...at('77', 'campaign'), status: 'paused' }, w.deps)), 'wrong_account');
  assert.equal(await code(setAdBudget(d, { ...at('77', 'campaign'), to_value: 30 }, { ...w.deps, env: {} })), 'writes_off');
  assert.equal(w.calls.filter((c) => c[0] === 'POST').length, 0, 'a refused change writes nothing');
  assert.equal(await code(setAdBudget(d, { ...at('12'), to_value: 30 }, composioMeta({}, { connected: false }).deps)), 'not_configured');
}));

test('Meta access: own token first, Composio when the token is refused, small pages when a page is too large', () => withComposio(async () => {
  const c = composioMeta({ act_555: { currency: 'USD' }, 'act_555/campaigns': (a) => (Number(a.parameters.find((p) => p.name === 'limit').value) > 25 ? 'BIG' : { data: [{ id: '1' }] }) });
  assert.deepEqual(await metaList(metaAccess('some-store'), '/act_555/campaigns', { limit: '100' }, c.fetchImpl), [{ id: '1' }]);
  const graph = [];
  const both = async (url, init) => {
    if (!String(url).includes('graph.facebook.com')) return c.fetchImpl(url, init);
    graph.push(url);
    return new Response(JSON.stringify({ error: { message: 'no ads_management', code: 200 } }), { status: 403 });
  };
  assert.equal((await metaRequest({ token: 'T', composio: true }, '/act_555', {}, both)).currency, 'USD');
  assert.equal(graph.length, 1);
  await assert.rejects(metaRequest({ token: 'T', composio: false }, '/act_555', {}, both), /ads_management/);
}));

test('Meta not connected: skipped after one call, never an error', () => withComposio(async () => {
  const d = db(); metaAccount(d);
  const m = composioMeta({}, { connected: false });
  const { results } = await syncStoreRecent(d, S, { nowIso: NOW, googleLevels: [], fetchImpl: m.fetchImpl, adsMock: true, pnlDesk: false, fxFetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(results.meta_spend.reason, 'meta_not_connected');
  assert.equal(results.meta_entities, undefined);
  assert.equal(m.calls.length, 1);
  assert.equal(d.prepare("SELECT status FROM metrics_sync_state WHERE job = 'meta_spend'").get().status, 'skipped');
  assert.equal((await syncMetaSettings(d, S, { fetchImpl: m.fetchImpl })).status, 'skipped');
}));

test('Google settings sync keeps the last good rows when Google fails', async () => {
  const d = db();
  await syncGoogleSettings(d, S, { adsMock: false, nowIso: NOW, searchGaqlImpl: async () => [{ campaign: { id: PMAX, name: 'PMax', status: 'ENABLED' }, campaign_budget: { amount_micros: 1e6 } }] });
  assert.equal((await syncGoogleSettings(d, S, { adsMock: false, searchGaqlImpl: async () => { throw new Error('quota'); } })).status, 'error');
  assert.equal(d.prepare('SELECT budget FROM ads_entity_settings').get().budget, 1);
});

test('routes: a change shows on the next table read, a refusal is plain text', async () => {
  const d = db();
  saveSettings(d, S, 'google', [{ level: 'campaign', id: PMAX, name: 'PMax', status: 'active', budget: 50, budget_kind: 'daily', currency: 'CAD' }], NOW);
  const router = express.Router(); router.use(express.json());
  mountAttribution(router, d, { nowIso: NOW, adControl: googleMock().deps });
  const app = express(); app.use('/api', router);
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  const call = async (p, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/attribution/${p}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}); return [r.status, await r.json()]; };
  const budget = async () => (await call(`table?store=${S}&range=today`))[1].rows[0].children[0].budget;
  try {
    assert.equal(await budget(), 50);
    assert.equal((await call('budget', { store: S, channel: 'google', id: PMAX, to_value: 70 }))[0], 200);
    assert.equal(await budget(), 70);
    const [status, body] = await call('budget', { store: S, channel: 'tiktok', id: PMAX, to_value: 70 });
    assert.equal(status, 400); assert.match(body.error, /Google and Meta/);
  } finally { server.close(); }
});
