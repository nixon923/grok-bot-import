// R84 — Server tracking → WeTracked / Triple Whale parity (Google purchases).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openDatabase } from '../server/db.js';
import { buildConversionPayload } from '../server/tracking/composio.js';
import { processQueueRow, runQueue, MAX_RETRIES } from '../server/tracking/queue.js';
import { ingestBackfillOrder, runRepairWithStore } from '../server/tracking/backfill.js';
import { hashEmail, onlineStoreSkipReason } from '../server/tracking/capture.js';
import { googleEvidence, findStoredGoogleClick } from '../server/tracking/googleEvidence.js';
import { handlePixelPost } from '../server/tracking/pixel.js';
import { recheckRow } from '../server/tracking/recheck.js';
import { runRecon, classifyReconOrder } from '../server/tracking/recon.js';

// REST transport with a fake key so executeTracking goes through the injected fetch.
process.env.COMPOSIO_TRANSPORT = 'rest';
process.env.COMPOSIO_API_KEY = 'ak_test_r84_fake';

const DAY = 86_400_000;
const GBRAID = '0AAAAAGbraidR84abcdefghijklmnopq12'; // 34 chars
const WBRAID = 'CjgKEAiWbraidR84xyz_0123456789-abcd';
const GCLID = 'CjwKCAiA_gclidR84_0123456789abcdefghij';
const OLD_GCLID = 'CjwKCAiA_oldGclidR84_0123456789abcdef';
const STORE = { slug: 'adler-house', market: 'US', shopify_domain: 'adler-house.myshopify.com', ads_time_zone: 'America/Vancouver' };

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r84-'));
  const db = openDatabase({ dataDir: dir });
  const now = new Date().toISOString();
  db.prepare(
    `UPDATE tracking_config SET ads_customer_id = '1234567890', conversion_action_id = '999', enabled = 1,
       live = 1, kill_switch = 0, hashed_only_fallback = 0, allow_google_referrer_evidence = 0, updated_at = ?
     WHERE store_slug = 'adler-house'`,
  ).run(now);
  return db;
}

function cfg(db) {
  return db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get('adler-house');
}

let orderSeq = 7000;
function makeOrder(overrides = {}) {
  orderSeq += 1;
  return {
    id: `gid://shopify/Order/${orderSeq}`,
    name: `#AH${orderSeq}`,
    processedAt: '2026-12-10T18:00:00Z',
    createdAt: '2026-12-10T18:00:00Z',
    test: false,
    cancelledAt: null,
    displayFinancialStatus: 'PAID',
    currencyCode: 'USD',
    taxesIncluded: false,
    sourceName: 'web',
    app: { name: 'Online Store' },
    currentSubtotalPriceSet: { shopMoney: { amount: '64.99', currencyCode: 'USD' } },
    currentTotalTaxSet: { shopMoney: { amount: '0' } },
    customAttributes: [],
    customerJourneySummary: null,
    customer: {
      id: 'gid://shopify/Customer/42',
      email: 'buyer@example.com',
      phone: '+1 604 555 0100',
      firstName: 'Ada',
      lastName: 'Lovelace',
      numberOfOrders: 1,
      defaultAddress: { country: 'United States', countryCodeV2: 'US', zip: '98101' },
    },
    ...overrides,
  };
}

function oid(order) { return String(order.id).replace(/\D/g, ''); }
function rowFor(db, order) {
  return db.prepare(`SELECT * FROM tracking_upload_queue WHERE store_slug = 'adler-house' AND order_id = ? AND event_type = 'conversion'`).get(oid(order));
}

