import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';

import { verifyHmac, recordWebhook, processRefund } from '../server/tracking/webhooks.js';
import { parseClickIds, captureFromOrder, hashEmail, hashPhone, resolveConsent, orderNetValue, orderRestatementValue, isOnlineStoreOrder, onlineStoreSkipReason } from '../server/tracking/capture.js';
import { buildConversionPayload, buildAdjustmentPayload, ALLOW_LIST, executeTracking } from '../server/tracking/composio.js';
import { processQueueRow, queueStats, nextRetryAt } from '../server/tracking/queue.js';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { DatabaseSync } from 'node:sqlite';

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db);
  // Seed minimal ads_accounts table so schema doesn't break
  db.exec(`CREATE TABLE IF NOT EXISTS ads_accounts (
    store_slug TEXT, channel TEXT, customer_id TEXT,
    composio_connected_account_id TEXT DEFAULT '', composio_user_id TEXT DEFAULT '',
    composio_googleads_account TEXT DEFAULT '',
    PRIMARY KEY(store_slug, channel)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS stores (
    slug TEXT PRIMARY KEY, shopify_domain TEXT DEFAULT '', shopify_client_secret_enc TEXT DEFAULT '',
    shopify_scopes TEXT DEFAULT '', market TEXT DEFAULT 'US'
  )`);
  return db;
}

function makeOrder(overrides = {}) {
  return {
    id: '5000000001',
    name: '#1001',
    processedAt: '2024-11-15T10:00:00Z',
    test: false,
    cancelledAt: null,
    financialStatus: 'paid',
    currencyCode: 'USD',
    buyerAcceptsMarketing: false,
    sourceName: 'web',
    channelInformation: { channelDefinition: { channelName: 'Online Store' } },
    currentSubtotalPriceSet: { shopMoney: { amount: '89.99', currencyCode: 'USD' } },
    noteAttributes: [],
    landingSite: '/',
    customerJourneySummary: null,
    customer: {
      email: 'Test@Example.com',
      phone: '+1 555 123 4567',
      firstName: 'Jane',
      lastName: 'Doe',
      emailMarketingConsent: { marketingState: 'NOT_SUBSCRIBED' },
      smsMarketingConsent: { marketingState: 'NOT_SUBSCRIBED' },
      defaultAddress: { country: 'US', zip: '90210' },
    },
    ...overrides,
  };
}

// ── HMAC verify ───────────────────────────────────────────────────────────────

test('verifyHmac: valid signature returns true', () => {
  const secret = 'test-secret';
  const body = JSON.stringify({ id: 123 });
  const sig = createHmac('sha256', secret).update(body).digest('base64');
  assert.ok(verifyHmac(body, sig, secret));
});

test('verifyHmac: tampered body returns false', () => {
  const secret = 'test-secret';
  const body = JSON.stringify({ id: 123 });
  const sig = createHmac('sha256', secret).update(body).digest('base64');
  assert.ok(!verifyHmac(JSON.stringify({ id: 456 }), sig, secret));
});

test('verifyHmac: missing inputs return false', () => {
  assert.ok(!verifyHmac('', 'sig', 'secret'));
  assert.ok(!verifyHmac('body', '', 'secret'));
  assert.ok(!verifyHmac('body', 'sig', ''));
});

// ── Idempotent webhook replay ─────────────────────────────────────────────────

test('recordWebhook: second identical webhook returns null (dedup)', () => {
  const db = makeDb();
  const first = recordWebhook(db, 'adler-house', 'orders/paid', 'wh-001', '5001');
  assert.ok(first, 'first insert should return a row');
  const second = recordWebhook(db, 'adler-house', 'orders/paid', 'wh-001', '5001');
  assert.equal(second, null, 'duplicate webhook should return null');
});

test('recordWebhook: different webhook_id is not a duplicate', () => {
  const db = makeDb();
  recordWebhook(db, 'adler-house', 'orders/paid', 'wh-001', '5001');
  const row = recordWebhook(db, 'adler-house', 'orders/paid', 'wh-002', '5001');
  assert.ok(row, 'different webhook_id should be inserted');
});

// ── Channel filter ─────────────────────────────────────────────────────────────

test('isOnlineStoreOrder: Online Store channel passes', () => {
  const order = makeOrder();
  assert.ok(isOnlineStoreOrder(order));
});

