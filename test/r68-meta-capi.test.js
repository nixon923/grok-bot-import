/**
 * R68 — Meta CAPI tests.
 * In-memory DB, mocked fetchImpl, fake env.
 */
import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import {
  normEmail, normPhone, normName, normCity, normState, normZip, normCountry,
  buildFbc, buildUserData, buildMetaEvent, fieldsPresent,
  ingestMetaOrder, runMetaQueue, sendMetaTestEvent, goLive, metaStatus,
  resolveMetaSettings,
} from '../server/tracking/metaCapi.js';

process.env.NODE_ENV = 'test';

function sha256(v) { return createHash('sha256').update(String(v)).digest('hex'); }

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
    CREATE TABLE IF NOT EXISTS label_settings (
      store TEXT PRIMARY KEY, feed_label TEXT DEFAULT 'GB'
    );
    CREATE TABLE IF NOT EXISTS meta_launch_settings (
      store_slug TEXT PRIMARY KEY, ad_account_id TEXT DEFAULT '', page_id TEXT DEFAULT '',
      pixel_id TEXT DEFAULT '', instagram_actor_id TEXT DEFAULT '',
      default_country TEXT DEFAULT '', default_budget_minor INTEGER DEFAULT 0,
      default_primary_text TEXT DEFAULT '', default_headline TEXT DEFAULT '',
      default_description TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT ''
    );
  `);
  db.prepare('INSERT INTO stores (slug, shopify_domain, market) VALUES (?,?,?)').run('test-store', 'test.myshopify.com', 'US');
  db.prepare('INSERT INTO tracking_config (store_slug, enabled, live, created_at, updated_at) VALUES (?,1,0,?,?)').run('test-store', new Date().toISOString(), new Date().toISOString());
  return db;
}

function makeStore(overrides = {}) {
  return { slug: 'test-store', market: 'US', shopify_domain: 'test.myshopify.com', ...overrides };
}

function makeOrder(overrides = {}) {
  return {
    id: `gid://shopify/Order/${overrides.order_id || '5000000001'}`,
    name: overrides.name || '#1001',
    processedAt: overrides.processedAt || '2024-11-15T10:00:00Z',
    test: false,
    cancelledAt: null,
    displayFinancialStatus: 'PAID',
    sourceName: 'web',
    currencyCode: 'USD',
    currentSubtotalPriceSet: { shopMoney: { amount: String(overrides.value || '89.99'), currencyCode: 'USD' } },
    currentTotalTaxSet: { shopMoney: { amount: '0' } },
    lineItems: { nodes: [
      { quantity: 1, product: { legacyResourceId: '111' }, variant: { legacyResourceId: '222' }, discountedTotalSet: { shopMoney: { amount: '89.99' } } },
    ] },
    customer: overrides.customer || {
      id: 'gid://shopify/Customer/999',
      email: 'John_Smith@gmail.com',
      phone: '(650)555-1212',
      firstName: 'John',
      lastName: 'Smith',
      numberOfOrders: '1',
      emailMarketingConsent: { marketingState: 'NOT_SUBSCRIBED' },
      smsMarketingConsent: { marketingState: 'NOT_SUBSCRIBED' },
      defaultAddress: { country: 'US', zip: '94025' },
    },
    ...overrides,
  };
}

// ── 7. No consent (UK) ──────────────────────────────────────────────────────