function insertRow(db, overrides = {}) {
  const now = new Date().toISOString();
  const r = {
    order_id: String(++orderSeq), order_name: `#AH${orderSeq}`, click_id_type: 'gbraid', click_id: GBRAID,
    click_source: 'cart_attr', conversion_time: '2026-12-10 10:00:00-08:00', value: 64.99, currency: 'USD',
    consent_ad_user_data: 'UNSPECIFIED', consent_ad_personalization: 'UNSPECIFIED',
    user_data_hash_json: JSON.stringify({ email: hashEmail('buyer@example.com') }),
    status: 'queued', retries: 0, capture_sources: '["cart_attr"]', fallback_done: 0,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, order_id, order_name, event_type, click_id_type, click_id, click_source,
       conversion_time, value, currency, consent_ad_user_data, consent_ad_personalization, user_data_hash_json,
       status, retries, capture_sources, fallback_done, created_at, updated_at)
     VALUES ('adler-house', ?, ?, 'conversion', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.order_id, r.order_name, r.click_id_type, r.click_id, r.click_source, r.conversion_time, r.value, r.currency,
    r.consent_ad_user_data, r.consent_ad_personalization, r.user_data_hash_json, r.status, r.retries,
    r.capture_sources, r.fallback_done, now, now);
  return db.prepare('SELECT * FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ?').get('adler-house', r.order_id);
}

// Fake Composio REST: validate / live responses chosen per call.
// What Google really answers for an accepted live conversion: one filled result per row.
const GOOGLE_OK = { results: [{ conversion_action: 'customers/1234567890/conversionActions/999' }] };
function fakeComposio({ validate = {}, live = GOOGLE_OK } = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const isValidate = body.arguments?.validate_only === true;
    calls.push({ validate: isValidate, args: body.arguments });
    const data = isValidate ? (typeof validate === 'function' ? validate(body.arguments) : validate)
      : (typeof live === 'function' ? live(body.arguments) : live);
    return { ok: true, json: async () => ({ successful: true, data }) };
  };
  return { fetchImpl, calls };
}

// ── 1. gbraid / wbraid payload ───────────────────────────────────────────────

describe('gbraid-only orders', () => {
  it('payload has gbraid, no gclid, no user_identifiers', () => {
    const db = tempDb();
    const order = makeOrder({ customAttributes: [{ key: '_gbraid', value: GBRAID }] });
    assert.equal(ingestBackfillOrder(db, STORE, order, { now: Date.parse('2026-12-11T00:00:00Z') }), 'queued');
    const row = rowFor(db, order);
    assert.equal(row.click_id_type, 'gbraid');
    const conv = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2', merchant_id: '5', send_cart_data: 1 }, true).conversions[0];
    assert.equal(conv.gbraid, GBRAID);
    assert.equal(conv.gclid, undefined);
    assert.equal(conv.wbraid, undefined);
    assert.equal(conv.user_identifiers, undefined);
    assert.equal(conv.cart_data, undefined);
  });

  it('a malformed (short) braid is never queued as a click', () => {
    const db = tempDb();
    const order = makeOrder({ customAttributes: [{ key: '_gbraid', value: 'short' }] });
    ingestBackfillOrder(db, STORE, order, { now: Date.parse('2026-12-11T00:00:00Z') });
    const row = rowFor(db, order);
    assert.equal(row.click_id, '');
    assert.ok(row.capture_sources.includes('invalid_click_id'));
  });
});

// ── 2. Partial-failure retry cap + real error + hashed-only fallback ────────

