import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { buildMultiExecuteArgs, mcpExecuteTool } from '../server/ads/composioMcp.js';
import { merchantExecute } from '../server/labelizer/merchant.js';
import { executeTracking } from '../server/tracking/composio.js';
import { ensureLabelizerSchema } from '../server/labelizer/schema.js';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { processQueueRow } from '../server/tracking/queue.js';

// Consumer ck_ key => MCP transport (same rule the Ads dashboard sync uses).
function useMcpKey() {
  process.env.COMPOSIO_API_KEY = 'ck_test_key';
  delete process.env.COMPOSIO_TRANSPORT;
}

// Fake Composio Connect endpoint: records each JSON-RPC body, answers like
// COMPOSIO_MULTI_EXECUTE_TOOL ({ data: { results: [{ index, tool_slug, response }] } }).
function fakeConnect(responseFor = () => ({ successful: true, data: { ok: 1 } }), extra = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url: String(url), body, headers: opts.headers });
    const item = body.params.arguments.tools[0];
    const payload = {
      successful: true,
      data: { results: [{ index: 0, tool_slug: item.tool_slug, response: responseFor(item) }], error_count: 0, ...extra },
    };
    const envelope = { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } };
    return { ok: true, status: 200, text: async () => `data: ${JSON.stringify(envelope)}\n\n` };
  };
  return { calls, fetchImpl };
}

test('buildMultiExecuteArgs matches the COMPOSIO_MULTI_EXECUTE_TOOL schema', () => {
  const args = buildMultiExecuteArgs('GOOGLE_MERCHANT_LIST_PRODUCTS', { parent_account_name: 'accounts/1' });
  assert.deepEqual(Object.keys(args).sort(), ['current_step', 'session_id', 'sync_response_to_workbench', 'thought', 'tools']);
  assert.equal(args.sync_response_to_workbench, false);
  assert.deepEqual(args.tools, [{ tool_slug: 'GOOGLE_MERCHANT_LIST_PRODUCTS', arguments: { parent_account_name: 'accounts/1' } }]);
});

test('merchantExecute (ck_ key) calls COMPOSIO_MULTI_EXECUTE_TOOL over MCP with the real slug + args', async () => {
  useMcpKey();
  const { calls, fetchImpl } = fakeConnect(() => ({ successful: true, data: { resources: [{ offerId: 'a' }] } }));
  const data = await merchantExecute('GOOGLE_MERCHANT_LIST_PRODUCTS', { parent_account_name: 'accounts/42' }, {}, {}, fetchImpl);
  assert.equal(calls.length, 1);
  const { url, body, headers } = calls[0];
  assert.match(url, /connect\.composio\.dev\/mcp/);
  assert.equal(headers['x-consumer-api-key'], 'ck_test_key');
  assert.equal(body.method, 'tools/call');
  assert.equal(body.params.name, 'COMPOSIO_MULTI_EXECUTE_TOOL');
  assert.deepEqual(body.params.arguments.tools, [{ tool_slug: 'GOOGLE_MERCHANT_LIST_PRODUCTS', arguments: { parent_account_name: 'accounts/42' } }]);
  assert.equal(body.params.arguments.sync_response_to_workbench, false);
  assert.deepEqual(data, { resources: [{ offerId: 'a' }] });
});

test('executeTracking (ck_ key) calls COMPOSIO_MULTI_EXECUTE_TOOL over MCP', async () => {
  useMcpKey();
  const { calls, fetchImpl } = fakeConnect();
  const args = { customer_id: '1', conversions: [], validate_only: true, partial_failure: true };
  const data = await executeTracking('GOOGLEADS_UPLOAD_CLICK_CONVERSIONS', args, { composio_googleads_account: 'googleads_coft-refall' }, fetchImpl);
  assert.equal(calls[0].body.params.name, 'COMPOSIO_MULTI_EXECUTE_TOOL');
  assert.deepEqual(calls[0].body.params.arguments.tools[0], { tool_slug: 'GOOGLEADS_UPLOAD_CLICK_CONVERSIONS', arguments: args, account: 'googleads_coft-refall' });
  assert.deepEqual(data, { ok: 1 });
});

test('guards run before the MCP transport (nothing is sent)', async () => {
  useMcpKey();
  const { calls, fetchImpl } = fakeConnect();
  await assert.rejects(() => merchantExecute('GOOGLE_MERCHANT_UPDATE_PRODUCT_INPUT', {}, {}, {}, fetchImpl));
  await assert.rejects(() => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', {
    parent_account_name: 'accounts/1', data_source: 'ds1',
    body: { offerId: 'x', contentLanguage: 'en', feedLabel: 'GB', productAttributes: { customLabel0: 'a' }, title: 'nope' },
  }, {}, { supplementalDsId: 'ds1' }, fetchImpl));
  await assert.rejects(() => executeTracking('GOOGLEADS_MUTATE_CONVERSION_ACTIONS', { customer_id: '1', operations: [{ remove: 'customers/1/conversionActions/2' }] }, {}, fetchImpl));
  await assert.rejects(() => executeTracking('GOOGLEADS_DELETE_CAMPAIGN', {}, {}, fetchImpl));
  assert.equal(calls.length, 0);
});