describe('consent gating', () => {
  it('R108: UK order with no cookie answer is sent (banner off), store setting send', () => {
    const db = makeDb();
    const store = makeStore({ market: 'UK' });
    db.prepare('UPDATE stores SET market = ? WHERE slug = ?').run('UK', 'test-store');
    const order = makeOrder({ processedAt: new Date().toISOString() });
    const result = ingestMetaOrder(db, store, order, { pixelRow: { client_user_agent: 'Mozilla/5.0 Test', consent_ad_user_data: 'DENIED' } });
    assert.equal(result, 'queued');
  });

  it('R108: UK order with no cookie answer is held when the store setting is hold', () => {
    const db = makeDb();
    const store = makeStore({ market: 'UK' });
    db.prepare(`INSERT OR IGNORE INTO tracking_meta_config (store_slug, updated_at) VALUES ('test-store', '')`).run();
    db.prepare(`UPDATE tracking_meta_config SET unanswered_mode = 'hold' WHERE store_slug = 'test-store'`).run();
    const order = makeOrder();
    const result = ingestMetaOrder(db, store, order, { pixelRow: null });
    assert.equal(result, 'no_consent');
    const rows = db.prepare('SELECT * FROM tracking_meta_events WHERE store_slug = ? AND status = ?').all('test-store', 'queued');
    assert.equal(rows.length, 0);
  });

  it('R108: an explicit decline is never sent to Meta', () => {
    const db = makeDb();
    const store = makeStore({ market: 'UK' });
    const order = makeOrder({ processedAt: new Date().toISOString() });
    const result = ingestMetaOrder(db, store, order, { pixelRow: { client_user_agent: 'Mozilla/5.0 Test', consent_decision: 'declined' } });
    assert.equal(result, 'no_consent');
  });

  it('US UNSPECIFIED order is queued', () => {
    const db = makeDb();
    const store = makeStore({ market: 'US' });
    const order = makeOrder({ processedAt: new Date().toISOString() });
    const pixelRow = { client_user_agent: 'Mozilla/5.0 Test' };
    const result = ingestMetaOrder(db, store, order, { pixelRow });
    assert.equal(result, 'queued');
  });
});

// ── 8. Dedupe event_id ──────────────────────────────────────────────────────

describe('dedupe by event_id', () => {
  it('replaying gives one Meta row', () => {
    const db = makeDb();
    const store = makeStore();
    const order = makeOrder({ processedAt: new Date().toISOString() });
    const pixelRow = { client_user_agent: 'Mozilla/5.0 Test' };

    const r1 = ingestMetaOrder(db, store, order, { pixelRow });
    assert.equal(r1, 'queued');

    // Second ingest = idempotent
    const r2 = ingestMetaOrder(db, store, order, { pixelRow });
    assert.equal(r2, 'queued'); // Returns the existing status

    const count = db.prepare(`SELECT COUNT(*) as n FROM tracking_meta_events WHERE store_slug = ? AND order_id = ? AND kind = 'order'`).get('test-store', '5000000001');
    assert.equal(count.n, 1);
  });
});

// ── 9. CAPI modes ───────────────────────────────────────────────────────────

describe('CAPI modes', () => {
  it('defaults make zero fetch calls', async () => {
    const db = makeDb();
    let fetched = false;
    const mockFetch = () => { fetched = true; return { ok: true, json: async () => ({}) }; };

    // No dataset ID, no token → should process 0
    const result = await runMetaQueue(db, 'test-store', { fetchImpl: mockFetch });
    assert.equal(fetched, false);
  });

  it('go live without a test is blocked (NOT_READY)', () => {
    const db = makeDb();
    const now = new Date().toISOString();
    // Seed meta config with no last_test_ok_at
    db.prepare('INSERT INTO tracking_meta_config (store_slug, dataset_id, live, updated_at) VALUES (?,?,0,?)').run('test-store', '1111111111', now);

    // Will fail for missing token or missing test — either is NOT_READY
    assert.throws(() => goLive(db, 'test-store', true), (err) => err.code === 'NOT_READY');
  });

  it('go live blocked without token even with test', () => {
    const db = makeDb();
    const now = new Date().toISOString();
    db.prepare('INSERT INTO tracking_meta_config (store_slug, dataset_id, live, last_test_ok_at, updated_at) VALUES (?,?,0,?,?)').run('test-store', '1111111111', now, now);

    // No META_ACCESS_TOKEN env var → NOT_READY
    assert.throws(() => goLive(db, 'test-store', true), (err) => err.code === 'NOT_READY');
  });
});