test('isOnlineStoreOrder: POS channel is excluded', () => {
  const order = makeOrder({ channelInformation: { channelDefinition: { channelName: 'Point of Sale' } } });
  assert.ok(!isOnlineStoreOrder(order));
});

test('isOnlineStoreOrder: test order is excluded', () => {
  const order = makeOrder({ test: true });
  assert.ok(!isOnlineStoreOrder(order));
});

test('isOnlineStoreOrder: Shop app channel is excluded', () => {
  const order = makeOrder({ channelInformation: { channelDefinition: { channelName: 'Shop' } } });
  assert.ok(!isOnlineStoreOrder(order));
});

test('isOnlineStoreOrder: GraphQL Online Store app with no channelInformation passes', () => {
  // Production fetchOrderDetail shape: Shopify sets app.name to "Online Store".
  const order = makeOrder({
    channelInformation: undefined,
    app: { name: 'Online Store' },
    sourceName: 'web',
  });
  assert.equal(order.channelInformation, undefined);
  assert.ok(isOnlineStoreOrder(order));
  assert.equal(onlineStoreSkipReason(order), null);
});

test('isOnlineStoreOrder: app.name Online Store is case-insensitive', () => {
  const order = makeOrder({
    channelInformation: undefined,
    app: { name: 'ONLINE STORE' },
    sourceName: 'web',
  });
  assert.ok(isOnlineStoreOrder(order));
});

test('isOnlineStoreOrder: sourceName web with no app still passes', () => {
  const order = makeOrder({
    channelInformation: undefined,
    app: null,
    sourceName: 'web',
  });
  assert.ok(isOnlineStoreOrder(order));
});

test('isOnlineStoreOrder: Shop app.name without channelInformation is excluded', () => {
  const order = makeOrder({
    channelInformation: undefined,
    app: { name: 'Shop' },
    sourceName: 'web',
  });
  assert.ok(!isOnlineStoreOrder(order));
  assert.equal(onlineStoreSkipReason(order), 'excluded_app:shop');
});

test('isOnlineStoreOrder: POS / Point of Sale app is excluded', () => {
  const order = makeOrder({
    channelInformation: undefined,
    app: { name: 'Point of Sale' },
    sourceName: 'pos',
  });
  assert.ok(!isOnlineStoreOrder(order));
  assert.equal(onlineStoreSkipReason(order), 'excluded_app:point of sale');
});

test('isOnlineStoreOrder: Draft Orders app is excluded', () => {
  const order = makeOrder({
    channelInformation: undefined,
    app: { name: 'Draft Orders' },
    sourceName: 'shopify_draft_order',
  });
  assert.ok(!isOnlineStoreOrder(order));
  assert.equal(onlineStoreSkipReason(order), 'excluded_app:draft orders');
});

// ── Click ID parsing ──────────────────────────────────────────────────────────

test('parseClickIds: extracts gclid from full URL', () => {
  const result = parseClickIds('https://store.example.com/?gclid=abc123&utm_source=google');
  assert.deepEqual(result, { type: 'gclid', id: 'abc123' });
});

test('parseClickIds: extracts gbraid', () => {
  const result = parseClickIds('/?gbraid=xyz789');
  assert.deepEqual(result, { type: 'gbraid', id: 'xyz789' });
});

test('parseClickIds: wbraid takes priority... no, gclid is first in list', () => {
  const result = parseClickIds('/?gclid=g1&wbraid=w1');
  assert.equal(result?.type, 'gclid');
});

test('parseClickIds: returns null when no click IDs', () => {
  assert.equal(parseClickIds('/?utm_source=google&utm_medium=cpc'), null);
  assert.equal(parseClickIds(''), null);
  assert.equal(parseClickIds(null), null);
});

// ── captureFromOrder: priority order ─────────────────────────────────────────

test('captureFromOrder: cart_attr has highest source priority when ts ties', () => {
  const order = makeOrder({
    customerJourneySummary: {
      firstVisit: { landingPage: '/?gclid=journey-id', occurredAt: '', utmParameters: {} },
      lastVisit: null,
    },
    noteAttributes: [{ name: '_gclid', value: 'note-id' }],
    landingSite: '/?gclid=landing-id',
  });
  const result = captureFromOrder(order);
  // R52: cart_attr has highest source priority when timestamps are unknown
  assert.equal(result.click_id, 'note-id');
  assert.equal(result.click_source, 'cart_attr');
});