describe('partial-failure retrying is capped', () => {
  const transient = { partial_failure_error: { message: 'The click was not found. CLICK_NOT_FOUND gbraid', code: 3 } };

  it('validate: stores Google\'s real message while retrying', async () => {
    const db = tempDb();
    const row = insertRow(db);
    const { fetchImpl } = fakeComposio({ validate: transient });
    assert.equal(await processQueueRow(db, row, cfg(db), fetchImpl), 'retrying');
    const after = db.prepare('SELECT * FROM tracking_upload_queue WHERE id = ?').get(row.id);
    assert.equal(after.status, 'retrying');
    assert.equal(after.retries, 1);
    assert.match(after.error, /CLICK_NOT_FOUND/);
    assert.doesNotMatch(after.error, /^partial_failure transient/);
  });

  it('validate: after MAX_RETRIES falls back once to hashed-only', async () => {
    const db = tempDb();
    const row = insertRow(db, { retries: MAX_RETRIES, status: 'retrying' });
    const { fetchImpl } = fakeComposio({ validate: transient });
    assert.equal(await processQueueRow(db, row, cfg(db), fetchImpl), 'fallback');
    const after = db.prepare('SELECT * FROM tracking_upload_queue WHERE id = ?').get(row.id);
    assert.equal(after.status, 'queued');
    assert.equal(after.click_id, '');
    assert.equal(after.click_id_type, '');
    assert.equal(after.fallback_done, 1);
    assert.equal(after.retries, 0);
    assert.equal(after.order_id, row.order_id);
    assert.match(after.error, /CLICK_NOT_FOUND/);
    // Next run uploads identifiers only (no click field).
    const conv = buildConversionPayload(after, { ads_customer_id: '1', conversion_action_id: '2' }, true).conversions[0];
    assert.equal(conv.gbraid, undefined);
    assert.ok(conv.user_identifiers?.some((u) => u.hashed_email));
  });

  it('live: after MAX_RETRIES with no identifiers → rejected with the real Google error', async () => {
    const db = tempDb();
    const row = insertRow(db, { retries: MAX_RETRIES, status: 'retrying', user_data_hash_json: '{}' });
    const { fetchImpl, calls } = fakeComposio({ validate: {}, live: transient });
    const logs = [];
    const orig = console.warn;
    console.warn = (...a) => logs.push(a.join(' '));
    let outcome;
    try { outcome = await processQueueRow(db, row, cfg(db), fetchImpl); } finally { console.warn = orig; }
    assert.equal(outcome, 'rejected');
    assert.equal(calls.length, 2);
    const after = db.prepare('SELECT * FROM tracking_upload_queue WHERE id = ?').get(row.id);
    assert.equal(after.status, 'rejected');
    assert.match(after.error, /CLICK_NOT_FOUND/);
    assert.ok(logs.some((l) => l.includes(`[tracking] failed adler-house/${row.order_id}:`)));
  });

  it('permanent braid rejection falls back once, never loops', async () => {
    const db = tempDb();
    const row = insertRow(db, { click_id_type: 'wbraid', click_id: WBRAID });
    const perm = { partial_failure_error: 'INVALID_ARGUMENT: The wbraid is invalid or expired.' };
    const { fetchImpl } = fakeComposio({ validate: perm });
    assert.equal(await processQueueRow(db, row, cfg(db), fetchImpl), 'fallback');
    const converted = db.prepare('SELECT * FROM tracking_upload_queue WHERE id = ?').get(row.id);
    assert.equal(converted.fallback_done, 1);
    // Hashed-only upload rejected too → rejected (no second fallback).
    assert.equal(await processQueueRow(db, converted, cfg(db), fetchImpl), 'rejected');
    const final = db.prepare('SELECT * FROM tracking_upload_queue WHERE id = ?').get(row.id);
    assert.equal(final.status, 'rejected');
    assert.match(final.error, /wbraid is invalid/);
  });

  it('config errors never trigger the fallback', async () => {
    const db = tempDb();
    const row = insertRow(db);
    const { fetchImpl } = fakeComposio({ validate: { partial_failure_error: 'PERMISSION_DENIED: conversion_action not found' } });
    assert.equal(await processQueueRow(db, row, cfg(db), fetchImpl), 'rejected');
    assert.equal(db.prepare('SELECT click_id FROM tracking_upload_queue WHERE id = ?').get(row.id).click_id, GBRAID);
  });
});

// ── 3. Shop-app orders ───────────────────────────────────────────────────────

