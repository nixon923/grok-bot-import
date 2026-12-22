// R100 → R102: Adler Bay (UK) Purchase (Server). R102: every order with a Google click is sent
// with full data whatever the cookie choice (the choice is still recorded), held-order repair
// with identifier recovery, the once-per-store boot task, health + 48h alert.
// Mocks only: no Google, Shopify or Meta calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/app.js';
import { buildConversionPayload } from '../server/tracking/composio.js';
import { ingestBackfillOrder } from '../server/tracking/backfill.js';
import { evaluateOrder, unansweredConsentMode, storeUnansweredMode } from '../server/tracking/ingest.js';
import { handlePixelPost, mergeConsentDecision, PIXEL_TEMPLATE_TEXT } from '../server/tracking/pixel.js';
import { recheckNoClickRows, recheckRow } from '../server/tracking/recheck.js';
import { runConsentRepair, runConsentRepairFull, runGoogleFullSendBoot } from '../server/tracking/consentRepair.js';
import { buildUploadHealth, buildHealth, silentStoreCheck, classifyMissReason } from '../server/tracking/health.js';
import {
  hashEmail, hashPhone, resolveConsent, orderConsentChoice, parseConsentAttr, buildUserDataHashes,
} from '../server/tracking/capture.js';

const ADMIN = 'r100-admin-pass';
process.env.APP_SECRET = process.env.APP_SECRET || 'r100-test-app-secret-0123456789abcdef';
const GCLID = 'CjwKCAiA_gclidR100_0123456789abcdefghij';
const UK = { slug: 'adler-bay', market: 'UK', shopify_domain: 'adler-bay.myshopify.com', ads_time_zone: 'Europe/London' };
const US = { slug: 'adler-house', market: 'US', shopify_domain: 'adler-house.myshopify.com', ads_time_zone: 'America/Vancouver' };
const CFG = { ads_customer_id: '1234567890', conversion_action_id: '7924482888' };

function tempDb() {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r100-')) });
  db.prepare(
    `UPDATE tracking_config SET ads_customer_id = '1234567890', conversion_action_id = '7924482888',
       enabled = 1, live = 1, kill_switch = 0 WHERE store_slug IN ('adler-bay', 'adler-house')`,
  ).run();
  return db;
}
function setMode(db, slug, mode) {
  db.prepare('UPDATE tracking_config SET unanswered_consent_mode = ? WHERE store_slug = ?').run(mode, slug);
}