test('mcpExecuteTool fails closed on tool error, slug mismatch and offloaded responses', async () => {
  useMcpKey();
  const failing = fakeConnect(() => ({ successful: false, error: 'permission denied' }));
  await assert.rejects(() => mcpExecuteTool('GOOGLE_MERCHANT_LIST_PRODUCTS', {}, { fetchImpl: failing.fetchImpl }), /permission denied/);
  const offloaded = fakeConnect(undefined, { remote_file_info: { path: '/x' } });
  await assert.rejects(() => mcpExecuteTool('GOOGLE_MERCHANT_LIST_PRODUCTS', {}, { fetchImpl: offloaded.fetchImpl }), /too large/);
  const mismatch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const payload = { successful: true, data: { results: [{ index: 0, tool_slug: 'SOMETHING_ELSE', response: { successful: true, data: {} } }] } };
    const envelope = { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } };
    return { ok: true, status: 200, text: async () => JSON.stringify(envelope) };
  };
  await assert.rejects(() => mcpExecuteTool('GOOGLE_MERCHANT_LIST_PRODUCTS', {}, { fetchImpl: mismatch }), /mismatch/);
});

function routeHarness(db) {
  return import('../server/labelizer/routes.js').then(({ mountLabelizer }) => {
    const handlers = {};
    const api = {
      get: (p, ...h) => { handlers[`GET ${p}`] = h[h.length - 1]; },
      put: (p, ...h) => { handlers[`PUT ${p}`] = h[h.length - 1]; },
      post: (p, ...h) => { handlers[`POST ${p}`] = h[h.length - 1]; },
      delete: (p, ...h) => { handlers[`DELETE ${p}`] = h[h.length - 1]; },
    };
    mountLabelizer(api, db);
    const call = (key, req) => new Promise((resolve) => {
      const res = { status: (code) => ({ json: (b) => resolve({ code, ...b }) }), json: (b) => resolve({ code: 200, ...b }) };
      handlers[key](req, res);
    });
    return call;
  });
}

function labelDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE ads_daily (store_slug TEXT, channel TEXT, date TEXT, item_id TEXT, product_id TEXT DEFAULT '', variant_id TEXT DEFAULT '',
    title TEXT, impressions INTEGER, clicks INTEGER, cost_micros INTEGER, conversions REAL, conversions_value REAL, currency TEXT, fetched_at TEXT)`);
  ensureLabelizerSchema(db);
  return db;
}

test('sync-ads: no empty-id parent/item rows; product id filled; ids lower-cased', async () => {
  const db = labelDb();
  const today = new Date().toISOString().slice(0, 10);
  const ins = db.prepare(`INSERT INTO ads_daily (store_slug, channel, date, item_id, product_id, variant_id, impressions, clicks, cost_micros, conversions, conversions_value) VALUES ('adler-bay','shopping',?,?,?,?,10,2,1000000,1,5)`);
  ins.run(today, 'shopify_GB_111_222', '111', '222');
  ins.run(today, 'shopify_gb_111_222', '', '');
  ins.run(today, 'shopify_gb_333_444', '', '');
  ins.run(today, 'custom-sku-9', '', '');
  const call = await routeHarness(db);
  const out = await call('POST /labelizer/items/sync-ads', { body: { store: 'adler-bay' } });
  assert.equal(out.code, 200);
  const items = db.prepare(`SELECT item_id, product_id, variant_id, stats FROM item_labels WHERE store='adler-bay' ORDER BY item_id`).all();
  assert.deepEqual(items.map((r) => r.item_id), ['custom-sku-9', 'shopify_gb_111_222', 'shopify_gb_333_444']);
  assert.equal(items[1].product_id, '111');
  assert.equal(JSON.parse(items[1].stats).clicks, 4, 'mixed-case rows for one offer are merged');
  assert.equal(items[2].product_id, '333');
  assert.equal(items[2].variant_id, '444');
  const emptyParents = db.prepare(`SELECT COUNT(*) AS n FROM parent_labels WHERE product_id = ''`).get().n;
  assert.equal(emptyParents, 0);
  const parents = db.prepare(`SELECT product_id FROM parent_labels ORDER BY product_id`).all().map((r) => r.product_id);
  assert.deepEqual(parents, ['111', '333']);
});

test('items/ids returns every filtered product across pages (select-all-filtered)', async () => {
  const db = labelDb();
  const stamp = new Date().toISOString();
  for (let i = 0; i < 120; i++) {
    const pid = String(1000 + i);
    db.prepare(`INSERT INTO parent_labels (store, product_id, updated_at) VALUES ('adler-bay', ?, ?)`).run(pid, stamp);
    db.prepare(`INSERT INTO item_labels (store, item_id, product_id, perf_label, updated_at) VALUES ('adler-bay', ?, ?, ?, ?)`)
      .run(`shopify_gb_${pid}_1`, pid, i % 2 ? 'champion' : 'waster', stamp);
  }
  const call = await routeHarness(db);
  const all = await call('GET /labelizer/items/ids', { query: { store: 'adler-bay' } });
  assert.equal(all.total, 120);
  const champs = await call('GET /labelizer/items/ids', { query: { store: 'adler-bay', perf: 'champion' } });
  assert.equal(champs.total, 60);
  const page = await call('GET /labelizer/items', { query: { store: 'adler-bay', perf: 'champion', limit: '50' } });
  assert.equal(page.parents.length, 50);
});

test('processQueueRow over MCP: string data with partial_failure_error is rejected', async () => {
  useMcpKey();
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { openDatabase } = await import('../server/db.js');
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-queue-')) });
  ensureTrackingSchema(db);
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO tracking_upload_queue
       (store_slug, order_id, event_type, click_id_type, click_id, click_source, conversion_time, value, currency,
        consent_ad_user_data, consent_ad_personalization, user_data_hash_json, status, refund_id, created_at, updated_at)
     VALUES ('adler-house', 'o-mcp', 'conversion', 'gclid', 'g1', 'journey', '2024-01-01 10:00:00+00:00', 50, 'USD',
             'UNSPECIFIED', 'UNSPECIFIED', '{}', 'queued', '', ?, ?)`,
  ).run(now, now);
  db.prepare(`UPDATE tracking_config SET ads_customer_id = '123', conversion_action_id = '9', enabled = 1, live = 1, kill_switch = 0 WHERE store_slug = 'adler-house'`).run();
  const row = db.prepare(`SELECT * FROM tracking_upload_queue WHERE order_id = 'o-mcp'`).get();
  const config = db.prepare(`SELECT * FROM tracking_config WHERE store_slug = 'adler-house'`).get();
  const { calls, fetchImpl } = fakeConnect(() => ({
    successful: true,
    data: JSON.stringify({ partial_failure_error: { message: 'INVALID_ARGUMENT: conversion action not found' } }),
  }));
  const outcome = await processQueueRow(db, row, config, fetchImpl);
  const after = db.prepare(`SELECT status, error FROM tracking_upload_queue WHERE order_id = 'o-mcp'`).get();
  assert.equal(outcome, 'rejected', after.error);
  assert.ok(calls.length >= 1);
  assert.ok(calls.every((c) => c.body.params.name === 'COMPOSIO_MULTI_EXECUTE_TOOL'));
});

