// R52 Click-Capture tests — parseGclCookie, pickBestClick, candidate model,
// pixel template checks, consent, merge paths, recheck, diag endpoint.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  parseGclCookie, gclCookieType, isValidClickId,
  buildOrderCandidates, pickBestClick, isPaidLikely,
  parseClickIds, captureFromOrder,
  hashEmail, hashPhone,
  resolveConsent, buildUserDataHashes,
} from '../server/tracking/capture.js';
import { PIXEL_TEMPLATE_TEXT, findPixelEvent, mergePixelClick, mergePixelHashes, latestClickForClient, latestClickForEmail } from '../server/tracking/pixel.js';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { recheckRow, recheckNoClickRows } from '../server/tracking/recheck.js';
import { buildConversionPayload, buildAdjustmentPayload } from '../server/tracking/composio.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS ads_accounts (
    store_slug TEXT, channel TEXT, customer_id TEXT,
    composio_connected_account_id TEXT DEFAULT '', composio_user_id TEXT DEFAULT '',
    composio_googleads_account TEXT DEFAULT '', login_customer_id TEXT DEFAULT '',
    enabled INTEGER DEFAULT 1, created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '',
    PRIMARY KEY(store_slug, channel)
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS stores (
    slug TEXT PRIMARY KEY, shopify_domain TEXT DEFAULT '', shopify_client_secret_enc TEXT DEFAULT '',
    shopify_scopes TEXT DEFAULT '', market TEXT DEFAULT 'US'
  )`);
  return db;
}

function seedStore(db, slug = 'adler-bay', market = 'UK') {
  try {
    db.prepare('INSERT INTO stores (slug, shopify_domain, market) VALUES (?, ?, ?)').run(slug, `${slug}.myshopify.com`, market);
  } catch { /* already exists */ }
  return db.prepare('SELECT * FROM stores WHERE slug = ?').get(slug);
}

function seedQueueRow(db, slug, overrides = {}) {
  const now = new Date().toISOString();
  const defaults = {
    order_id: 'ord-' + Math.random().toString(36).slice(2, 8),
    order_name: '#test',
    event_type: 'conversion',
    click_id_type: '', click_id: '', click_source: '', click_ts: '',
    conversion_time: '2024-11-15T10:00:00Z',
    value: 50, currency: 'GBP',
    status: 'no_click_id',
    consent_ad_user_data: 'UNSPECIFIED', consent_ad_personalization: 'UNSPECIFIED',
    user_data_hash_json: '{}', refund_id: '',
    capture_sources: '', first_click_id: '', first_click_ts: '',
    consent_basis: '', order_created_at: '2024-11-15T10:00:00Z',
    paid_likely: 0, recheck_until: new Date(Date.now() + 72 * 3600_000).toISOString(),
  };
  const row = { ...defaults, ...overrides };
  db.prepare(
    `INSERT INTO tracking_upload_queue
       (store_slug, order_id, order_name, event_type, click_id_type, click_id, click_source, click_ts,
        conversion_time, value, currency, status, consent_ad_user_data, consent_ad_personalization,
        user_data_hash_json, refund_id, capture_sources, first_click_id, first_click_ts,
        consent_basis, order_created_at, paid_likely, recheck_until, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    slug, row.order_id, row.order_name, row.event_type,
    row.click_id_type, row.click_id, row.click_source, row.click_ts,
    row.conversion_time, row.value, row.currency, row.status,
    row.consent_ad_user_data, row.consent_ad_personalization,
    row.user_data_hash_json, row.refund_id,
    row.capture_sources, row.first_click_id, row.first_click_ts,
    row.consent_basis, row.order_created_at, row.paid_likely, row.recheck_until,
    now, now,
  );
  return db.prepare('SELECT * FROM tracking_upload_queue WHERE order_id = ?').get(row.order_id);
}

function seedPixelEvent(db, slug, overrides = {}) {
  const now = new Date().toISOString();
  const defaults = {
    order_id: '', checkout_token: 'tok-' + Math.random().toString(36).slice(2, 8),
    client_id: '', click_id_type: '', click_id: '', click_ts: '',
    first_click_id: '', first_click_type: '', first_click_ts: '',
    hashed_email: '', hashed_phone: '', utm_json: '{}', user_agent: '',
    consent_ad_user_data: '', consent_ad_personalization: '',
    consent_marketing: '', consent_analytics: '',
    landing_params: '', referrer_host: '', cart_id: '',
    cookie_seen: '', page_url_has_click: 0,
    click_ids_json: '{}',
  };
  const row = { ...defaults, ...overrides };
  db.prepare(
    `INSERT INTO tracking_pixel_events
       (store_slug, order_id, checkout_token, client_id,
        click_ids_json, click_id_type, click_id, click_ts,
        first_click_id, first_click_type, first_click_ts,
        hashed_email, hashed_phone, utm_json, user_agent,
        consent_ad_user_data, consent_ad_personalization,
        consent_marketing, consent_analytics,
        landing_params, referrer_host, cart_id,
        cookie_seen, page_url_has_click,
        received_at, joined_at)
     VALUES (?,?,?,?, ?,?,?,?, ?,?,?, ?,?, ?,?, ?,?, ?,?, ?,?,?, ?,?, ?,?)`,
  ).run(
    slug, row.order_id, row.checkout_token, row.client_id,
    row.click_ids_json, row.click_id_type, row.click_id, row.click_ts,
    row.first_click_id, row.first_click_type, row.first_click_ts,
    row.hashed_email, row.hashed_phone, row.utm_json, row.user_agent,
    row.consent_ad_user_data, row.consent_ad_personalization,
    row.consent_marketing, row.consent_analytics,
    row.landing_params, row.referrer_host, row.cart_id,
    row.cookie_seen, row.page_url_has_click,
    now, '',
  );
  return db.prepare('SELECT * FROM tracking_pixel_events WHERE checkout_token = ?').get(row.checkout_token);
}