test('captureFromOrder: noteAttributes when no journey', () => {
  const order = makeOrder({
    noteAttributes: [{ name: '_gclid', value: 'note-id' }, { name: '_utm_source', value: 'google' }],
  });
  const result = captureFromOrder(order);
  assert.equal(result.click_id, 'note-id');
  assert.equal(result.click_source, 'cart_attr');
  assert.equal(result.utm_source, 'google');
});

test('captureFromOrder: landingSite fallback', () => {
  const order = makeOrder({ landingSite: '/collections/all?gclid=land123' });
  const result = captureFromOrder(order);
  assert.equal(result.click_id, 'land123');
  assert.equal(result.click_source, 'landing_site');
});

test('captureFromOrder: returns empty when no click IDs', () => {
  const order = makeOrder();
  const result = captureFromOrder(order);
  assert.equal(result.click_id, '');
  assert.equal(result.click_id_type, '');
});

// ── Value math ────────────────────────────────────────────────────────────────

test('orderNetValue: extracts subtotal from currentSubtotalPriceSet', () => {
  const { value, currency } = orderNetValue(makeOrder());
  assert.equal(value, 89.99);
  assert.equal(currency, 'USD');
});

test('orderNetValue: falls back to subtotalPriceSet', () => {
  const order = {
    subtotalPriceSet: { shopMoney: { amount: '45.00', currencyCode: 'GBP' } },
    currencyCode: 'GBP',
  };
  const { value, currency } = orderNetValue(order);
  assert.equal(value, 45.00);
  assert.equal(currency, 'GBP');
});

// ── Hashing / normalization ───────────────────────────────────────────────────

test('hashEmail: normalizes to lowercase before hashing', () => {
  const h1 = hashEmail('Test@Example.com');
  const h2 = hashEmail('test@example.com');
  assert.equal(h1, h2, 'case should not affect hash');
});

test('hashEmail: empty string returns empty string', () => {
  assert.equal(hashEmail(''), '');
  assert.equal(hashEmail(null), '');
});

test('hashPhone: adds + prefix if missing', () => {
  // Both should produce the same hash
  const h1 = hashPhone('+15551234567');
  const h2 = hashPhone('15551234567');
  assert.equal(h1, h2);
});

// ── Consent resolved path ─────────────────────────────────────────────────────

test('resolveConsent: Adler Bay (UK) defaults to DENIED', () => {
  const order = makeOrder({
    customer: {
      ...makeOrder().customer,
      emailMarketingConsent: { marketingState: 'NOT_SUBSCRIBED' },
    },
  });
  const consent = resolveConsent(order, 'UK');
  assert.equal(consent.ad_user_data, 'DENIED');
  assert.equal(consent.ad_personalization, 'DENIED');
});

test('resolveConsent: Adler Bay with SUBSCRIBED email still DENIED (pixel consent required)', () => {
  const order = makeOrder({
    customer: {
      ...makeOrder().customer,
      emailMarketingConsent: { marketingState: 'SUBSCRIBED' },
    },
  });
  // Fix 7: EEA/UK always DENIED without pixelConsent; email opt-in alone is insufficient.
  const consent = resolveConsent(order, 'UK');
  assert.equal(consent.ad_user_data, 'DENIED');
});

test('resolveConsent: Adler House (US) defaults to UNSPECIFIED', () => {
  const consent = resolveConsent(makeOrder(), 'US');
  assert.equal(consent.ad_user_data, 'UNSPECIFIED');
});

test('resolveConsent: pixel override takes precedence', () => {
  const pixelConsent = { ad_user_data: 'GRANTED', ad_personalization: 'DENIED' };
  const consent = resolveConsent(makeOrder(), 'UK', pixelConsent);
  assert.equal(consent.ad_user_data, 'GRANTED');
  assert.equal(consent.ad_personalization, 'DENIED');
});

// ── Slug allow-list ───────────────────────────────────────────────────────────

test('executeTracking: blocked slug throws SLUG_BLOCKED', async () => {
  await assert.rejects(
    () => executeTracking('GOOGLEADS_SEARCH_STREAM_GAQL', {}, {}),
    (err) => {
      assert.equal(err.code, 'SLUG_BLOCKED');
      return true;
    },
  );
});

test('executeTracking: blocked slug throws even with valid API key set', async () => {
  const originalKey = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = 'ak_test_fake_key';
  try {
    await assert.rejects(
      () => executeTracking('GOOGLEADS_BUDGET_UPDATE', {}, {}),
      (err) => { assert.equal(err.code, 'SLUG_BLOCKED'); return true; },
    );
  } finally {
    process.env.COMPOSIO_API_KEY = originalKey;
  }
});