test('GOOGLEADS Multi-Execute and REST calls pin the coft-refall account by default', async () => {
  const { composioGoogleAdsAccount, buildMultiExecuteArgs } = await import('../server/ads/composioMcp.js');
  const { execute } = await import('../server/ads/composio.js');
  const prev = process.env.GOOGLEADS_COMPOSIO_ACCOUNT;
  const prevKey = process.env.COMPOSIO_API_KEY;
  const prevTransport = process.env.COMPOSIO_TRANSPORT;
  delete process.env.GOOGLEADS_COMPOSIO_ACCOUNT;
  try {
    assert.equal(composioGoogleAdsAccount(), 'googleads_coft-refall');
    const mcp = buildMultiExecuteArgs('GOOGLEADS_SEARCH_STREAM_GAQL', { query: 'SELECT 1', customer_id: '1' });
    assert.equal(mcp.tools[0].account, 'googleads_coft-refall');
    const merchant = buildMultiExecuteArgs('GOOGLE_MERCHANT_LIST_PRODUCTS', { parent_account_name: 'accounts/1' });
    assert.equal(merchant.tools[0].account, undefined);
    process.env.GOOGLEADS_COMPOSIO_ACCOUNT = 'googleads_other';
    assert.equal(composioGoogleAdsAccount(), 'googleads_other');
    const bodies = [];
    const fetchImpl = async (url, opts) => {
      bodies.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ successful: true, data: { results: [] } }) };
    };
    delete process.env.GOOGLEADS_COMPOSIO_ACCOUNT;
    process.env.COMPOSIO_TRANSPORT = 'rest';
    process.env.COMPOSIO_API_KEY = 'ak_test_key';
    await execute('GOOGLEADS_SEARCH_STREAM_GAQL', { query: 'SELECT 1', customer_id: '1' }, {}, fetchImpl);
    assert.equal(bodies[0].account, 'googleads_coft-refall');
  } finally {
    if (prev === undefined) delete process.env.GOOGLEADS_COMPOSIO_ACCOUNT;
    else process.env.GOOGLEADS_COMPOSIO_ACCOUNT = prev;
    if (prevKey === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = prevKey;
    if (prevTransport === undefined) delete process.env.COMPOSIO_TRANSPORT;
    else process.env.COMPOSIO_TRANSPORT = prevTransport;
  }
});