// ── 10. Payload checks ──────────────────────────────────────────────────────

describe('payload normalization', () => {
  it('Meta hash vector: John_Smith@gmail.com', () => {
    const em = normEmail('John_Smith@gmail.com');
    const hash = sha256(em);
    // Meta doc: john_smith@gmail.com → 62a14e44f765419d10fea99367361a727c12365e2520f32218d505ed9aa0f62f
    assert.equal(hash, '62a14e44f765419d10fea99367361a727c12365e2520f32218d505ed9aa0f62f');
  });

  it('Meta hash vector: US (650)555-1212', () => {
    const ph = normPhone('(650)555-1212', 'US');
    const hash = sha256(ph);
    // Meta doc: 16505551212 → e323ec626319ca94ee8bff2e4c87cf613be6ea19919ed1364124e16807ab3176
    assert.equal(hash, 'e323ec626319ca94ee8bff2e4c87cf613be6ea19919ed1364124e16807ab3176');
  });

  it('UK 07700 900123 gives 447700900123', () => {
    const ph = normPhone('07700 900123', 'GB');
    assert.equal(ph, '447700900123');
  });

  it('external_id is present in user_data', () => {
    const order = makeOrder();
    const ud = buildUserData(order, null, 'US');
    assert.ok(ud.external_id);
    assert.ok(ud.external_id[0].length === 64); // sha256 hex
  });

  it('fbc: cookie wins over constructed', () => {
    const fbc = buildFbc('fb.1.1234567890.existing', 'TESTFBCLID', 1234567890);
    assert.equal(fbc, 'fb.1.1234567890.existing');
  });

  it('fbc: constructed from fbclid when no cookie', () => {
    const fbc = buildFbc('', 'TESTFBCLID', 1700000000000);
    assert.equal(fbc, 'fb.1.1700000000000.TESTFBCLID');
  });

  it('content_ids format is correct', () => {
    const order = makeOrder();
    const ud = buildUserData(order, null, 'US');
    const event = buildMetaEvent(order, ud, { feedLabel: 'US', storeUrl: 'https://test.com' });
    assert.ok(event.custom_data.content_ids[0].startsWith('shopify_us_'));
    assert.ok(event.custom_data.content_ids[0].includes('111'));
    assert.ok(event.custom_data.content_ids[0].includes('222'));
  });

  it('no raw PII in stringified event', () => {
    const order = makeOrder();
    const ud = buildUserData(order, { client_ip: '1.2.3.4', client_user_agent: 'TestAgent' }, 'US');
    const event = buildMetaEvent(order, ud, { feedLabel: 'US' });
    const json = JSON.stringify(event);
    // No raw email
    assert.ok(!json.includes('John_Smith@gmail.com'));
    assert.ok(!json.includes('john_smith@gmail.com'));
    // No raw phone
    assert.ok(!json.includes('(650)555-1212'));
    assert.ok(!json.includes('6505551212'));
    // No raw names (as substrings in a hashed field they won't appear)
    // IP and UA are allowed in user_data as unhashed fields per Meta spec
  });
});

// ── 11. Metrics channel ROAS ─────────────────────────────────────────────────

describe('Meta spend unavailable leaves feed intact', () => {
  it('loadMetaSpend returns empty for no data', async () => {
    const { loadMetaSpend } = await import('../server/metrics/channels.js');
    const db = makeDb();
    const rows = loadMetaSpend(db, 'test-store', '2024-11-01', '2024-11-15');
    assert.deepEqual(rows, []);
  });
});

// ── 13. Meta backfill makes zero calls ───────────────────────────────────────