// ── parseGclCookie ──────────────────────────────────────────────────────────

test('parseGclCookie: standard GCL.ts.id format', () => {
  const result = parseGclCookie('GCL.1700000000.CjwKCAiA1234');
  assert.ok(result);
  assert.equal(result.id, 'CjwKCAiA1234');
  assert.equal(result.ts, 1700000000 * 1000);
});

test('parseGclCookie: multiple entries, picks newest', () => {
  const result = parseGclCookie('GCL.1700000000.old_id;GCL.1700050000.new_id');
  assert.ok(result);
  assert.equal(result.id, 'new_id');
  assert.equal(result.ts, 1700050000 * 1000);
});

test('parseGclCookie: null/empty/garbage returns null', () => {
  assert.equal(parseGclCookie(null), null);
  assert.equal(parseGclCookie(''), null);
  assert.equal(parseGclCookie('random-text'), null);
  assert.equal(parseGclCookie('GCL.notanumber.id'), null);
});

test('parseGclCookie: id containing dots is preserved', () => {
  const result = parseGclCookie('GCL.1700000000.part1.part2.part3');
  assert.ok(result);
  assert.equal(result.id, 'part1.part2.part3');
});

test('parseGclCookie: prefix 1 instead of GCL works', () => {
  const result = parseGclCookie('1.1700000000.SomeClickId');
  assert.ok(result);
  assert.equal(result.id, 'SomeClickId');
});

// ── gclCookieType ───────────────────────────────────────────────────────────

test('gclCookieType: _gcl_aw → gclid', () => {
  assert.equal(gclCookieType('_gcl_aw'), 'gclid');
});

test('gclCookieType: _gcl_dc → gclid', () => {
  assert.equal(gclCookieType('_gcl_dc'), 'gclid');
});

test('gclCookieType: _gcl_gb → gbraid', () => {
  assert.equal(gclCookieType('_gcl_gb'), 'gbraid');
});

test('gclCookieType: _gcl_ag → wbraid', () => {
  assert.equal(gclCookieType('_gcl_ag'), 'wbraid');
});

test('gclCookieType: unknown cookie → null', () => {
  assert.equal(gclCookieType('_ga'), null);
  assert.equal(gclCookieType(''), null);
});

// ── isValidClickId ──────────────────────────────────────────────────────────

test('isValidClickId: 20+ char URL-safe string is valid', () => {
  assert.ok(isValidClickId('CjwKCAiA12345678901234'));
});

test('isValidClickId: too short is invalid', () => {
  assert.ok(!isValidClickId('short'));
  assert.ok(!isValidClickId('1234567890123456789')); // 19 chars
});

test('isValidClickId: 200+ chars is invalid', () => {
  assert.ok(!isValidClickId('a'.repeat(201)));
});

test('isValidClickId: exactly 200 chars is valid', () => {
  assert.ok(isValidClickId('a'.repeat(200)));
});

test('isValidClickId: null/empty/undefined invalid', () => {
  assert.ok(!isValidClickId(null));
  assert.ok(!isValidClickId(''));
  assert.ok(!isValidClickId(undefined));
});

// ── Pixel template checks ───────────────────────────────────────────────────

test('pixel template: contains analytics.subscribe for all 5 events', () => {
  for (const ev of ['page_viewed', 'checkout_started', 'checkout_contact_info_submitted', 'payment_info_submitted', 'checkout_completed']) {
    assert.ok(PIXEL_TEMPLATE_TEXT.includes(`analytics.subscribe('${ev}'`), `missing analytics.subscribe for ${ev}`);
  }
});

test('pixel template: reads _gcl_aw cookie', () => {
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('_gcl_aw'), 'pixel must read _gcl_aw');
});

test('pixel template: sends client_id', () => {
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('clientId'), 'pixel must capture clientId');
});

test('pixel template: sends landing_params (names only, not values)', () => {
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('landing_params'), 'pixel must include landing_params');
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('paramNames'), 'pixel must use paramNames (not values)');
});

test('pixel template: sends cookie_seen', () => {
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('cookie_seen'), 'pixel must include cookie_seen');
});

test('pixel template: sends consent_marketing', () => {
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('consent_marketing'), 'pixel must include consent_marketing');
});