let seq = 25800;
function makeOrder(store, o = {}) {
  seq += 1;
  const uk = store.market === 'UK';
  return {
    id: `gid://shopify/Order/${seq}`, name: `#${uk ? 'ABAY' : 'AH'}${seq}`,
    processedAt: '2026-12-18T10:00:00Z', createdAt: '2026-12-18T10:00:00Z',
    test: false, cancelledAt: null, displayFinancialStatus: 'PAID', currencyCode: uk ? 'GBP' : 'USD',
    taxesIncluded: false, sourceName: 'web', app: { name: 'Online Store' },
    currentSubtotalPriceSet: { shopMoney: { amount: '89.99', currencyCode: uk ? 'GBP' : 'USD' } },
    currentTotalTaxSet: { shopMoney: { amount: '0' } },
    customAttributes: [],
    customerJourneySummary: {
      lastVisit: { landingPage: `/?gclid=${GCLID}`, occurredAt: '2026-12-18T09:40:00Z', utmParameters: { source: 'google', medium: 'cpc' } },
    },
    lineItems: { nodes: [{ quantity: 1, sku: 'S1', discountedTotalSet: { shopMoney: { amount: '89.99' } }, taxLines: [], product: { legacyResourceId: '11' }, variant: { legacyResourceId: '22' } }] },
    customer: {
      id: 'gid://shopify/Customer/7', email: 'Shopper.Name+ads@gmail.com', phone: '07911 123456',
      firstName: 'Ada', lastName: 'Lovelace', numberOfOrders: 1,
      defaultAddress: { country: uk ? 'United Kingdom' : 'United States', countryCodeV2: uk ? 'GB' : 'US', zip: 'SW1A 1AA' },
    },
    ...o,
  };
}
const oid = (order) => String(order.id).replace(/\D/g, '');
const rowOf = (db, store, order) => db.prepare(
  `SELECT * FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
).get(store.slug, oid(order));

function fakeRes() {
  return { statusCode: 200, body: null, set() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
}
function pixelPost(db, store, body) {
  const res = fakeRes();
  handlePixelPost(db, { body: { shop: store.shopify_domain, utm_json: '{}', ...body }, headers: {}, ip: '203.0.113.9' }, res,
    { pixelRateLimit: () => true, getStoreByDomain: () => ({ ...store }) });
  return res;
}
const pixelRowOf = (db, store, orderId) => db.prepare('SELECT * FROM tracking_pixel_events WHERE store_slug = ? AND order_id = ?').get(store.slug, orderId);

// ── 1. UK, click id, banner unanswered ───────────────────────────────────────
// R102: every Google-click order is sent with full data, whatever the cookie choice.
function assertFullData(row, order, { store = UK } = {}) {
  assert.equal(row.status, 'queued');
  assert.equal(row.click_id, GCLID);
  assert.equal(row.consent_ad_user_data, 'GRANTED');
  assert.equal(row.consent_ad_personalization, 'GRANTED');
  assert.equal(row.consent_basis, 'google_click');
  const hashes = JSON.parse(row.user_data_hash_json);
  assert.equal(hashes.email, hashEmail('shopperName@gmail.com'));
  assert.equal(hashes.phone, hashPhone(store.market === 'UK' ? '+447911123456' : '07911 123456', store.market === 'UK' ? 'GB' : 'US'));
  assert.notEqual(row.cart_json, '');
  assert.equal(row.new_customer, 1);
  const conv = buildConversionPayload(row, CFG, true).conversions[0];
  assert.equal(conv.gclid, GCLID);
  assert.equal(conv.order_id, oid(order));
  assert.equal(conv.conversion_value, 89.99);
  assert.deepEqual(conv.consent, { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED' });
  assert.deepEqual(conv.user_identifiers, [{ hashed_email: hashes.email }, { hashed_phone_number: hashes.phone }]);
  return conv;
}

describe('UK click with no cookie answer', () => {
  it('is queued with full data: GRANTED, hashed email / phone, cart, new customer', () => {
    const db = tempDb();
    const order = makeOrder(UK);
    assert.equal(ingestBackfillOrder(db, UK, order), 'queued');
    const row = rowOf(db, UK, order);
    assert.equal(row.consent_decision, 'unanswered');
    const conv = assertFullData(row, order);
    assert.equal(conv.currency_code, 'GBP');
  });

  it('the old "hold" setting no longer holds a Google click', () => {
    const db = tempDb();
    setMode(db, 'adler-bay', 'hold');
    const order = makeOrder(UK);
    assert.equal(ingestBackfillOrder(db, UK, order), 'queued');
    assertFullData(rowOf(db, UK, order), order);
  });

  it('old pixel (DENIED, no choice recorded): sent with full data, choice kept', () => {
    const db = tempDb();
    const order = makeOrder(UK);
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-old', order_id: oid(order), consent_ad_user_data: 'DENIED', consent_marketing: '0', consent_analytics: '0' });
    assert.equal(ingestBackfillOrder(db, UK, order), 'queued');
    const row = rowOf(db, UK, order);
    assert.equal(row.consent_source, 'legacy_pixel');
    assertFullData(row, order);
  });

  it('new pixel "unanswered": pixel hashes fill gaps', () => {
    const db = tempDb();
    const order = makeOrder(UK, { customer: null, email: '', phone: '' });
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-un', order_id: oid(order), consent_decision: 'unanswered', consent_source: 'consent_cookie', consent_ad_user_data: 'DENIED', hashed_email: hashEmail('x@example.com') });
    assert.equal(pixelRowOf(db, UK, oid(order)).consent_decision, 'unanswered');
    ingestBackfillOrder(db, UK, order);
    const row = rowOf(db, UK, order);
    assert.equal(row.status, 'queued');
    assert.equal(JSON.parse(row.user_data_hash_json).email, hashEmail('x@example.com'));
    assert.equal(row.consent_source, 'consent_cookie');
  });

  it('braid-only click: queued, but no identifiers are sent', () => {
    const db = tempDb();
    const GBRAID = '0AAAAA_gbraidR102_0123456789abcdefghijklmn';
    const order = makeOrder(UK, { customerJourneySummary: { lastVisit: { landingPage: `/?gbraid=${GBRAID}`, occurredAt: '2026-12-18T09:40:00Z' } } });
    assert.equal(ingestBackfillOrder(db, UK, order), 'queued');
    const row = rowOf(db, UK, order);
    assert.equal(row.click_id_type, 'gbraid');
    const conv = buildConversionPayload(row, CFG, true).conversions[0];
    assert.equal(conv.gbraid, GBRAID);
    assert.equal(conv.gclid, undefined);
    assert.equal(conv.user_identifiers, undefined);
    assert.equal(conv.order_id, oid(order));
    assert.equal(conv.conversion_value, 89.99);
  });
});

// ── 2. Explicit decline ──────────────────────────────────────────────────────
describe('UK explicit decline', () => {
  for (const mode of ['click_only', 'hold']) {
    it(`a Google click is still sent with full data (${mode} setting), decline recorded`, () => {
      const db = tempDb();
      setMode(db, 'adler-bay', mode);
      const order = makeOrder(UK);
      pixelPost(db, UK, { event: 'checkout_completed', checkout_token: `tok-d-${mode}`, order_id: oid(order), consent_decision: 'declined', consent_source: 'consent_event', consent_ad_user_data: 'DENIED', consent_marketing: '0' });
      assert.equal(ingestBackfillOrder(db, UK, order), 'queued');
      const row = rowOf(db, UK, order);
      assert.equal(row.consent_decision, 'declined');
      assertFullData(row, order);
    });
  }

  it('cart attribute (m=no) is recorded as a decline; the click is still sent', () => {
    const db = tempDb();
    const order = makeOrder(UK, { customAttributes: [{ key: '_moar_consent', value: 'm=no,a=no,p=,s=' }] });
    assert.equal(ingestBackfillOrder(db, UK, order), 'queued');
    assert.equal(rowOf(db, UK, order).consent_source, 'cart_attr');
    assert.equal(rowOf(db, UK, order).consent_decision, 'declined');
    assert.deepEqual(parseConsentAttr('m=,a=,p=,s='), { decision: 'unanswered', sale: '' });
    assert.deepEqual(parseConsentAttr('m=yes,a=no,p=,s='), { decision: 'granted', sale: '' });
  });

  it('R103: no Google click, declined, with an email: sent hashed-only (choice recorded)', () => {
    const db = tempDb();
    const order = makeOrder(UK, { customerJourneySummary: null, customer: { ...makeOrder(UK).customer, email: 'nobody-r102@example.com', phone: '' } });
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-d-none', order_id: oid(order), consent_decision: 'declined', consent_ad_user_data: 'DENIED' });
    assert.equal(ingestBackfillOrder(db, UK, order), 'queued');
    const row = rowOf(db, UK, order);
    assert.equal(row.click_id, '');
    assert.equal(row.consent_ad_user_data, 'GRANTED');
    assert.equal(row.consent_basis, 'all_orders');
    assert.equal(row.consent_decision, 'declined');
    const conv = buildConversionPayload(row, CFG, true).conversions[0];
    assert.deepEqual(conv.user_identifiers, [{ hashed_email: hashEmail('nobody-r102@example.com') }]);
    assert.equal(conv.gclid, undefined);
  });

  it('no Google click and no email or phone: stays no_click_id', () => {
    const db = tempDb();
    const order = makeOrder(UK, { customerJourneySummary: null, customer: { ...makeOrder(UK).customer, email: '', phone: '' } });
    assert.equal(ingestBackfillOrder(db, UK, order), 'no_click_id');
  });
});

// ── 3. Marketing granted, analytics declined ─────────────────────────────────
describe('marketing granted without analytics', () => {
  it('counts as granted: queued with hashes, sent with the gclid', () => {
    const db = tempDb();
    const order = makeOrder(UK);
    // Old pixel sent UNSPECIFIED here (it needed marketing AND analytics).
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-m', order_id: oid(order), consent_ad_user_data: 'UNSPECIFIED', consent_marketing: '1', consent_analytics: '0' });
    assert.equal(ingestBackfillOrder(db, UK, order), 'queued');
    const row = rowOf(db, UK, order);
    assert.equal(row.consent_ad_user_data, 'GRANTED');
    assert.equal(row.consent_decision, 'granted');
    const hashes = JSON.parse(row.user_data_hash_json);
    assert.equal(hashes.email, hashEmail('shopperName@gmail.com'));
    assert.equal(hashes.phone, hashPhone('+447911123456'));
    const conv = buildConversionPayload(row, CFG, true).conversions[0];
    assert.equal(conv.gclid, GCLID);
    assert.deepEqual(conv.user_identifiers, [{ hashed_email: hashes.email }, { hashed_phone_number: hashes.phone }]);
    assert.deepEqual(conv.consent, { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED' });
  });

  it('pixel template grants on marketing alone and records the choice', () => {
    assert.match(PIXEL_TEMPLATE_TEXT, /if \(d === 'granted'\) return \{ ad_user_data: 'GRANTED'/);
    assert.doesNotMatch(PIXEL_TEMPLATE_TEXT, /marketing === '1' && _consentState\.analytics === '1'/);
    assert.match(PIXEL_TEMPLATE_TEXT, /consent_decision: consentDecision\(\)\.decision/);
    assert.match(PIXEL_TEMPLATE_TEXT, /_tracking_consent/);
  });

  it('guest checkout: hashes come from the order email / phone (E.164)', () => {
    const order = { email: 'Guest@Example.com ', phone: '+44 (0)7911 123456', customer: null };
    const h = JSON.parse(buildUserDataHashes(order, { ad_user_data: 'GRANTED' }, 'GB'));
    assert.equal(h.email, hashEmail('guest@example.com'));
    assert.equal(h.phone, hashPhone('+447911123456'));
    assert.equal(hashPhone('(604) 555-0100', 'US'), hashPhone('+16045550100'));
  });
});

// ── 4. US opt-out of sale / GPC ──────────────────────────────────────────────
describe('US opt-out of sale (GPC)', () => {
  it('a Google click is still sent with full data; the opt-out is recorded', () => {
    const db = tempDb();
    const order = makeOrder(US);
    pixelPost(db, US, { event: 'checkout_completed', checkout_token: 'tok-gpc', order_id: oid(order), consent_sale_of_data: '0', consent_ad_user_data: 'DENIED', consent_marketing: '1' });
    assert.equal(ingestBackfillOrder(db, US, order), 'queued');
    const row = rowOf(db, US, order);
    assert.equal(row.consent_decision, 'declined');
    assert.equal(row.consent_source, 'sale_of_data');
    assertFullData(row, order, { store: US });
  });
});

// ── 5. Adler House ───────────────────────────────────────────────────────────
describe('Adler House (US) normal orders', () => {
  it('gclid order without pixel: queued with full data', () => {
    const db = tempDb();
    const order = makeOrder(US);
    assert.equal(ingestBackfillOrder(db, US, order), 'queued');
    assertFullData(rowOf(db, US, order), order, { store: US });
  });

  it('old pixel DENIED in the US: queued with full data', () => {
    const db = tempDb();
    const order = makeOrder(US);
    pixelPost(db, US, { event: 'checkout_completed', checkout_token: 'tok-us-old', order_id: oid(order), consent_ad_user_data: 'DENIED', consent_marketing: '0' });
    assert.equal(ingestBackfillOrder(db, US, order), 'queued');
    assertFullData(rowOf(db, US, order), order, { store: US });
  });

  it('marketing granted in the US: GRANTED', () => {
    const db = tempDb();
    const order = makeOrder(US);
    pixelPost(db, US, { event: 'checkout_completed', checkout_token: 'tok-us-g', order_id: oid(order), consent_ad_user_data: 'GRANTED', consent_decision: 'granted', consent_source: 'init', consent_marketing: '1', consent_analytics: '1' });
    ingestBackfillOrder(db, US, order);
    assert.equal(rowOf(db, US, order).consent_ad_user_data, 'GRANTED');
  });
});

// ── 6. No downgrade of GRANTED ───────────────────────────────────────────────
describe('pixel consent merge', () => {
  it('a later unanswered / old-style event does not downgrade GRANTED; an explicit decline does', () => {
    const db = tempDb();
    pixelPost(db, UK, { event: 'checkout_started', checkout_token: 'tok-g', consent_decision: 'granted', consent_source: 'consent_event', consent_ad_user_data: 'GRANTED', consent_ad_personalization: 'GRANTED', consent_marketing: '1' });
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-g', order_id: '991', consent_decision: 'unanswered', consent_ad_user_data: 'DENIED', consent_ad_personalization: 'DENIED', consent_marketing: '0' });
    let row = pixelRowOf(db, UK, '991');
    assert.equal(row.consent_decision, 'granted');
    assert.equal(row.consent_ad_user_data, 'GRANTED');
    assert.equal(row.consent_marketing, '1');
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-g', order_id: '991', consent_ad_user_data: 'DENIED' }); // old pixel
    assert.equal(pixelRowOf(db, UK, '991').consent_ad_user_data, 'GRANTED');
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-g', order_id: '991', consent_decision: 'declined', consent_source: 'consent_event', consent_ad_user_data: 'DENIED', consent_marketing: '0' });
    row = pixelRowOf(db, UK, '991');
    assert.equal(row.consent_decision, 'declined');
    assert.equal(row.consent_ad_user_data, 'DENIED');
    assert.equal(row.consent_marketing, '0');
  });

  it('mergeConsentDecision', () => {
    assert.equal(mergeConsentDecision('granted', 'unanswered'), 'granted');
    assert.equal(mergeConsentDecision('granted', ''), 'granted');
    assert.equal(mergeConsentDecision('granted', 'declined'), 'declined');
    assert.equal(mergeConsentDecision('declined', 'granted'), 'granted');
    assert.equal(mergeConsentDecision('', 'unanswered'), 'unanswered');
  });

  it('resolveConsent: explicit choice wins, unanswered keeps the old rules', () => {
    assert.equal(resolveConsent({}, 'UK', { ad_user_data: 'GRANTED' }, { decision: 'declined' }).ad_user_data, 'DENIED');
    assert.equal(resolveConsent({}, 'UK', null, { decision: 'granted', decisionSource: 'consent_event' }).ad_user_data, 'GRANTED');
    const un = resolveConsent({}, 'UK', null, {});
    assert.equal(un.consent_basis, 'none');
    assert.equal(un.decision, 'unanswered');
    assert.deepEqual(orderConsentChoice({}, null), { decision: '', source: '' });
  });
});

// Rows held under the R100 rules: no_consent, identifiers cleared, cart / new-customer cleared.
function holdAsR100(db, store, order, { decision = '', clickOnly = false } = {}) {
  db.prepare(
    `UPDATE tracking_upload_queue SET status = 'no_consent', user_data_hash_json = '{}',
       consent_ad_user_data = 'DENIED', consent_ad_personalization = 'DENIED', consent_basis = 'none',
       consent_decision = ?, consent_source = '',
       cart_json = CASE WHEN ? = 1 THEN '' ELSE cart_json END,
       new_customer = CASE WHEN ? = 1 THEN NULL ELSE new_customer END,
       recheck_until = ?
     WHERE store_slug = ? AND order_id = ?`,
  ).run(decision, clickOnly ? 1 : 0, clickOnly ? 1 : 0, new Date(Date.now() + 3600_000).toISOString(), store.slug, oid(order));
}

// ── 7. Re-check ──────────────────────────────────────────────────────────────
describe('re-check sends held Google clicks with full data', () => {
  it('queues a held explicit decline that has a click, GRANTED, pixel hashes recovered', () => {
    const db = tempDb();
    const order = makeOrder(UK);
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-rd', order_id: oid(order), consent_decision: 'declined', consent_ad_user_data: 'DENIED', hashed_email: hashEmail('pix@example.com') });
    ingestBackfillOrder(db, UK, order);
    holdAsR100(db, UK, order, { decision: 'declined' });
    recheckNoClickRows(db, 'adler-bay');
    const row = rowOf(db, UK, order);
    assert.equal(row.status, 'queued');
    assert.equal(row.consent_ad_user_data, 'GRANTED');
    assert.equal(row.consent_basis, 'google_click');
    assert.equal(row.consent_decision, 'declined');
    assert.equal(JSON.parse(row.user_data_hash_json).email, hashEmail('pix@example.com'));
  });

  it('a held row without a click whose click arrives later is queued with full data', () => {
    const db = tempDb();
    // R103: no email / phone on the order, so nothing to send until the pixel brings click + email.
    const order = makeOrder(UK, { customerJourneySummary: null, customer: { ...makeOrder(UK).customer, email: '', phone: '' } });
    ingestBackfillOrder(db, UK, order);
    assert.equal(rowOf(db, UK, order).status, 'no_click_id');
    db.prepare(`UPDATE tracking_upload_queue SET recheck_until = ? WHERE store_slug = 'adler-bay'`).run(new Date(Date.now() + 3600_000).toISOString());
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-late', order_id: oid(order), consent_decision: 'declined', consent_ad_user_data: 'DENIED', click_id: GCLID, click_id_type: 'gclid', click_ts: String(Date.parse('2026-12-18T09:40:00Z')), hashed_email: hashEmail('late@example.com') });
    recheckRow(db, rowOf(db, UK, order), UK);
    const row = rowOf(db, UK, order);
    assert.equal(row.status, 'queued');
    assert.equal(row.click_id, GCLID);
    assert.equal(row.consent_ad_user_data, 'GRANTED');
    assert.ok(JSON.parse(row.user_data_hash_json).email);
  });
});

// ── 8. Repair + boot ─────────────────────────────────────────────────────────
describe('held-order repair (R102 full send)', () => {
  function seedHeld(db) {
    const unanswered = makeOrder(UK);
    const declined = makeOrder(UK);
    const granted = makeOrder(UK);
    const old = makeOrder(UK);
    const shopifyOnly = makeOrder(UK);
    const nothing = makeOrder(UK);
    for (const o of [unanswered, declined, granted, old, shopifyOnly, nothing]) ingestBackfillOrder(db, UK, o);
    for (const o of [unanswered, granted, old, shopifyOnly, nothing]) holdAsR100(db, UK, o, { clickOnly: true });
    holdAsR100(db, UK, declined, { decision: 'declined' });
    db.prepare(`UPDATE tracking_upload_queue SET click_ts = ? WHERE order_id = ?`).run(String(Date.now() - 95 * 86_400_000), oid(old));
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-rp', order_id: oid(granted), consent_ad_user_data: 'GRANTED', consent_marketing: '1', hashed_email: hashEmail('g@example.com') });
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-rp2', order_id: oid(unanswered), consent_decision: 'unanswered', consent_ad_user_data: 'DENIED', hashed_email: hashEmail('u@example.com'), hashed_phone: hashPhone('+447700900123') });
    return { unanswered, declined, granted, old, shopifyOnly, nothing };
  }
  function fakeShopify(o, calls) {
    return async (query, vars) => {
      calls.push(vars.ids);
      assert.match(query, /nodes\(ids: \$ids\)/);
      return { nodes: vars.ids.filter((id) => id.endsWith(oid(o.shopifyOnly))).map((id) => ({ id, email: 'Shop.Only@Example.com', phone: '07700 900456', customer: null })) };
    };
  }

  it('dry run writes nothing; confirm queues every held click in 90 days with full data', async () => {
    const db = tempDb();
    const o = seedHeld(db);
    const dry = runConsentRepair(db, 'adler-bay', { dryRun: true });
    assert.equal(dry.counts.held, 6);
    assert.equal(dry.counts.declined, 1);
    assert.equal(dry.counts.granted, 1);
    assert.equal(dry.counts.too_old, 1);
    assert.equal(dry.eligible, 5);
    assert.equal(dry.counts.with_identifiers, 2);
    assert.equal(dry.counts.need_shopify, 3);
    assert.ok(!JSON.stringify(dry).includes(GCLID), 'no click ids in the preview');
    for (const k of Object.values(o)) assert.equal(rowOf(db, UK, k).status, 'no_consent');

    const calls = [];
    const done = await runConsentRepairFull(db, 'adler-bay', { dryRun: false, graphql: fakeShopify(o, calls) });
    assert.equal(done.eligible, 5);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 3); // only rows with no identifiers after row + pixel
    for (const k of ['unanswered', 'declined', 'granted', 'shopifyOnly', 'nothing']) {
      const r = rowOf(db, UK, o[k]);
      assert.equal(r.status, 'queued', k);
      assert.equal(r.consent_ad_user_data, 'GRANTED', k);
      assert.equal(r.consent_ad_personalization, 'GRANTED', k);
      assert.equal(r.consent_basis, 'google_click', k);
    }
    assert.equal(rowOf(db, UK, o.declined).consent_decision, 'declined');
    const hu = JSON.parse(rowOf(db, UK, o.unanswered).user_data_hash_json);
    assert.equal(hu.email, hashEmail('u@example.com'));
    assert.equal(hu.phone, hashPhone('+447700900123'));
    const hs = JSON.parse(rowOf(db, UK, o.shopifyOnly).user_data_hash_json);
    assert.equal(hs.email, hashEmail('shop.only@example.com'));
    assert.equal(hs.phone, hashPhone('+447700900456'));
    // No identifiers anywhere: still sends the click and value.
    const rn = rowOf(db, UK, o.nothing);
    assert.equal(rn.user_data_hash_json, '{}');
    const conv = buildConversionPayload(rn, CFG, true).conversions[0];
    assert.equal(conv.gclid, GCLID);
    assert.equal(conv.conversion_value, 89.99);
    assert.equal(conv.user_identifiers, undefined);
    const cs = buildConversionPayload(rowOf(db, UK, o.shopifyOnly), CFG, true).conversions[0];
    assert.deepEqual(cs.user_identifiers, [{ hashed_email: hs.email }, { hashed_phone_number: hs.phone }]);
    assert.equal(rowOf(db, UK, o.old).status, 'no_consent');
    // Running again finds nothing new to send.
    assert.equal(runConsentRepair(db, 'adler-bay', { dryRun: false }).eligible, 0);
  });

  it('Shopify lookup failure still queues click + value', async () => {
    const db = tempDb();
    const o = seedHeld(db);
    const done = await runConsentRepairFull(db, 'adler-bay', { dryRun: false, graphql: async () => { throw new Error('Shopify down'); } });
    assert.equal(done.eligible, 5);
    assert.equal(rowOf(db, UK, o.shopifyOnly).status, 'queued');
  });

  it('boot task runs once per store and never re-queues accepted / queued rows', async () => {
    const db = tempDb();
    const o = seedHeld(db);
    const us = makeOrder(US);
    ingestBackfillOrder(db, US, us);
    holdAsR100(db, US, us, { decision: 'declined' });
    let fetched = 0;
    const graphqlFor = () => async (q, v) => { fetched += 1; return { nodes: [] }; };
    const first = await runGoogleFullSendBoot(db, { graphqlFor });
    assert.equal(first['adler-bay'].queued, 5);
    assert.equal(first['adler-house'].queued, 1);
    assert.equal(rowOf(db, US, us).status, 'queued');
    assert.equal(rowOf(db, US, us).consent_ad_user_data, 'GRANTED');
    assert.ok(fetched >= 1);
    // An upload is accepted, then a row is held again (e.g. restored backup): later boots skip.
    db.prepare(`UPDATE tracking_upload_queue SET status = 'accepted' WHERE order_id = ?`).run(oid(o.unanswered));
    holdAsR100(db, UK, o.granted);
    const second = await runGoogleFullSendBoot(db, { graphqlFor });
    assert.equal(second['adler-bay'].skipped, 'already_ran');
    assert.equal(rowOf(db, UK, o.unanswered).status, 'accepted');
    assert.equal(rowOf(db, UK, o.granted).status, 'no_consent');
    const marks = db.prepare(`SELECT COUNT(*) AS n FROM tracking_once_tasks WHERE name = 'r102_google_full_send'`).get().n;
    assert.ok(marks >= 2);
  });

  it('API: dry run by default, confirm with dry_run false', async () => {
    await withApp(async ({ db, call }) => {
      tempConfig(db);
      const o = seedHeld(db);
      const dry = await (await call('POST', '/api/tracking/consent-repair/adler-bay', {})).json();
      assert.equal(dry.dry_run, true);
      assert.equal(rowOf(db, UK, o.unanswered).status, 'no_consent');
      const live = await (await call('POST', '/api/tracking/consent-repair/adler-bay', { dry_run: false })).json();
      assert.equal(live.eligible, 5);
      assert.equal(rowOf(db, UK, o.unanswered).status, 'queued');
      assert.equal(rowOf(db, UK, o.declined).status, 'queued');
    });
  });
});

// ── 9. Health + 48h alert ────────────────────────────────────────────────────
describe('health', () => {
  it('Google-click orders count as queued / sent, not held; 48h alert still works', () => {
    const db = tempDb();
    const now = Date.now();
    const a = makeOrder(UK);
    const b = makeOrder(UK);
    const c = makeOrder(UK, { customerJourneySummary: null });
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-h', order_id: oid(b), consent_decision: 'declined', consent_ad_user_data: 'DENIED' });
    for (const o of [a, b, c]) ingestBackfillOrder(db, UK, o, { now });
    const h = buildUploadHealth(db, 'adler-bay', 30, now);
    assert.equal(h.counts.held_unanswered, 0);
    assert.equal(h.counts.held_declined, 0);
    // R103: c has no click but an email → queued hashed-only, not "no click id".
    assert.equal(h.counts.queued, 3);
    assert.equal(h.counts.no_click_id, 0);
    assert.equal(h.counts.hashed_only, 1);
    assert.equal(h.orders.find((x) => x.order_id === oid(c)).label, 'Sending hashed-only');
    assert.equal(h.orders.length, 3);
    assert.ok(h.silent, '48h alert');
    assert.equal(h.silent.held, 0);
    assert.ok(!JSON.stringify(h).includes(GCLID));
    const strip = buildHealth(db, 7).stores.find((s) => s.slug === 'adler-bay');
    assert.ok(strip.warnings.includes('nothing_sent_48h'));
    assert.equal(strip.counts.held_declined, 0);
    assert.equal(strip.counts.held_unanswered, 0);
    db.prepare(`UPDATE tracking_upload_queue SET status = 'accepted', updated_at = ? WHERE order_id = ?`).run(new Date(now).toISOString(), oid(a));
    assert.equal(silentStoreCheck(db, 'adler-bay', 'live', now), null);
    assert.equal(buildUploadHealth(db, 'adler-bay', 30, now).counts.uploaded, 1);
    db.prepare(`UPDATE tracking_upload_queue SET status = 'queued' WHERE order_id = ?`).run(oid(a));
    assert.equal(silentStoreCheck(db, 'adler-bay', 'validate', now), null);
    assert.ok(silentStoreCheck(db, 'adler-bay', 'live', now));
  });

  it('log endpoint shows the recorded decision; legacy held rows still show their hold reason', async () => {
    await withApp(async ({ db, call }) => {
      tempConfig(db);
      const order = makeOrder(UK);
      const held = makeOrder(UK);
      ingestBackfillOrder(db, UK, order);
      ingestBackfillOrder(db, UK, held);
      holdAsR100(db, UK, held, { decision: 'unanswered' });
      const log = await (await call('GET', '/api/tracking/log/adler-bay')).json();
      const r = log.rows.find((x) => x.order_id === oid(order));
      assert.equal(r.consent_decision, 'unanswered');
      assert.equal(r.hold_reason, '');
      assert.equal(log.rows.find((x) => x.order_id === oid(held)).hold_reason, 'unanswered');
      const diag = await (await call('GET', '/api/tracking/diagnostics/adler-bay?days=30')).json();
      assert.equal(diag.uploads.counts.held_unanswered, 1);
      assert.equal(diag.uploads.counts.queued, 1);
    });
  });
});

// ── 10. The old setting no longer gates Google clicks ────────────────────────
describe('"UK orders without a cookie answer" setting', () => {
  it('still saves (API compatible) but every Google click is queued', async () => {
    await withApp(async ({ db, call }) => {
      tempConfig(db);
      const put = async (body) => (await call('PUT', '/api/tracking/config/adler-bay', body)).json();
      let cfg = (await put({ upload_without_consent: false })).config;
      assert.equal(cfg.unanswered_consent_mode, 'hold');
      assert.equal(evaluateOrder(db, UK, makeOrder(UK), { readOnly: true }).status, 'queued');
      cfg = (await put({ upload_without_consent: true })).config;
      assert.equal(cfg.unanswered_consent_mode, 'click_only');
      assert.equal(evaluateOrder(db, UK, makeOrder(UK), { readOnly: true }).status, 'queued');
      cfg = (await put({ unanswered_consent_mode: 'hold' })).config;
      assert.equal(cfg.upload_without_consent, false);
      assert.equal(evaluateOrder(db, UK, makeOrder(UK), { readOnly: true }).fields.consent_ad_user_data, 'GRANTED');
      assert.equal((await call('PUT', '/api/tracking/config/adler-bay', { unanswered_consent_mode: 'send_all' })).status, 400);
    });
    assert.equal(unansweredConsentMode({}), 'click_only');
    assert.equal(unansweredConsentMode({ unanswered_consent_mode: 'hold' }), 'hold');
  });
});

function tempConfig(db) {
  db.prepare(
    `UPDATE tracking_config SET ads_customer_id = '1234567890', conversion_action_id = '7924482888',
       enabled = 1, live = 1, kill_switch = 0 WHERE store_slug IN ('adler-bay', 'adler-house')`,
  ).run();
}

async function withApp(fn) {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r100-app-')) });
  const prev = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = ADMIN;
  const app = createApp(db, {});
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, url, body) => fetch(`${base}${url}`, {
    method, headers: { 'content-type': 'application/json', 'x-admin-password': ADMIN },
    body: body ? JSON.stringify(body) : undefined,
  });
  try { await fn({ db, call }); } finally {
    if (prev === undefined) delete process.env.ADMIN_PASSWORD; else process.env.ADMIN_PASSWORD = prev;
    server.close(); db.close();
  }
}