test('ALLOW_LIST: contains exactly the permitted slugs', () => {
  assert.ok(ALLOW_LIST.has('GOOGLEADS_UPLOAD_CLICK_CONVERSIONS'));
  assert.ok(ALLOW_LIST.has('GOOGLEADS_UPLOAD_CONVERSION_ADJUSTMENTS'));
  assert.ok(ALLOW_LIST.has('GOOGLEADS_MUTATE_CONVERSION_ACTIONS'));
  assert.equal(ALLOW_LIST.size, 3);
});

// ── Payload builders ──────────────────────────────────────────────────────────

test('buildConversionPayload: sets gclid and validate_only', () => {
  const row = {
    order_id: '5001',
    conversion_time: '2024-11-15 10:00:00+00:00',
    value: 89.99,
    currency: 'USD',
    click_id_type: 'gclid',
    click_id: 'abc123',
    click_source: 'journey',
    consent_ad_user_data: 'UNSPECIFIED',
    consent_ad_personalization: 'UNSPECIFIED',
    user_data_hash_json: '{}',
    event_type: 'conversion',
  };
  const config = { ads_customer_id: '5957841942', conversion_action_id: '99999' };
  const payload = buildConversionPayload(row, config, true);
  // Fix 4: nested in conversions array
  assert.ok(Array.isArray(payload.conversions), 'conversions must be an array');
  assert.equal(payload.partial_failure, true);
  assert.equal(payload.validate_only, true);
  const conv = payload.conversions[0];
  assert.equal(conv.gclid, 'abc123');
  assert.equal(conv.order_id, '5001');
  assert.equal(conv.conversion_value, 89.99);
  assert.ok(!('gbraid' in conv));
  assert.ok(!('wbraid' in conv));
});

test('buildConversionPayload: consent DENIED removes user_identifiers', () => {
  const row = {
    order_id: '5002', conversion_time: '', value: 50, currency: 'GBP',
    click_id_type: 'gclid', click_id: 'g1', click_source: 'journey',
    consent_ad_user_data: 'DENIED', consent_ad_personalization: 'DENIED',
    user_data_hash_json: '{"email":"aabbcc"}',
    event_type: 'conversion',
  };
  const payload = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, true);
  const conv = payload.conversions[0];
  assert.ok(!conv.user_identifiers, 'user_identifiers must be absent when consent is DENIED');
  // consent object should include DENIED values
  assert.equal(conv.consent?.ad_user_data, 'DENIED');
});

test('buildAdjustmentPayload: RETRACTION has no restatement_value', () => {
  const row = {
    order_id: '5003', conversion_time: '', value: 0, currency: 'USD',
    click_id_type: '', click_id: '', click_source: '',
    consent_ad_user_data: 'UNSPECIFIED', consent_ad_personalization: 'UNSPECIFIED',
    user_data_hash_json: '{}', event_type: 'retraction',
  };
  const payload = buildAdjustmentPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, true);
  assert.ok(Array.isArray(payload.conversion_adjustments), 'conversion_adjustments must be an array');
  const adj = payload.conversion_adjustments[0];
  assert.equal(adj.adjustment_type, 'RETRACTION');
  assert.ok(!('restatement_value' in adj));
});

test('buildAdjustmentPayload: RESTATEMENT includes new value', () => {
  const row = {
    order_id: '5004', conversion_time: '', value: 45.00, currency: 'GBP',
    click_id_type: '', click_id: '', click_source: '',
    consent_ad_user_data: 'UNSPECIFIED', consent_ad_personalization: 'UNSPECIFIED',
    user_data_hash_json: '{}', event_type: 'restatement',
  };
  const payload = buildAdjustmentPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, false);
  const adj = payload.conversion_adjustments[0];
  assert.equal(adj.adjustment_type, 'RESTATEMENT');
  assert.equal(adj.restatement_value, 45.00);
  assert.equal(adj.restatement_currency_code, 'GBP');
});

// ── Queue stats ───────────────────────────────────────────────────────────────

test('queueStats: empty queue returns zeroes', () => {
  const db = makeDb();
  const stats = queueStats(db, 'adler-house');
  assert.equal(stats.total_conversions, 0);
  assert.equal(stats.accepted, 0);
  assert.equal(stats.capture_rate_pct, 0);
});