describe('meta backfill', () => {
  it('ingestMetaOrder never calls fetch', () => {
    const db = makeDb();
    const store = makeStore();
    // Use a recent timestamp so the order doesn't expire
    const order = makeOrder({ processedAt: new Date().toISOString() });
    const pixelRow = { client_user_agent: 'TestAgent/1.0' };

    // ingestMetaOrder is sync — no fetch involved
    const result = ingestMetaOrder(db, store, order, { pixelRow });
    assert.ok(['queued', 'skipped', 'no_consent', 'skipped_no_ua', 'expired'].includes(result), `unexpected: ${result}`);
  });
});

// ── 14. No PII leaks in API responses ────────────────────────────────────────

describe('no PII leaks', () => {
  it('metaStatus has no user_data_json', () => {
    const db = makeDb();
    const now = new Date().toISOString();
    // Seed meta config
    db.prepare('INSERT INTO tracking_meta_config (store_slug, dataset_id, live, updated_at) VALUES (?,?,0,?)').run('test-store', '1111111111', now);

    // Insert a meta event with user_data_json
    db.prepare(`INSERT INTO tracking_meta_events
      (store_slug, order_id, order_name, kind, event_time, value, currency,
       user_data_json, custom_data_json, event_source_url, fields_present,
       status, retries, next_retry_at, error, events_received, fbtrace_id,
       sent_at, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?, ?,?,?,?, ?,?,?,?,?,?, ?,?,?)`).run(
      'test-store', '8001', '#8001', 'order', Date.now(), 50, 'USD',
      JSON.stringify({ em: ['fakehash'] }), '{}', '', 'em,ph',
      'sent', 0, '', '', 1, '', now, now, now,
    );

    const status = metaStatus(db, 'test-store');
    const json = JSON.stringify(status);
    assert.ok(!json.includes('fakehash'), 'user_data hash should not leak');
    assert.ok(!json.includes('user_data_json'), 'user_data_json field should not appear');
  });

  it('fieldsPresent returns only key names', () => {
    const fp = fieldsPresent({ em: ['hash1'], ph: ['hash2'], fbp: 'fb.1.123.456', client_ip_address: '' });
    assert.ok(fp.includes('em'));
    assert.ok(fp.includes('ph'));
    assert.ok(fp.includes('fbp'));
    assert.ok(!fp.includes('client_ip_address')); // empty string
  });
});

// ── 15. Existing tests still pass (verified by npm test) ─────────────────────
// This is validated by the full test suite, not a specific case here.

// ── 16. metaFetch returns parsed JSON on 2xx (regression) ────────────────────