describe('Shop-app orders', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  it('Shop-app order with a gclid is queued', () => {
    const db = tempDb();
    const order = makeOrder({ app: { name: 'Shop' }, sourceName: 'shop', customAttributes: [{ key: '_gclid', value: GCLID }] });
    assert.equal(onlineStoreSkipReason(order), 'excluded_app:shop'); // Meta / attribution unchanged
    assert.equal(ingestBackfillOrder(db, STORE, order, { now }), 'queued');
    assert.equal(rowFor(db, order).click_id, GCLID);
  });
  it('R103: Shop-app order without Google evidence but with an email is sent hashed-only', () => {
    const db = tempDb();
    const order = makeOrder({ app: { name: 'Shop' }, sourceName: 'shop' });
    assert.equal(ingestBackfillOrder(db, STORE, order, { now }), 'queued');
    const row = rowFor(db, order);
    assert.equal(row.click_id, '');
    assert.equal(row.consent_ad_user_data, 'GRANTED');
    assert.ok(row.capture_sources.includes('shop_app'));
    const conv = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, true).conversions[0];
    assert.ok(conv.user_identifiers.some((u) => u.hashed_email === hashEmail('buyer@example.com')));
    // Attribution unchanged: a Shop-app order is still not attributed here.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_order_attribution WHERE order_id = ?').get(oid(order)).n, 0);
  });
  it('Shop-app order with no click and no email or phone is skipped', () => {
    const db = tempDb();
    const order = makeOrder({ app: { name: 'Shop' }, sourceName: 'shop', customer: { id: 'gid://shopify/Customer/43', email: '', phone: '', firstName: 'Ada', lastName: 'Lovelace', numberOfOrders: 1 } });
    assert.equal(ingestBackfillOrder(db, STORE, order, { now }), 'skipped');
    assert.equal(rowFor(db, order), undefined);
  });
  it('Shop-app order with zero value is skipped', () => {
    const db = tempDb();
    const order = makeOrder({ app: { name: 'Shop' }, sourceName: 'shop', currentSubtotalPriceSet: { shopMoney: { amount: '0', currencyCode: 'USD' } } });
    assert.equal(ingestBackfillOrder(db, STORE, order, { now }), 'skipped');
  });
  it('POS order with a gclid stays excluded', () => {
    const db = tempDb();
    const order = makeOrder({ app: { name: 'Point of Sale' }, sourceName: 'pos', customAttributes: [{ key: '_gclid', value: GCLID }] });
    assert.equal(ingestBackfillOrder(db, STORE, order, { now }), 'skipped');
  });
  it('draft order with a gclid stays excluded', () => {
    const db = tempDb();
    const order = makeOrder({ app: { name: 'Draft Orders' }, sourceName: 'shopify_draft_order', customAttributes: [{ key: '_gclid', value: GCLID }] });
    assert.equal(ingestBackfillOrder(db, STORE, order, { now }), 'skipped');
  });
});

// ── 4. Enhanced conversions on gclid uploads ────────────────────────────────

describe('enhanced conversions', () => {
  it('gclid upload includes hashed email + phone, never address_info (R88)', () => {
    const db = tempDb();
    const order = makeOrder({ customAttributes: [{ key: '_gclid', value: GCLID }] });
    ingestBackfillOrder(db, STORE, order, { now: Date.parse('2026-12-11T00:00:00Z') });
    const row = rowFor(db, order);
    const conv = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, true).conversions[0];
    assert.equal(conv.gclid, GCLID);
    assert.ok(conv.user_identifiers.some((u) => u.hashed_email === hashEmail('buyer@example.com')));
    assert.ok(conv.user_identifiers.some((u) => u.hashed_phone_number));
    assert.ok(!conv.user_identifiers.some((u) => u.address_info), 'R88: address_info is never sent');
    // Address hashes are still stored.
    const stored = JSON.parse(row.user_data_hash_json);
    assert.match(stored.firstName, /^[0-9a-f]{64}$/);
  });

  it('address_info is never sent, so validate passes first time (R88)', async () => {
    const db = tempDb();
    const hashes = { email: 'e'.repeat(64), phone: 'p'.repeat(64), firstName: 'f'.repeat(64), lastName: 'l'.repeat(64), countryCode: 'US', postalCode: '98101' };
    const row = insertRow(db, { click_id_type: 'gclid', click_id: GCLID, user_data_hash_json: JSON.stringify(hashes) });
    const validate = (args) => (args.conversions[0].user_identifiers.some((u) => u.address_info)
      ? { partial_failure_error: 'INVALID_ARGUMENT: user_identifiers[2].address_info is not supported' } : {});
    const { fetchImpl, calls } = fakeComposio({ validate });
    assert.equal(await processQueueRow(db, row, cfg(db), fetchImpl), 'accepted');
    const liveCall = calls.find((c) => !c.validate);
    assert.ok(liveCall.args.conversions[0].user_identifiers.some((u) => u.hashed_email));
    assert.ok(!liveCall.args.conversions[0].user_identifiers.some((u) => u.address_info));
  });
});