test('queueStats: counts rows by status', () => {
  const db = makeDb();
  const now = new Date().toISOString();
  for (let i = 0; i < 3; i++) {
    db.prepare(
      `INSERT INTO tracking_upload_queue (store_slug, order_id, event_type, click_id, value, currency, status, created_at, updated_at)
       VALUES ('adler-house', ?, 'conversion', 'g${i}', 50, 'USD', 'accepted', ?, ?)`,
    ).run(`order-${i}`, now, now);
  }
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, order_id, event_type, click_id, value, currency, status, created_at, updated_at)
     VALUES ('adler-house', 'order-no-click', 'conversion', '', 50, 'USD', 'no_click_id', ?, ?)`,
  ).run(now, now);

  const stats = queueStats(db, 'adler-house');
  assert.equal(stats.total_conversions, 4);
  assert.equal(stats.with_click_id, 3);
  assert.equal(stats.accepted, 3);
  assert.equal(stats.no_click_id, 1);
  assert.equal(stats.capture_rate_pct, 75.0);
});

// ── New tests (Fix 11) ────────────────────────────────────────────────────────

// 1. Missing HMAC rejected (401)
test('verifyHmac gate: missing header returns false', () => {
  // verifyHmac with empty signatureHeader returns false
  assert.ok(!verifyHmac('{"id":1}', '', 'secret'), 'empty header must return false');
  assert.ok(!verifyHmac('{"id":1}', null, 'secret'), 'null header must return false');
});

// 2. Tax-inclusive value math
test('orderNetValue: tax-inclusive order backs out tax from subtotal', () => {
  const order = {
    taxesIncluded: true,
    currentSubtotalPriceSet: { shopMoney: { amount: '119.99', currencyCode: 'GBP' } },
    currentTotalTaxSet: { shopMoney: { amount: '20.00' } },
    currencyCode: 'GBP',
  };
  const { value, currency } = orderNetValue(order);
  assert.ok(Math.abs(value - 99.99) < 0.001, `expected 99.99, got ${value}`);
  assert.equal(currency, 'GBP');
});

// 3. Two partial refunds — restatement value
test('orderRestatementValue: two partial refunds reduces original correctly', () => {
  const order = {
    taxesIncluded: false,
    refunds: {
      nodes: [
        {
          refundLineItems: {
            nodes: [
              { subtotalSet: { shopMoney: { amount: '20.00' } }, totalTaxSet: { shopMoney: { amount: '0' } } },
            ],
          },
        },
        {
          refundLineItems: {
            nodes: [
              { subtotalSet: { shopMoney: { amount: '15.00' } }, totalTaxSet: { shopMoney: { amount: '0' } } },
            ],
          },
        },
      ],
    },
  };
  const result = orderRestatementValue(order, 89.99);
  assert.ok(Math.abs(result - 54.99) < 0.001, `expected 54.99, got ${result}`);
});

// 4. nextRetryAt backoff: delays strictly increasing
test('nextRetryAt: backoff delays are strictly increasing', () => {
  const delays = [];
  const base = Date.now();
  for (let i = 0; i < 5; i++) {
    const t = new Date(nextRetryAt(i)).getTime();
    delays.push(t - base);
  }
  for (let i = 1; i < delays.length; i++) {
    assert.ok(delays[i] > delays[i - 1], `delay[${i}] (${delays[i]}) should be > delay[${i - 1}] (${delays[i - 1]})`);
  }
});

// 5. partial_failure handling in processQueueRow
test('processQueueRow: partial_failure_error in Composio response marks rejected', async () => {
  const db = makeDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO tracking_upload_queue
       (store_slug, order_id, event_type, click_id_type, click_id, click_source,
        conversion_time, value, currency, consent_ad_user_data, consent_ad_personalization,
        user_data_hash_json, status, refund_id, created_at, updated_at)
     VALUES ('adler-house', 'order-pf', 'conversion', 'gclid', 'gclid123', 'journey',
             '2024-01-01 10:00:00+00:00', 50, 'USD', 'UNSPECIFIED', 'UNSPECIFIED',
             '{}', 'queued', '', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `UPDATE tracking_config SET ads_customer_id = '123456', conversion_action_id = '999', enabled = 1, live = 1, kill_switch = 0, updated_at = ? WHERE store_slug = 'adler-house'`,
  ).run(now);

  db.prepare(`INSERT OR IGNORE INTO ads_accounts (store_slug, channel) VALUES ('adler-house', 'google')`).run();
  db.prepare(`UPDATE ads_accounts SET composio_googleads_account = 'googleads_coft-refall' WHERE store_slug = 'adler-house'`).run();
  const row = db.prepare('SELECT * FROM tracking_upload_queue WHERE order_id = ?').get('order-pf');
  const config = db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get('adler-house');

  // Mock fetch: returns a successful Composio response with partial_failure_error
  const mockFetch = async () => ({
    ok: true,
    json: async () => ({
      successful: true,
      data: { partial_failure_error: 'INVALID_ARGUMENT: conversion action not found' },
    }),
  });

  // This test exercises the REST (ak_ project key) transport explicitly.
  const prevKey = process.env.COMPOSIO_API_KEY;
  const prevTransport = process.env.COMPOSIO_TRANSPORT;
  process.env.COMPOSIO_API_KEY = 'ak_test_fake_key';
  process.env.COMPOSIO_TRANSPORT = 'rest';
  let outcome;
  try {
    outcome = await processQueueRow(db, row, config, mockFetch);
  } finally {
    if (prevKey === undefined) delete process.env.COMPOSIO_API_KEY; else process.env.COMPOSIO_API_KEY = prevKey;
    if (prevTransport === undefined) delete process.env.COMPOSIO_TRANSPORT; else process.env.COMPOSIO_TRANSPORT = prevTransport;
  }
  assert.equal(outcome, 'rejected', `expected rejected, got ${outcome}`);
  const updated = db.prepare('SELECT status FROM tracking_upload_queue WHERE order_id = ?').get('order-pf');
  assert.equal(updated.status, 'rejected');
});

// 6. Phone E.164 UK normalization
test('hashPhone: UK 07xxx and +447xxx produce the same hash', () => {
  const h1 = hashPhone('07700900123', 'UK');
  const h2 = hashPhone('+447700900123', 'UK');
  assert.equal(h1, h2, 'UK local and E.164 must hash to the same value');
  assert.ok(h1.length > 0, 'hash must not be empty');
});

// ── FIX_ROUND2 required tests ───────────────────────────────────────────────

// T7.1: Order-query fields — refunds is a list, not connection
test('orderRestatementValue: handles refunds as direct list (not .nodes)', () => {
  // Shopify returns Order.refunds as a list, not a connection
  const order = {
    taxesIncluded: false,
    refunds: [
      {
        refundLineItems: {
          nodes: [
            { subtotalSet: { shopMoney: { amount: '24.00' } }, totalTaxSet: { shopMoney: { amount: '0' } } },
          ],
        },
      },
    ],
  };
  const result = orderRestatementValue(order, 100);
  assert.equal(result, 76);
});

// T7.2: Two partial refunds 100 → 76 → 40
test('orderRestatementValue: two partial refunds (100 → 76 → 40)', () => {
  const order = {
    taxesIncluded: false,
    refunds: [
      {
        refundLineItems: {
          nodes: [
            { subtotalSet: { shopMoney: { amount: '24.00' } }, totalTaxSet: { shopMoney: { amount: '0' } } },
          ],
        },
      },
      {
        refundLineItems: {
          nodes: [
            { subtotalSet: { shopMoney: { amount: '36.00' } }, totalTaxSet: { shopMoney: { amount: '0' } } },
          ],
        },
      },
    ],
  };
  const result = orderRestatementValue(order, 100);
  assert.equal(result, 40);
});

// T7.3: Mutate remove blocked
test('executeTracking: mutate with remove op is blocked', async () => {
  const args = {
    customer_id: '123',
    operations: [{ remove: 'customers/123/conversionActions/456' }],
  };
  await assert.rejects(
    () => executeTracking('GOOGLEADS_MUTATE_CONVERSION_ACTIONS', args, {}),
    /Only "create" operations are allowed/,
  );
});

test('executeTracking: mutate with update op is blocked', async () => {
  const args = {
    customer_id: '123',
    operations: [{ update: { name: 'Modified' }, create: { name: 'Purchase (Server)', category: 'PURCHASE', primary_for_goal: false } }],
  };
  await assert.rejects(
    () => executeTracking('GOOGLEADS_MUTATE_CONVERSION_ACTIONS', args, {}),
    /update and remove operations are blocked/,
  );
});

// T7.4: Pixel route returns 200 (via unit test of CORS preflight)
// (The pixel endpoint is an Express route; we test the HMAC/auth logic here)

// T7.5: Missing HMAC rejected at route level
test('verifyHmac: missing HMAC is rejected', () => {
  assert.ok(!verifyHmac('body', '', 'secret'));
  assert.ok(!verifyHmac('body', undefined, 'secret'));
});

// T7.6: user_identifiers must be an array
test('buildConversionPayload: user_identifiers is an array', () => {
  const row = {
    order_id: '5001', conversion_time: '2024-01-01 10:00:00+00:00', value: 50, currency: 'USD',
    click_id_type: 'gclid', click_id: 'abc', click_source: 'journey',
    consent_ad_user_data: 'GRANTED', consent_ad_personalization: 'GRANTED',
    user_data_hash_json: JSON.stringify({ email: 'abc123hash', phone: 'def456hash', firstName: 'fn', lastName: 'ln', country: 'US', postalCode: '90210' }),
    event_type: 'conversion',
  };
  const payload = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' });
  const conv = payload.conversions[0];
  assert.ok(Array.isArray(conv.user_identifiers), 'user_identifiers must be an array');
  assert.ok(conv.user_identifiers.length >= 2, 'should have at least email + phone entries');
  assert.ok(conv.user_identifiers.some((u) => u.hashed_email === 'abc123hash'));
  assert.ok(conv.user_identifiers.some((u) => u.hashed_phone_number === 'def456hash'));
  // R52: address_info removed (Google: not supported for click-conversion user identifiers)
  assert.ok(!conv.user_identifiers.some((u) => u.address_info), 'address_info must not be present');
  assert.equal(conv.user_identifier_source, 'FIRST_PARTY');
});

// T7.7: capture_by_source in stats
// T9.1: processRefund with three refunds (100→76→40→10) using real code
test('processRefund: three sequential refunds via fallback path', async () => {
  const db = makeDb();
  const now = new Date().toISOString();
  const slug = 'adler-house';

  // Seed store
  db.prepare(`INSERT INTO stores (slug, shopify_domain, market) VALUES (?, ?, ?)`).run(slug, 'test.myshopify.com', 'US');
  // Seed accepted conversion with value 100
  db.prepare(
    `INSERT INTO tracking_upload_queue
       (store_slug, order_id, order_name, event_type, refund_id, click_id_type, click_id, click_source,
        conversion_time, value, currency, consent_ad_user_data, consent_ad_personalization,
        user_data_hash_json, status, created_at, updated_at)
     VALUES (?, '1001', '#1001', 'conversion', '', 'gclid', 'g1', 'journey',
             '2024-01-01 10:00:00+00:00', 100, 'USD', 'UNSPECIFIED', 'UNSPECIFIED', '{}', 'accepted', ?, ?)`,
  ).run(slug, now, now);

  const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get(slug);
  // fetchImpl that returns null order (forces fallback path)
  const failFetch = async () => ({ ok: false, json: async () => ({}) });

  // Refund 1: $24 → net should be 76
  const r1 = await processRefund(db, store, { id: '1001' }, { id: '900001', refund_line_items: [{ subtotal: '24.00' }] }, null, { fetchImpl: failFetch });
  assert.equal(r1, 'restatement');
  const row1 = db.prepare(`SELECT value FROM tracking_upload_queue WHERE store_slug = ? AND refund_id = '900001'`).get(slug);
  assert.ok(row1, 'refund 1 row should exist');
  assert.equal(row1.value, 76);

  // Refund 2: $36 → net should be 76-36=40
  const r2 = await processRefund(db, store, { id: '1001' }, { id: '900002', refund_line_items: [{ subtotal: '36.00' }] }, null, { fetchImpl: failFetch });
  assert.equal(r2, 'restatement');
  const row2 = db.prepare(`SELECT value FROM tracking_upload_queue WHERE store_slug = ? AND refund_id = '900002'`).get(slug);
  assert.ok(row2, 'refund 2 row should exist');
  assert.equal(row2.value, 40);

  // Refund 3: $30 → net should be 40-30=10
  const r3 = await processRefund(db, store, { id: '1001' }, { id: '900003', refund_line_items: [{ subtotal: '30.00' }] }, null, { fetchImpl: failFetch });
  assert.equal(r3, 'restatement');
  const row3 = db.prepare(`SELECT value FROM tracking_upload_queue WHERE store_slug = ? AND refund_id = '900003'`).get(slug);
  assert.ok(row3, 'refund 3 row should exist');
  assert.equal(row3.value, 10);
});

// T9.2: HMAC verification via the actual webhook route handler
test('webhook route: missing HMAC returns 401 via real handler', async () => {
  const db = makeDb();
  const slug = 'adler-house';
  db.prepare(`INSERT INTO stores (slug, shopify_domain, shopify_client_secret_enc, market) VALUES (?, ?, ?, ?)`).run(slug, 'test.myshopify.com', '', 'US');

  const { mountTrackingWebhooks } = await import('../server/tracking/routes.js');
  const handlers = {};
  const mockApp = {
    get: (path, ...rest) => { handlers[`GET ${path}`] = rest[rest.length - 1]; },
    post: (path, ...rest) => { handlers[`POST ${path}`] = rest[rest.length - 1]; },
    options: (path, handler) => { handlers[`OPTIONS ${path}`] = handler; },
  };
  mountTrackingWebhooks(mockApp, db);
  const handler = handlers['POST /webhooks/tracking/orders_paid'];
  assert.ok(handler, 'orders_paid route should exist');

  // The handler is wrapped in asyncRoute which doesn't return a promise.
  // Use a promise to wait for the response.
  const { promise, resolve } = Promise.withResolvers();
  let statusCode = 0;
  let body = {};
  const mockRes = {
    status: (code) => { statusCode = code; return { json: (b) => { body = b; resolve(); }, send: (s) => { resolve(); } }; },
    send: (s) => { resolve(); },
  };
  const mockNext = (err) => { resolve(); };
  // Request with valid domain but missing HMAC header
  handler(
    { headers: { 'x-shopify-shop-domain': 'test.myshopify.com', 'x-shopify-webhook-id': 'wh1', 'x-shopify-hmac-sha256': '' }, rawBody: '{}' },
    mockRes,
    mockNext,
  );
  await promise;
  assert.equal(statusCode, 401, 'missing HMAC should return 401');
});

// T9.3: Pixel CORS preflight + POST through the real app.
// New endpoint maps store via body.shop (myshopifyDomain), no X-Pixel-Token required.
test('pixel: real app preflight and POST returns 200 with shop-mapped store', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createApp } = await import('../server/app.js');
  const { openDatabase } = await import('../server/db.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pixel-app-'));
  const db = openDatabase({ dataDir: dir });
  const domain = 'pixel-test.myshopify.com';
  db.prepare(`UPDATE stores SET shopify_domain = ? WHERE slug = 'adler-bay'`).run(domain);
  const app = createApp(db);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // CORS preflight — global cors() in app.js handles OPTIONS.
    const pre = await fetch(`${base}/tracking/pixel`, {
      method: 'OPTIONS',
      headers: {
        origin: `https://${domain}`,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,x-pixel-token',
      },
    });
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get('access-control-allow-headers') || '', /x-pixel-token/i);

    // Valid POST: shop + checkout_token (no X-Pixel-Token required).
    const post = await fetch(`${base}/tracking/pixel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `https://${domain}` },
      body: JSON.stringify({ shop: domain, checkout_token: 'tok_test1' }),
    });
    assert.equal(post.status, 200, 'valid shop POST must return 200');

    // Bad origin must be rejected.
    const bad = await fetch(`${base}/tracking/pixel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example.com' },
      body: JSON.stringify({ shop: domain, checkout_token: 'tok_test2' }),
    });
    assert.notEqual(bad.status, 200, 'bad origin must be rejected');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close?.();
  }
});

test('queueStats: includes capture_by_source breakdown', () => {
  const db = makeDb();
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, order_id, event_type, click_id, click_source, value, currency, status, created_at, updated_at)
     VALUES ('adler-house', 'o1', 'conversion', 'g1', 'journey', 50, 'USD', 'accepted', ?, ?)`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, order_id, event_type, click_id, click_source, value, currency, status, refund_id, created_at, updated_at)
     VALUES ('adler-house', 'o2', 'conversion', 'g2', 'cart_attr', 50, 'USD', 'accepted', '', ?, ?)`,
  ).run(now, now);
  const stats = queueStats(db, 'adler-house');
  assert.ok(stats.capture_by_source, 'capture_by_source should exist');
  assert.equal(stats.capture_by_source.journey, 1);
  assert.equal(stats.capture_by_source.cart_attr, 1);
});