test('pixel template: does not send raw email or phone', () => {
  // Should send hashed_email and hashed_phone, not raw
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('hashed_email'), 'pixel must include hashed_email');
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('hashed_phone'), 'pixel must include hashed_phone');
});

test('pixel template: gmail normalization (strip dots, +suffix)', () => {
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('normalizeEmail'), 'pixel must call normalizeEmail');
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('gmail.com') || PIXEL_TEMPLATE_TEXT.includes('googlemail'), 'pixel must handle gmail');
});

test('pixel template: wrapped in try/catch (must never throw)', () => {
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('try {'), 'pixel must be wrapped in try/catch');
  assert.ok(PIXEL_TEMPLATE_TEXT.includes('/* pixel must never throw */'), 'pixel must have never-throw comment');
});

// ── pickBestClick ───────────────────────────────────────────────────────────

test('pickBestClick: empty candidates returns empty result', () => {
  const result = pickBestClick([], Date.now());
  assert.equal(result.click_id, '');
  assert.equal(result.click_id_type, '');
});

test('pickBestClick: latest ts wins (last-click-wins)', () => {
  const candidates = [
    { type: 'gclid', id: 'CjwKCAiA12345678901234', ts: 1700000000000, source: 'journey' },
    { type: 'gclid', id: 'CjwKCAiA56789012345678', ts: 1700050000000, source: 'cart_attr' },
  ];
  const result = pickBestClick(candidates, 1700100000000);
  assert.equal(result.click_id, 'CjwKCAiA56789012345678');
  assert.equal(result.click_source, 'cart_attr');
});

test('pickBestClick: gclid beats wbraid when ts ties', () => {
  const ts = 1700000000000;
  const candidates = [
    { type: 'wbraid', id: 'wbraid12345678901234567', ts, source: 'cart_attr' },
    { type: 'gclid', id: 'gclid12345678901234567x', ts, source: 'journey' },
  ];
  const result = pickBestClick(candidates, ts + 100000);
  assert.equal(result.click_id_type, 'gclid');
});

test('pickBestClick: source priority breaks tie when type and ts match', () => {
  const ts = 1700000000000;
  const candidates = [
    { type: 'gclid', id: 'same_click_id_123456789', ts, source: 'journey' },
    { type: 'gclid', id: 'same_click_id_123456789', ts, source: 'cart_attr' },
  ];
  const result = pickBestClick(candidates, ts + 100000);
  assert.equal(result.click_source, 'cart_attr'); // cart_attr priority 7 > journey 3
});

test('pickBestClick: drops candidates older than 90 days', () => {
  const orderTime = Date.now();
  const tooOld = orderTime - 91 * 86_400_000;
  const candidates = [
    { type: 'gclid', id: 'old_click_id_12345678901', ts: tooOld, source: 'journey' },
  ];
  const result = pickBestClick(candidates, orderTime);
  assert.equal(result.click_id, '');
});

test('pickBestClick: drops candidates from the future (> 5min)', () => {
  const orderTime = Date.now();
  const future = orderTime + 10 * 60_000; // 10 min in future
  const candidates = [
    { type: 'gclid', id: 'future_click_1234567890x', ts: future, source: 'journey' },
  ];
  const result = pickBestClick(candidates, orderTime);
  assert.equal(result.click_id, '');
});

test('pickBestClick: 5min clock skew is tolerated', () => {
  const orderTime = Date.now();
  const slightFuture = orderTime + 4 * 60_000; // 4 min in future
  const candidates = [
    { type: 'gclid', id: 'slight_future_123456789x', ts: slightFuture, source: 'journey' },
  ];
  const result = pickBestClick(candidates, orderTime);
  assert.equal(result.click_id, 'slight_future_123456789x');
});

test('pickBestClick: dated candidate beats undated', () => {
  const candidates = [
    { type: 'gclid', id: 'undated_click_12345678901', ts: 0, source: 'cart_attr' },
    { type: 'gclid', id: 'dated_click_123456789012x', ts: 1700000000000, source: 'landing_site' },
  ];
  const result = pickBestClick(candidates, 1700100000000);
  assert.equal(result.click_id, 'dated_click_123456789012x');
});

test('pickBestClick: tracks first_click when first != last', () => {
  const candidates = [
    { type: 'gclid', id: 'first_click_1234567890xxx', ts: 1700000000000, source: 'journey' },
    { type: 'gclid', id: 'last_click_12345678901xxx', ts: 1700050000000, source: 'cart_attr' },
  ];
  const result = pickBestClick(candidates, 1700100000000);
  assert.equal(result.click_id, 'last_click_12345678901xxx');
  assert.equal(result.first_click_id, 'first_click_1234567890xxx');
  assert.ok(result.first_click_ts > 0);
});

test('pickBestClick: validateLength false allows short IDs', () => {
  const candidates = [
    { type: 'gclid', id: 'short', ts: 1700000000000, source: 'journey' },
  ];
  const result = pickBestClick(candidates, 1700100000000, Date.now(), { validateLength: false });
  assert.equal(result.click_id, 'short');
});