// ── 5/6. 90-day stored click + evidence gating ──────────────────────────────

describe('click recovery and Google evidence', () => {
  const orderTs = Date.parse('2026-12-10T18:00:00Z');
  const now = Date.parse('2026-12-11T00:00:00Z');

  function seedEmailClick(db, daysBefore) {
    const ts = orderTs - daysBefore * DAY;
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, checkout_token, click_ids_json, hashed_email, hashed_phone,
         received_at, click_id_type, click_id, click_ts)
       VALUES ('adler-house', '', ?, '{}', ?, '', ?, 'gclid', ?, ?)`,
    ).run(`page_viewed:old-${daysBefore}`, hashEmail('buyer@example.com'), new Date(ts).toISOString(), OLD_GCLID, String(ts));
  }

  it('earlier Google click by the same email within 90 days → uploaded with that click', () => {
    const db = tempDb();
    seedEmailClick(db, 89);
    const order = makeOrder();
    assert.equal(ingestBackfillOrder(db, STORE, order, { now }), 'queued');
    const row = rowFor(db, order);
    assert.equal(row.click_id, OLD_GCLID);
    assert.equal(row.click_source, 'stored_click');
    assert.ok(row.capture_sources.includes('evidence:stored_click'));
  });

  it('91 days → the old click is not used; R103: sent hashed-only by email', () => {
    const db = tempDb();
    seedEmailClick(db, 91);
    const order = makeOrder();
    assert.equal(ingestBackfillOrder(db, STORE, order, { now }), 'queued');
    assert.equal(rowFor(db, order).click_id, '');
  });

  it('R103: direct / organic with no Google click → sent hashed-only (no click id)', () => {
    const db = tempDb();
    const organic = makeOrder({ customerJourneySummary: { lastVisit: { landingPage: 'https://adlerhouse.com/?srsltid=abc', referrerUrl: '', occurredAt: '2026-12-10T17:00:00Z', utmParameters: {} } } });
    assert.equal(ingestBackfillOrder(db, STORE, organic, { now }), 'queued');
    const row = rowFor(db, organic);
    assert.equal(row.click_id, '');
    assert.equal(row.consent_basis, 'all_orders');
    assert.ok(row.capture_sources.includes('hashed_only'));
    assert.ok(!row.capture_sources.includes('evidence:'), 'no Google evidence is invented');
    const conv = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, true).conversions[0];
    assert.equal(conv.gclid, undefined);
    assert.equal(conv.gbraid, undefined);
    assert.ok(conv.user_identifiers.length >= 2);
  });

  it('direct / organic with no click and no email or phone → stays no_click_id; recheck does not promote', () => {
    const db = tempDb();
    const organic = makeOrder({ customer: { id: 'gid://shopify/Customer/43', email: '', phone: '', firstName: 'Ada', lastName: 'Lovelace', numberOfOrders: 1 }, customerJourneySummary: { lastVisit: { landingPage: 'https://adlerhouse.com/?srsltid=abc', referrerUrl: '', occurredAt: '2026-12-10T17:00:00Z', utmParameters: {} } } });
    assert.equal(ingestBackfillOrder(db, STORE, organic, { now }), 'no_click_id');
    const row = rowFor(db, organic);
    assert.equal(row.user_data_hash_json.includes('"email"'), false);
    assert.equal(recheckRow(db, row, { ...STORE }), false);
    assert.equal(rowFor(db, organic).status, 'no_click_id');
  });

  it('utm_source=google + cpc with no click ID → hashed-only upload', () => {
    const db = tempDb();
    const order = makeOrder({ customerJourneySummary: { lastVisit: { landingPage: '/', occurredAt: '2026-12-10T17:00:00Z', utmParameters: { source: 'google', medium: 'cpc' } } } });
    assert.equal(ingestBackfillOrder(db, STORE, order, { now }), 'queued');
    const row = rowFor(db, order);
    assert.equal(row.click_id, '');
    assert.ok(row.capture_sources.includes('evidence:utm_google_paid'));
    const conv = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, true).conversions[0];
    assert.ok(conv.user_identifiers.length >= 2);
  });

  it('bare google.com referrer is weak: counts only when allowed per store', () => {
    const db = tempDb();
    const journey = { lastVisit: { landingPage: '/', referrerUrl: 'https://www.google.com/', occurredAt: '2026-12-10T17:00:00Z', utmParameters: {} } };
    const o1 = makeOrder({ customerJourneySummary: journey });
    // R103: sent hashed-only anyway; the weak referrer is just not recorded as evidence.
    assert.equal(ingestBackfillOrder(db, STORE, o1, { now }), 'queued');
    assert.ok(!rowFor(db, o1).capture_sources.includes('evidence:google_referrer'));
    db.prepare(`UPDATE tracking_config SET allow_google_referrer_evidence = 1 WHERE store_slug = 'adler-house'`).run();
    const o2 = makeOrder({ customerJourneySummary: journey });
    assert.equal(ingestBackfillOrder(db, STORE, o2, { now }), 'queued');
    assert.ok(rowFor(db, o2).capture_sources.includes('evidence:google_referrer'));
    assert.equal(googleEvidence(db, STORE, makeOrder(), null), null);
  });

  it('R103: UK store, no consent evidence, no click → sent hashed-only with consent GRANTED', () => {
    const db = tempDb();
    const uk = { ...STORE, slug: 'adler-bay', market: 'UK' };
    const order = makeOrder({ customerJourneySummary: { lastVisit: { landingPage: '/', occurredAt: '2026-12-10T17:00:00Z', utmParameters: { source: 'google', medium: 'cpc' } } } });
    assert.equal(ingestBackfillOrder(db, uk, order, { now }), 'queued');
    const row = db.prepare(`SELECT * FROM tracking_upload_queue WHERE store_slug = 'adler-bay' AND order_id = ?`).get(oid(order));
    assert.equal(row.consent_ad_user_data, 'GRANTED');
    assert.equal(JSON.parse(row.user_data_hash_json).email, hashEmail('buyer@example.com'));
  });
});

// ── 7. Returning visitor (moar_vid) ──────────────────────────────────────────

describe('returning visitor', () => {
  it('pixel stores the click by visitor id; a later order without click is recovered', () => {
    const db = tempDb();
    const clickTs = Date.parse('2026-12-01T12:00:00Z');
    const res = { headers: {}, code: 200, body: null, set(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
    handlePixelPost(db, {
      body: {
        shop: 'adler-house.myshopify.com', event: 'page_viewed', client_id: 'client-old', visitor_id: 'vid-r84-1',
        click_id_type: 'gbraid', click_id: GBRAID, click_ts: String(clickTs), utm_json: '{}',
      },
      headers: {}, ip: '203.0.113.9',
    }, res, { pixelRateLimit: () => true, getStoreByDomain: () => ({ ...STORE }) });
    assert.equal(res.code, 200);
    const tp = db.prepare(`SELECT * FROM tracking_touchpoints WHERE store_slug = 'adler-house' AND visitor_id = 'vid-r84-1'`).get();
    assert.equal(tp.click_id, GBRAID);

    // New session / new Shopify client id; the cart attribute carries moar_vid.
    const order = makeOrder({ customer: null, customAttributes: [{ key: '_moar_vid', value: 'vid-r84-1' }] });
    const stored = findStoredGoogleClick(db, 'adler-house', { visitorIds: ['vid-r84-1'], orderTs: Date.parse(order.processedAt) });
    assert.equal(stored.id, GBRAID);
    assert.equal(ingestBackfillOrder(db, STORE, order, { now: Date.parse('2026-12-11T00:00:00Z') }), 'queued');
    const row = rowFor(db, order);
    assert.equal(row.click_id_type, 'gbraid');
    assert.equal(row.click_id, GBRAID);
    assert.equal(row.click_source, 'stored_click');
  });
});

// ── 8. Repair ────────────────────────────────────────────────────────────────

describe('repair', () => {
  function graphqlOf(orders) {
    return async () => ({ orders: { nodes: orders, pageInfo: { hasNextPage: false, endCursor: null } } });
  }

  it('re-queues stuck rows, never touches accepted ones, and is idempotent', async () => {
    const db = tempDb();
    const now = Date.parse('2026-12-14T00:00:00Z');
    const stuck = makeOrder({ customAttributes: [{ key: '_gbraid', value: GBRAID }] });
    const accepted = makeOrder({ customAttributes: [{ key: '_gclid', value: GCLID }] });
    const shopApp = makeOrder({ app: { name: 'Shop' }, sourceName: 'shop', customAttributes: [{ key: '_gclid', value: GCLID }] });
    insertRow(db, { order_id: oid(stuck), status: 'retrying', retries: 12, error: 'partial_failure transient in validate' });
    insertRow(db, { order_id: oid(accepted), status: 'accepted', click_id_type: 'gclid', click_id: GCLID });
    const graphql = graphqlOf([stuck, accepted, shopApp]);

    const dry = await runRepairWithStore(db, STORE, { days: 90, dryRun: true, graphql, now });
    assert.equal(dry.dry_run, true);
    const byName = Object.fromEntries(dry.orders.map((o) => [o.order_name, o]));
    assert.equal(byName[stuck.name].action, 'requeue');
    assert.equal(byName[accepted.name].action, 'untouched');
    assert.equal(byName[shopApp.name].action, 'queue');
    assert.equal(rowFor(db, stuck).status, 'retrying', 'dry run writes nothing');
    assert.equal(rowFor(db, shopApp), undefined);

    await runRepairWithStore(db, STORE, { days: 90, dryRun: false, graphql, now });
    const fixed = rowFor(db, stuck);
    assert.equal(fixed.status, 'queued');
    assert.equal(fixed.retries, 0);
    assert.equal(fixed.click_id, GBRAID);
    const acc = rowFor(db, accepted);
    assert.equal(acc.status, 'accepted');
    assert.equal(rowFor(db, shopApp).status, 'queued');

    const count = () => db.prepare(`SELECT COUNT(*) AS n FROM tracking_upload_queue WHERE store_slug = 'adler-house' AND event_type = 'conversion'`).get().n;
    const before = count();
    const second = await runRepairWithStore(db, STORE, { days: 90, dryRun: false, graphql, now });
    assert.equal(count(), before, 'second run adds no rows');
    assert.ok(second.orders.every((o) => o.action === 'untouched'));
  });
});

// ── 9. live / kill switch ────────────────────────────────────────────────────

describe('live and kill switch', () => {
  it('live=0 → validate only', async () => {
    const db = tempDb();
    db.prepare(`UPDATE tracking_config SET live = 0 WHERE store_slug = 'adler-house'`).run();
    const row = insertRow(db, { click_id_type: 'gclid', click_id: GCLID });
    const { fetchImpl, calls } = fakeComposio({ validate: {} });
    assert.equal(await processQueueRow(db, row, cfg(db), fetchImpl), 'validated');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].validate, true);
  });

  it('live=0 → a fallback row is only validated, never uploaded', async () => {
    const db = tempDb();
    db.prepare(`UPDATE tracking_config SET live = 0 WHERE store_slug = 'adler-house'`).run();
    insertRow(db, { retries: MAX_RETRIES, status: 'retrying' });
    const { fetchImpl, calls } = fakeComposio({ validate: (args) => (args.conversions[0].gbraid ? { partial_failure_error: 'CLICK_NOT_FOUND' } : {}) });
    await runQueue(db, 'adler-house', { fetchImpl });
    await runQueue(db, 'adler-house', { fetchImpl });
    assert.ok(calls.every((c) => c.validate));
  });

  it('kill_switch=1 → nothing processed', async () => {
    const db = tempDb();
    db.prepare(`UPDATE tracking_config SET kill_switch = 1 WHERE store_slug = 'adler-house'`).run();
    insertRow(db);
    const { fetchImpl, calls } = fakeComposio();
    const result = await runQueue(db, 'adler-house', { fetchImpl });
    assert.equal(result.processed, 0);
    assert.equal(calls.length, 0);
  });
});

// ── 10. Recon ────────────────────────────────────────────────────────────────

describe('recon', () => {
  it('returns per-day counts and miss reasons', async () => {
    const db = tempDb();
    const at = '2026-12-10T20:00:00Z'; // Dec 10 in America/Vancouver
    const ok = makeOrder({ processedAt: at, customAttributes: [{ key: '_gclid', value: GCLID }] });
    const braid = makeOrder({ processedAt: at, customAttributes: [{ key: '_gbraid', value: GBRAID }] });
    const shopApp = makeOrder({ processedAt: at, app: { name: 'Shop' }, sourceName: 'shop', customAttributes: [{ key: '_gclid', value: GCLID }] });
    const organic = makeOrder({ processedAt: at });
    const rejected = makeOrder({ processedAt: at, customAttributes: [{ key: '_gclid', value: GCLID }] });
    insertRow(db, { order_id: oid(ok), status: 'accepted', click_id_type: 'gclid', click_id: GCLID });
    insertRow(db, { order_id: oid(braid), status: 'retrying', retries: 3 });
    insertRow(db, { order_id: oid(organic), status: 'no_click_id', click_id_type: '', click_id: '', capture_sources: '[]' });
    const rej = insertRow(db, { order_id: oid(rejected), status: 'rejected', click_id_type: 'gclid', click_id: GCLID });
    db.prepare(`UPDATE tracking_upload_queue SET error = 'INVALID_ARGUMENT: EXPIRED_EVENT' WHERE id = ?`).run(rej.id);

    const graphql = async () => ({ orders: { nodes: [ok, braid, shopApp, organic, rejected], pageInfo: { hasNextPage: false } } });
    const r = await runRecon(db, 'adler-house', '2026-12-10', { graphql, skipRefundSweep: true });
    assert.equal(r.shopify_orders, 5);
    assert.equal(r.with_evidence, 4);
    assert.equal(r.accepted, 1);
    assert.equal(r.uploaded, 2); // accepted + retrying
    assert.equal(r.missed, 3);
    const missed = JSON.parse(r.missed_json);
    const reasons = Object.fromEntries(missed.map((m) => [m.name, m.reason]));
    assert.equal(reasons[braid.name], 'gbraid_retrying');
    assert.equal(reasons[shopApp.name], 'shop_app_skipped');
    assert.equal(reasons[rejected.name], 'rejected: INVALID_ARGUMENT: EXPIRED_EVENT');
    assert.equal(reasons[organic.name], undefined);
  });

  it('classifyReconOrder: not_live / no_evidence', () => {
    const order = makeOrder({ customAttributes: [{ key: '_gclid', value: GCLID }] });
    assert.equal(classifyReconOrder(order, { status: 'validated', click_id: GCLID, click_id_type: 'gclid' }, { live: false }).reason, 'not_live');
    const ref = makeOrder({ customerJourneySummary: { lastVisit: { landingPage: '/', referrerUrl: 'https://www.google.com/', utmParameters: {} } } });
    const c = classifyReconOrder(ref, { status: 'no_click_id', click_id: '', capture_sources: '[]' }, { live: true });
    assert.equal(c.reason, 'no_evidence');
    assert.equal(c.evidence, false);
  });
});
