import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';

import { verifyHmac, recordWebhook } from '../server/tracking/webhooks.js';
import { parseClickIds, captureFromOrder, hashEmail, hashPhone, resolveConsent, orderNetValue, isOnlineStoreOrder } from '../server/tracking/capture.js';
import { buildConversionPayload, buildAdjustmentPayload, ALLOW_LIST, executeTracking } from '../server/tracking/composio.js';
import { processQueueRow, queueStats } from '../server/tracking/queue.js';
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

test('captureFromOrder: journey takes priority over noteAttributes', () => {
  const order = makeOrder({
    customerJourneySummary: {
      firstVisit: { landingPage: '/?gclid=journey-id', occurredAt: '', utmParameters: {} },
      lastVisit: null,
    },
    noteAttributes: [{ name: '_gclid', value: 'note-id' }],
    landingSite: '/?gclid=landing-id',
  });
  const result = captureFromOrder(order);
  assert.equal(result.click_id, 'journey-id');
  assert.equal(result.click_source, 'journey');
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

test('resolveConsent: Adler Bay with SUBSCRIBED email gets GRANTED', () => {
  const order = makeOrder({
    customer: {
      ...makeOrder().customer,
      emailMarketingConsent: { marketingState: 'SUBSCRIBED' },
    },
  });
  const consent = resolveConsent(order, 'UK');
  assert.equal(consent.ad_user_data, 'GRANTED');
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
  assert.ok(ALLOW_LIST.has('GOOGLEADS_CREATE_CONVERSION_ACTION'));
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
  assert.equal(payload.gclid, 'abc123');
  assert.equal(payload.validate_only, true);
  assert.equal(payload.order_id, '5001');
  assert.equal(payload.conversion_value, 89.99);
  assert.ok(!('gbraid' in payload));
  assert.ok(!('wbraid' in payload));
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
  assert.ok(!payload.user_identifiers, 'user_identifiers must be absent when consent is DENIED');
  assert.equal(payload.consent_ad_user_data, 'DENIED');
});

test('buildAdjustmentPayload: RETRACTION has no restatement_value', () => {
  const row = {
    order_id: '5003', conversion_time: '', value: 0, currency: 'USD',
    click_id_type: '', click_id: '', click_source: '',
    consent_ad_user_data: 'UNSPECIFIED', consent_ad_personalization: 'UNSPECIFIED',
    user_data_hash_json: '{}', event_type: 'retraction',
  };
  const payload = buildAdjustmentPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, true);
  assert.equal(payload.adjustment_type, 'RETRACTION');
  assert.ok(!('restatement_value' in payload));
});

test('buildAdjustmentPayload: RESTATEMENT includes new value', () => {
  const row = {
    order_id: '5004', conversion_time: '', value: 45.00, currency: 'GBP',
    click_id_type: '', click_id: '', click_source: '',
    consent_ad_user_data: 'UNSPECIFIED', consent_ad_personalization: 'UNSPECIFIED',
    user_data_hash_json: '{}', event_type: 'restatement',
  };
  const payload = buildAdjustmentPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, false);
  assert.equal(payload.adjustment_type, 'RESTATEMENT');
  assert.equal(payload.restatement_value, 45.00);
  assert.equal(payload.restatement_currency_code, 'GBP');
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