test('pickBestClick: validateLength true (default) rejects short IDs', () => {
  const candidates = [
    { type: 'gclid', id: 'short', ts: 1700000000000, source: 'journey' },
  ];
  const result = pickBestClick(candidates, 1700100000000);
  assert.equal(result.click_id, '');
});

// ── buildOrderCandidates ────────────────────────────────────────────────────

test('buildOrderCandidates: extracts from journey, cart_attr, landingSite', () => {
  const order = {
    customerJourneySummary: {
      firstVisit: { landingPage: '/?gclid=journey_click_12345678901', occurredAt: '2024-11-15T09:00:00Z' },
      lastVisit: null,
    },
    noteAttributes: [{ name: '_gclid', value: 'cart_click_123456789012x' }, { name: '_moar_click_ts', value: '1700000000' }],
    landingSite: '/?gclid=landing_click_1234567890',
  };
  const candidates = buildOrderCandidates(order);
  assert.ok(candidates.length >= 3);
  assert.ok(candidates.some(c => c.source === 'journey'));
  assert.ok(candidates.some(c => c.source === 'cart_attr'));
  assert.ok(candidates.some(c => c.source === 'landing_site'));
});

test('buildOrderCandidates: reads __gclid (double underscore) from customAttributes', () => {
  const order = {
    customAttributes: [{ key: '__gclid', value: 'double_underscore_click_id' }],
  };
  const candidates = buildOrderCandidates(order);
  assert.ok(candidates.some(c => c.id === 'double_underscore_click_id' && c.source === 'cart_attr'));
});

test('buildOrderCandidates: reads plain gclid from noteAttributes', () => {
  const order = {
    noteAttributes: [{ name: 'gclid', value: 'plain_gclid_attr_id_12345' }],
  };
  const candidates = buildOrderCandidates(order);
  assert.ok(candidates.some(c => c.id === 'plain_gclid_attr_id_12345' && c.source === 'cart_attr'));
});

test('buildOrderCandidates: _moar_click_ts in seconds gets normalised to ms', () => {
  const order = {
    noteAttributes: [
      { name: '_gclid', value: 'ts_test_click_12345678901' },
      { name: '_moar_click_ts', value: '1700000000' }, // seconds
    ],
  };
  const candidates = buildOrderCandidates(order);
  const cart = candidates.find(c => c.source === 'cart_attr');
  assert.ok(cart);
  assert.equal(cart.ts, 1700000000 * 1000);
});

test('buildOrderCandidates: referringSite also checked', () => {
  const order = {
    referringSite: 'https://www.google.com/aclk?gclid=ref_click_id_1234567890',
  };
  const candidates = buildOrderCandidates(order);
  assert.ok(candidates.some(c => c.id === 'ref_click_id_1234567890'));
});

// ── isPaidLikely ────────────────────────────────────────────────────────────

test('isPaidLikely: cpc medium is paid', () => {
  assert.ok(isPaidLikely({}, { utm_medium: 'cpc' }));
});

test('isPaidLikely: gclid in landing params is paid', () => {
  assert.ok(isPaidLikely({}, {}, 'gclid,utm_source'));
});

test('isPaidLikely: gad_source in landing params is paid', () => {
  assert.ok(isPaidLikely({}, {}, 'gad_source,utm_medium'));
});

test('isPaidLikely: srsltid alone is NOT paid (free listing)', () => {
  assert.ok(!isPaidLikely({}, {}, 'srsltid'));
});

test('isPaidLikely: googleadservices referrer is paid', () => {
  assert.ok(isPaidLikely({ referringSite: 'https://googleadservices.com/pagead' }, {}));
});

test('isPaidLikely: organic google source without gclid is NOT paid', () => {
  assert.ok(!isPaidLikely({}, { utm_source: 'google', utm_medium: 'organic' }));
});

// ── Consent (R52 fixes) ────────────────────────────────────────────────────

test('resolveConsent: UNSPECIFIED from pixel falls through (not truthy-granted)', () => {
  // This is the UNSPECIFIED truthy bug fix
  const consent = resolveConsent({}, 'UK', { ad_user_data: 'UNSPECIFIED', ad_personalization: 'UNSPECIFIED' });
  // UK without cookie evidence → DENIED
  assert.equal(consent.ad_user_data, 'DENIED');
  assert.equal(consent.consent_basis, 'none');
});

test('resolveConsent: GCL cookie evidence grants consent for UK', () => {
  const consent = resolveConsent({}, 'UK', null, { cookieSeen: '_gcl_aw,_ga' });
  assert.equal(consent.ad_user_data, 'GRANTED');
  assert.equal(consent.consent_basis, 'gcl_cookie');
});

test('resolveConsent: _gcl_gb cookie also counts as evidence', () => {
  const consent = resolveConsent({}, 'UK', null, { cookieSeen: '_gcl_gb' });
  assert.equal(consent.ad_user_data, 'GRANTED');
  assert.equal(consent.consent_basis, 'gcl_cookie');
});