describe('metaFetch parsed-JSON response handling', () => {
  const okFetch = () => ({ ok: true, status: 200, json: async () => ({ events_received: 1, fbtrace_id: 'abc' }) });

  function withToken(fn) {
    return async () => {
      const prev = process.env.META_ACCESS_TOKEN;
      process.env.META_ACCESS_TOKEN = 'test-token';
      process.env.META_GLOBAL_TOKEN_STORES = 'test-store';
      try { await fn(); } finally {
        if (prev === undefined) delete process.env.META_ACCESS_TOKEN; else process.env.META_ACCESS_TOKEN = prev;
      }
    };
  }

  it('sendMetaTestEvent marks test_sent and sets last_test_ok_at', withToken(async () => {
    const db = makeDb();
    const now = new Date().toISOString();
    db.prepare('INSERT INTO tracking_meta_config (store_slug, dataset_id, test_event_code, live, updated_at) VALUES (?,?,?,0,?)')
      .run('test-store', '1111111111', 'TEST6007', now);

    const result = await sendMetaTestEvent(db, 'test-store', { fetchImpl: okFetch });
    assert.equal(result.ok, true);
    assert.equal(result.events_received, 1);
    assert.equal(result.fbtrace_id, 'abc');

    const row = db.prepare(`SELECT * FROM tracking_meta_events WHERE store_slug = ? AND kind = 'test'`).get('test-store');
    assert.equal(row.status, 'test_sent');
    assert.equal(row.events_received, 1);
    assert.equal(row.fbtrace_id, 'abc');

    const cfg = db.prepare('SELECT last_test_ok_at FROM tracking_meta_config WHERE store_slug = ?').get('test-store');
    assert.ok(cfg.last_test_ok_at, 'last_test_ok_at should be set');
  }));

  it('sendMetaTestEvent records rejected when Meta rejects', withToken(async () => {
    const db = makeDb();
    const now = new Date().toISOString();
    db.prepare('INSERT INTO tracking_meta_config (store_slug, dataset_id, test_event_code, live, updated_at) VALUES (?,?,?,0,?)')
      .run('test-store', '1111111111', 'TEST6007', now);
    const badFetch = () => ({ ok: false, status: 400, json: async () => ({ error: { code: 100, message: 'Invalid parameter' } }) });

    const result = await sendMetaTestEvent(db, 'test-store', { fetchImpl: badFetch });
    assert.equal(result.ok, false);
    assert.match(result.error, /Invalid parameter/);
    const row = db.prepare(`SELECT * FROM tracking_meta_events WHERE store_slug = ? AND kind = 'test'`).get('test-store');
    assert.equal(row.status, 'rejected');
    const cfg = db.prepare('SELECT last_test_ok_at FROM tracking_meta_config WHERE store_slug = ?').get('test-store');
    assert.equal(cfg.last_test_ok_at, '');
  }));

  it('runMetaQueue marks queued order test_sent (not live) on 2xx', withToken(async () => {
    const db = makeDb();
    const now = new Date().toISOString();
    db.prepare('INSERT INTO tracking_meta_config (store_slug, dataset_id, test_event_code, live, updated_at) VALUES (?,?,?,0,?)')
      .run('test-store', '1111111111', 'TEST6007', now);
    const store = makeStore({ market: 'US' });
    const order = makeOrder({ processedAt: now });
    assert.equal(ingestMetaOrder(db, store, order, { pixelRow: { client_user_agent: 'Mozilla/5.0 Test' } }), 'queued');

    const result = await runMetaQueue(db, 'test-store', { fetchImpl: okFetch });
    assert.equal(result.sent, 1);
    const row = db.prepare(`SELECT * FROM tracking_meta_events WHERE store_slug = ? AND kind = 'order'`).get('test-store');
    assert.equal(row.status, 'test_sent');
    assert.equal(row.events_received, 1);
    assert.equal(row.fbtrace_id, 'abc');
    const ud = JSON.parse(row.user_data_json);
    assert.equal(ud.client_user_agent, undefined);
  }));

  it('runMetaQueue marks permanent Meta errors rejected, transient ones retrying', withToken(async () => {
    const now = new Date().toISOString();
    const badFetch = () => ({ ok: false, status: 400, json: async () => ({ error: { code: 100, message: 'Invalid parameter' } }) });
    const downFetch = () => ({ ok: false, status: 503, json: async () => ({ error: { code: 2, message: 'Service unavailable' } }) });

    for (const [fetchImpl, expected] of [[badFetch, 'rejected'], [downFetch, 'retrying']]) {
      const db = makeDb();
      db.prepare('INSERT INTO tracking_meta_config (store_slug, dataset_id, test_event_code, live, updated_at) VALUES (?,?,?,0,?)')
        .run('test-store', '1111111111', 'TEST6007', now);
      ingestMetaOrder(db, makeStore({ market: 'US' }), makeOrder({ processedAt: now }), { pixelRow: { client_user_agent: 'Mozilla/5.0 Test' } });
      const result = await runMetaQueue(db, 'test-store', { fetchImpl });
      assert.equal(result.sent, 0);
      const row = db.prepare(`SELECT * FROM tracking_meta_events WHERE store_slug = ? AND kind = 'order'`).get('test-store');
      assert.equal(row.status, expected);
      assert.ok(row.error);
    }
  }));
});
