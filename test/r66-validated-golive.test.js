/**
 * R66 — validated rows are promoted to accepted when Live is switched ON.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { runQueue } from '../server/tracking/queue.js';

process.env.NODE_ENV = 'test';

// ── helpers ───────────────────────────────────────────────────────────────────

function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS ads_accounts (
      store_slug TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'google',
      customer_id TEXT NOT NULL DEFAULT '',
      composio_connected_account_id TEXT NOT NULL DEFAULT '',
      composio_user_id TEXT NOT NULL DEFAULT '',
      composio_googleads_account TEXT NOT NULL DEFAULT '',
      login_customer_id TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY(store_slug, channel)
    );
    CREATE TABLE IF NOT EXISTS stores (
      slug TEXT PRIMARY KEY, shopify_domain TEXT DEFAULT '', shopify_client_secret_enc TEXT DEFAULT '',
      shopify_scopes TEXT DEFAULT '', market TEXT DEFAULT 'US',
      name TEXT DEFAULT '', currency TEXT DEFAULT 'USD', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT ''
    );
  `);
  return db;
}

function insertConfig(db, slug, overrides = {}) {
  const now = new Date().toISOString();
  db.prepare(`INSERT OR REPLACE INTO tracking_config
    (store_slug, enabled, live, kill_switch, ads_customer_id, conversion_action_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    slug,
    overrides.enabled ?? 1,
    overrides.live ?? 0,
    overrides.kill_switch ?? 0,
    overrides.ads_customer_id ?? '1234567890',
    overrides.conversion_action_id ?? 'ca_test',
    now, now,
  );
}

function insertAds(db, slug) {
  const now = new Date().toISOString();
  db.prepare(`INSERT OR REPLACE INTO ads_accounts
    (store_slug, channel, customer_id, composio_googleads_account, created_at, updated_at)
    VALUES (?, 'google', ?, ?, ?, ?)`
  ).run(slug, '1234567890', slug === 'adler-bay' ? 'googleads_chest-damped' : 'googleads_coft-refall', now, now);
}

function insertRow(db, slug, overrides = {}) {
  const now = overrides.created_at || new Date().toISOString();
  const id = overrides.id || Math.floor(Math.random() * 1e9);
  db.prepare(`INSERT OR REPLACE INTO tracking_upload_queue
    (id, store_slug, order_id, order_name, event_type, click_id, click_id_type, click_source,
     conversion_time, value, currency, status, retries, next_retry_at,
     user_data_hash_json, consent_ad_user_data, consent_ad_personalization,
     google_response, error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id, slug,
    overrides.order_id ?? '2001',
    overrides.order_name ?? '#2001',
    overrides.event_type ?? 'conversion',
    overrides.click_id ?? 'gclid_r66test',
    'gclid', 'journey',
    '2024-11-15 10:00:00+00:00',
    89.99, 'USD',
    overrides.status ?? 'validated',
    overrides.retries ?? 0,
    overrides.next_retry_at ?? '',
    '{}', 'UNSPECIFIED', 'UNSPECIFIED',
    '', '', now, now,
  );
  return id;
}

// Fake MCP fetch: validate_only → success, live → success by default.
function makeFakeFetch({ liveResponse } = {}) {
  const calls = [];
  const fakeFetch = async (_url, init) => {
    const rpc = JSON.parse(init.body);
    const multiArgs = rpc.params.arguments;
    const tool = (multiArgs.tools || [])[0];
    const isValidateOnly = tool?.arguments?.validate_only === true;
    calls.push({ slug: tool?.tool_slug, validate_only: isValidateOnly });

    let responseData = { results: [{}] };
    if (!isValidateOnly && liveResponse) {
      responseData = liveResponse;
    }

    return {
      ok: true,
      text: async () => JSON.stringify({
        jsonrpc: '2.0', id: 1,
        result: {
          content: [{
            type: 'text',
            text: JSON.stringify({ successful: true, data: { results: [{ response: { data: responseData } }] } }),
          }],
        },
      }),
    };
  };
  fakeFetch.calls = calls;
  return fakeFetch;
}

// ── tests ─────────────────────────────────────────────────────────────────────

describe('R66 validated rows and go-live', () => {
  it('Live OFF: validated row is NOT selected; fetch not called; row stays validated', async () => {
    const db = makeDb();
    insertAds(db, 'adler-house');
    insertConfig(db, 'adler-house', { live: 0 });
    const rowId = insertRow(db, 'adler-house', { status: 'validated' });

    process.env.COMPOSIO_API_KEY = 'ck_r66_test';
    delete process.env.COMPOSIO_TRANSPORT;

    const fakeFetch = makeFakeFetch();
    const result = await runQueue(db, 'adler-house', { fetchImpl: fakeFetch });

    assert.equal(result.processed, 0, 'nothing processed when Live OFF');
    assert.equal(fakeFetch.calls.length, 0, 'fetch should not be called');
    const row = db.prepare('SELECT status FROM tracking_upload_queue WHERE id = ?').get(rowId);
    assert.equal(row.status, 'validated', 'row must remain validated');
  });

  it('Live ON: validated row is processed; validate_only + live call; row ends accepted', async () => {
    const db = makeDb();
    insertAds(db, 'adler-house');
    insertConfig(db, 'adler-house', { live: 1 });
    const rowId = insertRow(db, 'adler-house', { status: 'validated' });

    process.env.COMPOSIO_API_KEY = 'ck_r66_test';
    delete process.env.COMPOSIO_TRANSPORT;

    const fakeFetch = makeFakeFetch();
    const result = await runQueue(db, 'adler-house', { fetchImpl: fakeFetch });

    assert.equal(result.processed, 1, 'one row processed');
    assert.equal(result.accepted, 1, 'row accepted');
    assert.equal(fakeFetch.calls.length, 2, 'validate_only + live = 2 calls');
    assert.ok(fakeFetch.calls[0].validate_only, 'first call is validate_only');
    assert.ok(!fakeFetch.calls[1].validate_only, 'second call is live');
    const row = db.prepare('SELECT status FROM tracking_upload_queue WHERE id = ?').get(rowId);
    assert.equal(row.status, 'accepted');
  });

  it('Live ON + kill_switch=1: nothing is processed', async () => {
    const db = makeDb();
    insertAds(db, 'adler-house');
    insertConfig(db, 'adler-house', { live: 1, kill_switch: 1 });
    insertRow(db, 'adler-house', { status: 'validated' });

    const fakeFetch = makeFakeFetch();
    const result = await runQueue(db, 'adler-house', { fetchImpl: fakeFetch });

    assert.equal(result.processed, 0);
    assert.equal(result.skipped, 1);
    assert.equal(result.reason, 'kill_switch');
    assert.equal(fakeFetch.calls.length, 0);
  });

  it('Live ON: validated row with DUPLICATE_ORDER_ID live response → accepted', async () => {
    const db = makeDb();
    insertAds(db, 'adler-house');
    insertConfig(db, 'adler-house', { live: 1 });
    const rowId = insertRow(db, 'adler-house', { status: 'validated' });

    process.env.COMPOSIO_API_KEY = 'ck_r66_test';
    delete process.env.COMPOSIO_TRANSPORT;

    const fakeFetch = makeFakeFetch({
      liveResponse: { partial_failure_error: 'DUPLICATE_ORDER_ID: order already exists' },
    });
    const result = await runQueue(db, 'adler-house', { fetchImpl: fakeFetch });

    assert.equal(result.processed, 1);
    assert.equal(result.accepted, 1, 'DUPLICATE_ORDER_ID treated as accepted');
    const row = db.prepare('SELECT status FROM tracking_upload_queue WHERE id = ?').get(rowId);
    assert.equal(row.status, 'accepted');
  });

  it('Live ON: validated row older than 90 days → expired; no fetch', async () => {
    const db = makeDb();
    insertAds(db, 'adler-house');
    insertConfig(db, 'adler-house', { live: 1 });
    const oldDate = new Date(Date.now() - 91 * 86_400_000).toISOString();
    const rowId = insertRow(db, 'adler-house', { status: 'validated', created_at: oldDate });

    process.env.COMPOSIO_API_KEY = 'ck_r66_test';
    delete process.env.COMPOSIO_TRANSPORT;

    const fakeFetch = makeFakeFetch();
    const result = await runQueue(db, 'adler-house', { fetchImpl: fakeFetch });

    assert.equal(result.processed, 1);
    assert.equal(result.expired, 1);
    assert.equal(fakeFetch.calls.length, 0, 'no fetch for expired row');
    const row = db.prepare('SELECT status FROM tracking_upload_queue WHERE id = ?').get(rowId);
    assert.equal(row.status, 'expired');
  });

  it('summary log line is printed when processed > 0 and contains no click ID', async () => {
    const db = makeDb();
    insertAds(db, 'adler-house');
    insertConfig(db, 'adler-house', { live: 1 });
    insertRow(db, 'adler-house', { status: 'validated', click_id: 'gclid_secret_abc123' });

    process.env.COMPOSIO_API_KEY = 'ck_r66_test';
    delete process.env.COMPOSIO_TRANSPORT;

    const logs = [];
    const origLog = console.log;
    console.log = (...args) => { logs.push(args.join(' ')); origLog(...args); };
    try {
      await runQueue(db, 'adler-house', { fetchImpl: makeFakeFetch() });
    } finally {
      console.log = origLog;
    }

    const summaryLine = logs.find((l) => l.includes('[tracking] queue adler-house'));
    assert.ok(summaryLine, 'summary log line must be printed');
    assert.ok(summaryLine.includes('processed='), 'has processed=');
    assert.ok(summaryLine.includes('accepted='), 'has accepted=');
    assert.ok(!summaryLine.includes('gclid_secret_abc123'), 'must not contain click ID');
  });
});