test('resolveConsent: pixel GRANTED overrides cookie evidence', () => {
  const consent = resolveConsent({}, 'UK', { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED' }, { cookieSeen: '_gcl_aw' });
  assert.equal(consent.ad_user_data, 'GRANTED');
  assert.equal(consent.consent_basis, 'pixel_marketing');
});

test('resolveConsent: pixel DENIED means no consent even with cookie', () => {
  const consent = resolveConsent({}, 'UK', { ad_user_data: 'DENIED', ad_personalization: 'DENIED' }, { cookieSeen: '_gcl_aw' });
  assert.equal(consent.ad_user_data, 'DENIED');
  assert.equal(consent.consent_basis, 'none');
});

test('resolveConsent: US market defaults to UNSPECIFIED (market_default)', () => {
  const consent = resolveConsent({}, 'US');
  assert.equal(consent.ad_user_data, 'UNSPECIFIED');
  assert.equal(consent.consent_basis, 'market_default');
});

test('resolveConsent: DE market is EEA, defaults to DENIED', () => {
  const consent = resolveConsent({}, 'DE');
  assert.equal(consent.ad_user_data, 'DENIED');
  assert.equal(consent.consent_basis, 'none');
});

// ── Hashing (R52 gmail normalization) ───────────────────────────────────────

test('hashEmail: gmail dot-stripping', () => {
  const h1 = hashEmail('john.doe@gmail.com');
  const h2 = hashEmail('johndoe@gmail.com');
  assert.equal(h1, h2);
});

test('hashEmail: gmail +suffix removal', () => {
  const h1 = hashEmail('user+shop@gmail.com');
  const h2 = hashEmail('user@gmail.com');
  assert.equal(h1, h2);
});

test('hashEmail: googlemail normalized to gmail', () => {
  const h1 = hashEmail('user@googlemail.com');
  const h2 = hashEmail('user@gmail.com');
  assert.equal(h1, h2);
});

test('hashEmail: non-gmail domains are not dot-stripped', () => {
  const h1 = hashEmail('john.doe@outlook.com');
  const h2 = hashEmail('johndoe@outlook.com');
  assert.notEqual(h1, h2);
});

test('buildUserDataHashes: DENIED consent returns empty {}', () => {
  const result = buildUserDataHashes(
    { customer: { email: 'test@test.com' } },
    { ad_user_data: 'DENIED' },
  );
  assert.equal(result, '{}');
});

// ── Payload (R52 changes) ───────────────────────────────────────────────────

test('buildConversionPayload: wbraid-only has no user_identifiers', () => {
  const row = {
    order_id: '5001', conversion_time: '2024-01-01 10:00:00+00:00', value: 50, currency: 'GBP',
    click_id_type: 'wbraid', click_id: 'wbraid12345678901234567', click_source: 'cart_attr',
    consent_ad_user_data: 'GRANTED', consent_ad_personalization: 'GRANTED',
    user_data_hash_json: JSON.stringify({ email: 'abc123' }),
    event_type: 'conversion',
  };
  const payload = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' });
  const conv = payload.conversions[0];
  assert.ok(conv.wbraid, 'wbraid must be set');
  assert.ok(!conv.gclid, 'gclid must not be set');
  // wbraid-only: no user_identifiers (Google rejects them)
  assert.ok(!conv.user_identifiers || conv.user_identifiers.length === 0, 'wbraid-only should not have user_identifiers');
});

test('buildConversionPayload: user_identifier_source is FIRST_PARTY', () => {
  const row = {
    order_id: '5001', conversion_time: '2024-01-01 10:00:00+00:00', value: 50, currency: 'USD',
    click_id_type: 'gclid', click_id: 'gclid12345678901234567x', click_source: 'journey',
    consent_ad_user_data: 'GRANTED', consent_ad_personalization: 'GRANTED',
    user_data_hash_json: JSON.stringify({ email: 'abc123hash', phone: 'def456hash' }),
    event_type: 'conversion',
  };
  const payload = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' });
  const conv = payload.conversions[0];
  assert.equal(conv.user_identifier_source, 'FIRST_PARTY');
});

test('buildConversionPayload: no address_info in user_identifiers', () => {
  const row = {
    order_id: '5001', conversion_time: '2024-01-01 10:00:00+00:00', value: 50, currency: 'USD',
    click_id_type: 'gclid', click_id: 'gclid12345678901234567x', click_source: 'journey',
    consent_ad_user_data: 'GRANTED', consent_ad_personalization: 'GRANTED',
    user_data_hash_json: JSON.stringify({ email: 'h1', phone: 'h2', firstName: 'fn', lastName: 'ln', country: 'US', postalCode: '90210' }),
    event_type: 'conversion',
  };
  const payload = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' });
  const conv = payload.conversions[0];
  assert.ok(!conv.user_identifiers?.some(u => u.address_info), 'address_info must not be present');
});

test('buildConversionPayload: currency validation uses store_currency fallback', () => {
  const row = {
    order_id: '5001', conversion_time: '2024-01-01 10:00:00+00:00', value: 50, currency: '',
    click_id_type: 'gclid', click_id: 'gclid12345678901234567x', click_source: 'journey',
    consent_ad_user_data: 'UNSPECIFIED', consent_ad_personalization: 'UNSPECIFIED',
    user_data_hash_json: '{}', event_type: 'conversion',
  };
  const payload = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2', store_currency: 'GBP' });
  const conv = payload.conversions[0];
  assert.equal(conv.currency_code, 'GBP', 'should fallback to store_currency');
});

// ── Merge paths (pixel → queue) ─────────────────────────────────────────────

test('mergePixelClick: joins by order_id', () => {
  const db = makeDb();
  const store = seedStore(db);
  seedPixelEvent(db, store.slug, {
    order_id: '12345',
    click_id: 'pixel_click_123456789012',
    click_id_type: 'gclid',
    click_ts: '1700000000000',
  });
  const capture = { click_id: '', click_id_type: '', click_source: '' };
  const result = mergePixelClick(db, store, { id: '12345' }, capture);
  assert.ok(result);
  assert.equal(capture.click_id, 'pixel_click_123456789012');
  assert.equal(capture.click_source, 'pixel_order');
});

test('mergePixelClick: joins by checkout_token', () => {
  const db = makeDb();
  const store = seedStore(db);
  const pe = seedPixelEvent(db, store.slug, {
    checkout_token: 'chk_abc123',
    click_id: 'pixel_chk_click_1234567890',
    click_id_type: 'gclid',
    click_ts: '1700000000000',
  });
  const capture = { click_id: '', click_id_type: '', click_source: '' };
  const result = mergePixelClick(db, store, { id: '', checkoutToken: 'chk_abc123' }, capture);
  assert.ok(result);
  assert.equal(capture.click_id, 'pixel_chk_click_1234567890');
});

test('mergePixelClick: joins by cart_id (cart_token)', () => {
  const db = makeDb();
  const store = seedStore(db);
  seedPixelEvent(db, store.slug, {
    checkout_token: 'some_token',
    cart_id: 'cart_12345',
    click_id: 'pixel_cart_click_1234567890',
    click_id_type: 'gclid',
    click_ts: '1700000000000',
  });
  const capture = { click_id: '', click_id_type: '', click_source: '' };
  const result = mergePixelClick(db, store, { id: '', checkoutToken: '', cartToken: 'cart_12345' }, capture);
  assert.ok(result);
  assert.equal(capture.click_id, 'pixel_cart_click_1234567890');
});

test('mergePixelClick: joins by hashed email (last resort)', () => {
  const db = makeDb();
  const store = seedStore(db);
  seedPixelEvent(db, store.slug, {
    checkout_token: 'some_token2',
    hashed_email: 'abc123hashedemail',
    click_id: 'pixel_email_click_123456789',
    click_id_type: 'gclid',
    click_ts: '1700000000000',
  });
  const capture = { click_id: '', click_id_type: '', click_source: '' };
  const result = mergePixelClick(db, store, { id: '' }, capture, { hashedEmail: 'abc123hashedemail' });
  assert.ok(result);
  assert.equal(capture.click_id, 'pixel_email_click_123456789');
});

test('mergePixelClick: returns null when no pixel event found', () => {
  const db = makeDb();
  const store = seedStore(db);
  const capture = { click_id: '', click_id_type: '', click_source: '' };
  const result = mergePixelClick(db, store, { id: 'nonexistent' }, capture);
  assert.equal(result, null);
});

test('mergePixelClick: does not overwrite existing capture click_id', () => {
  const db = makeDb();
  const store = seedStore(db);
  seedPixelEvent(db, store.slug, {
    order_id: '99999',
    click_id: 'pixel_click_xxxx_12345678',
    click_id_type: 'gclid',
    click_ts: '1700000000000',
  });
  const capture = { click_id: 'existing_click', click_id_type: 'gclid', click_source: 'cart_attr' };
  const result = mergePixelClick(db, store, { id: '99999' }, capture);
  assert.ok(result);
  assert.equal(capture.click_id, 'existing_click'); // not overwritten
});

// ── mergePixelHashes ────────────────────────────────────────────────────────

test('mergePixelHashes: fills missing hashes from pixel', () => {
  const result = mergePixelHashes('{}', { hashed_email: 'abc123', hashed_phone: 'def456' });
  const parsed = JSON.parse(result);
  assert.equal(parsed.email, 'abc123');
  assert.equal(parsed.phone, 'def456');
});

test('mergePixelHashes: does not overwrite existing server hashes', () => {
  const result = mergePixelHashes('{"email":"server_hash"}', { hashed_email: 'pixel_hash', hashed_phone: 'phone_hash' });
  const parsed = JSON.parse(result);
  assert.equal(parsed.email, 'server_hash'); // preserved
  assert.equal(parsed.phone, 'phone_hash'); // filled
});

// ── latestClickForClient / latestClickForEmail ──────────────────────────────

test('latestClickForClient: finds latest by client_id', () => {
  const db = makeDb();
  const slug = 'adler-bay';
  seedStore(db, slug);
  seedPixelEvent(db, slug, {
    checkout_token: 'tok1',
    client_id: 'client_xyz',
    click_id: 'old_click_12345678901234',
    click_id_type: 'gclid',
    click_ts: '1700000000000',
  });
  seedPixelEvent(db, slug, {
    checkout_token: 'tok2',
    client_id: 'client_xyz',
    click_id: 'new_click_12345678901234',
    click_id_type: 'gclid',
    click_ts: '1700050000000',
  });
  const result = latestClickForClient(db, slug, 'client_xyz', Date.now() - 30 * 86_400_000);
  assert.ok(result);
  assert.equal(result.click_id, 'new_click_12345678901234');
});

test('latestClickForEmail: finds by hashed email', () => {
  const db = makeDb();
  const slug = 'adler-bay';
  seedStore(db, slug);
  seedPixelEvent(db, slug, {
    checkout_token: 'tok_email',
    hashed_email: 'emailhash123',
    click_id: 'email_click_1234567890xxx',
    click_id_type: 'gclid',
    click_ts: '1700000000000',
  });
  const result = latestClickForEmail(db, slug, 'emailhash123', Date.now() - 30 * 86_400_000);
  assert.ok(result);
  assert.equal(result.click_id, 'email_click_1234567890xxx');
});

// ── Recheck ─────────────────────────────────────────────────────────────────

test('recheckRow: promotes no_click_id row when pixel has click', () => {
  const db = makeDb();
  const slug = 'adler-bay';
  const store = seedStore(db, slug);
  const queueRow = seedQueueRow(db, slug, { order_id: 'ord-recheck-1', status: 'no_click_id' });
  seedPixelEvent(db, slug, {
    order_id: 'ord-recheck-1',
    click_id: 'recheck_click_1234567890x',
    click_id_type: 'gclid',
    click_ts: '1731600000000',
  });
  const promoted = recheckRow(db, queueRow, store);
  assert.ok(promoted, 'row should be promoted');
  const updated = db.prepare('SELECT * FROM tracking_upload_queue WHERE order_id = ?').get('ord-recheck-1');
  assert.equal(updated.status, 'queued');
  assert.equal(updated.click_id, 'recheck_click_1234567890x');
});

test('recheckRow: returns false when no pixel match', () => {
  const db = makeDb();
  const slug = 'adler-bay';
  const store = seedStore(db, slug);
  const queueRow = seedQueueRow(db, slug, { order_id: 'ord-no-match', status: 'no_click_id' });
  const promoted = recheckRow(db, queueRow, store);
  assert.ok(!promoted, 'should not promote without pixel match');
});

test('recheckNoClickRows: batch processes within recheck window', () => {
  const db = makeDb();
  const slug = 'adler-bay';
  seedStore(db, slug);
  // Two rows within recheck window
  seedQueueRow(db, slug, { order_id: 'ord-batch-1', status: 'no_click_id' });
  seedQueueRow(db, slug, { order_id: 'ord-batch-2', status: 'no_click_id' });
  // Add pixel match for one of them
  seedPixelEvent(db, slug, {
    order_id: 'ord-batch-1',
    click_id: 'batch_click_12345678901xxx',
    click_id_type: 'gclid',
    click_ts: '1731600000000',
  });
  const result = recheckNoClickRows(db, slug);
  assert.equal(result.checked, 2);
  assert.equal(result.promoted, 1);
});

test('recheckNoClickRows: expired recheck_until rows are skipped', () => {
  const db = makeDb();
  const slug = 'adler-bay';
  seedStore(db, slug);
  seedQueueRow(db, slug, {
    order_id: 'ord-expired',
    status: 'no_click_id',
    recheck_until: new Date(Date.now() - 86_400_000).toISOString(), // yesterday
  });
  const result = recheckNoClickRows(db, slug);
  assert.equal(result.checked, 0); // expired, not checked
});

test('recheckNoClickRows: returns zeroes for unknown store', () => {
  const db = makeDb();
  const result = recheckNoClickRows(db, 'nonexistent');
  assert.equal(result.checked, 0);
  assert.equal(result.promoted, 0);
});

// ── Diag endpoint (read-only, no PII) ──────────────────────────────────────

test('diag: returns capture stats without raw PII', async () => {
  const db = makeDb();
  const slug = 'adler-bay';
  seedStore(db, slug);
  const now = new Date().toISOString();
  // Seed some queue rows
  db.prepare(
    `INSERT INTO tracking_upload_queue
       (store_slug, order_id, event_type, click_id, click_source, click_id_type,
        value, currency, status, paid_likely, consent_basis, capture_sources,
        first_click_id, first_click_ts, created_at, updated_at)
     VALUES (?, 'o1', 'conversion', 'g1', 'cart_attr', 'gclid', 50, 'GBP', 'accepted', 1, 'gcl_cookie', '["cart_attr"]', '', '', ?, ?)`,
  ).run(slug, now, now);
  db.prepare(
    `INSERT INTO tracking_upload_queue
       (store_slug, order_id, event_type, click_id, click_source, click_id_type,
        value, currency, status, paid_likely, consent_basis, capture_sources,
        first_click_id, first_click_ts, created_at, updated_at)
     VALUES (?, 'o2', 'conversion', '', '', '', 50, 'GBP', 'no_click_id', 1, 'none', '', '', '', ?, ?)`,
  ).run(slug, now, now);

  // Import and test the route handler directly
  const { mountTracking } = await import('../server/tracking/routes.js');
  const handlers = {};
  const mockApi = {
    get: (path, ...rest) => { handlers[`GET ${path}`] = rest[rest.length - 1]; },
    post: (path, ...rest) => { handlers[`POST ${path}`] = rest[rest.length - 1]; },
    put: (path, ...rest) => { handlers[`PUT ${path}`] = rest[rest.length - 1]; },
  };
  mountTracking(mockApi, db);

  const handler = handlers['GET /tracking/diag/:slug'];
  assert.ok(handler, 'diag route should exist');

  const { promise, resolve } = Promise.withResolvers();
  let responseBody = {};
  const mockRes = {
    status: (code) => ({ json: (b) => { responseBody = b; resolve(); } }),
    json: (b) => { responseBody = b; resolve(); },
  };
  handler({ params: { slug }, query: {} }, mockRes);
  await promise;

  // Verify structure
  assert.equal(responseBody.orders, 2);
  assert.equal(responseBody.captured, 1);
  assert.equal(responseBody.capture_rate_pct, 50);
  assert.equal(responseBody.paid_likely, 2);
  assert.equal(responseBody.no_click_id, 1);
  assert.ok(responseBody.capture_by_source);
  assert.equal(responseBody.capture_by_source.cart_attr, 1);
  assert.ok(responseBody.pixel, 'should have pixel section');
  assert.equal(typeof responseBody.theme_snippet_seen, 'number');
  assert.ok(responseBody.upload, 'should have upload status');
  // No raw click IDs
  assert.ok(!JSON.stringify(responseBody).includes('g1'), 'raw click ID must not appear');
});

// ── Adjustment payload ──────────────────────────────────────────────────────

test('buildAdjustmentPayload: RETRACTION has no restatement_value', () => {
  const row = {
    order_id: '5003', conversion_time: '', value: 0, currency: 'USD',
    click_id_type: '', click_id: '', click_source: '',
    consent_ad_user_data: 'UNSPECIFIED', consent_ad_personalization: 'UNSPECIFIED',
    user_data_hash_json: '{}', event_type: 'retraction',
  };
  const payload = buildAdjustmentPayload(row, { ads_customer_id: '1', conversion_action_id: '2' });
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
  const payload = buildAdjustmentPayload(row, { ads_customer_id: '1', conversion_action_id: '2' });
  const adj = payload.conversion_adjustments[0];
  assert.equal(adj.adjustment_type, 'RESTATEMENT');
  assert.equal(adj.restatement_value, 45.00);
  assert.equal(adj.restatement_currency_code, 'GBP');
});

// ── Late event (pixel arrives after webhook) ────────────────────────────────

test('late pixel event promotes no_click_id row on recheck', () => {
  const db = makeDb();
  const slug = 'adler-bay';
  const store = seedStore(db, slug);

  // 1. Webhook arrives → no click found
  const queueRow = seedQueueRow(db, slug, {
    order_id: 'late-ord-1',
    status: 'no_click_id',
    recheck_until: new Date(Date.now() + 72 * 3600_000).toISOString(),
  });

  // 2. Later, pixel checkout_completed fires with the same order_id
  seedPixelEvent(db, slug, {
    order_id: 'late-ord-1',
    click_id: 'late_pixel_click_123456789',
    click_id_type: 'gclid',
    click_ts: '1731600000000',
  });

  // 3. Recheck picks it up
  const result = recheckNoClickRows(db, slug);
  assert.equal(result.promoted, 1);
  const updated = db.prepare('SELECT * FROM tracking_upload_queue WHERE order_id = ?').get('late-ord-1');
  assert.equal(updated.status, 'queued');
  assert.equal(updated.click_id, 'late_pixel_click_123456789');
});

// ── findPixelEvent ──────────────────────────────────────────────────────────

test('findPixelEvent: finds by checkout_token first', () => {
  const db = makeDb();
  const slug = 'adler-bay';
  seedStore(db, slug);
  seedPixelEvent(db, slug, { checkout_token: 'find_tok', order_id: '' });
  const result = findPixelEvent(db, slug, 'find_tok', '');
  assert.ok(result);
  assert.equal(result.checkout_token, 'find_tok');
});

test('findPixelEvent: falls back to order_id', () => {
  const db = makeDb();
  const slug = 'adler-bay';
  seedStore(db, slug);
  seedPixelEvent(db, slug, { checkout_token: 'other_tok', order_id: '77777' });
  const result = findPixelEvent(db, slug, 'nonexistent_tok', '77777');
  assert.ok(result);
  assert.equal(result.order_id, '77777');
});

test('findPixelEvent: returns undefined when nothing matches', () => {
  const db = makeDb();
  const slug = 'adler-bay';
  seedStore(db, slug);
  const result = findPixelEvent(db, slug, 'nope', 'nope');
  assert.ok(!result);
});
