// R100: Adler Bay (UK) Purchase (Server) — consent choice (granted / declined / unanswered),
// "send click only" for UK orders without a cookie answer, held-order repair, health + 48h alert.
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
import { runConsentRepair } from '../server/tracking/consentRepair.js';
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
describe('UK click with no cookie answer', () => {
  it('"send click only" (default) queues it with DENIED signals and no identifiers', () => {
    const db = tempDb();
    assert.equal(storeUnansweredMode(db, 'adler-bay'), 'click_only');
    const order = makeOrder(UK);
    assert.equal(ingestBackfillOrder(db, UK, order), 'queued');
    const row = rowOf(db, UK, order);
    assert.equal(row.status, 'queued');
    assert.equal(row.click_id, GCLID);
    assert.equal(row.consent_ad_user_data, 'DENIED');
    assert.equal(row.consent_ad_personalization, 'DENIED');
    assert.equal(row.user_data_hash_json, '{}');
    assert.equal(row.consent_basis, 'click_only');
    assert.equal(row.consent_decision, 'unanswered');
    assert.equal(row.cart_json, '');
    assert.equal(row.new_customer, null);
    const conv = buildConversionPayload(row, CFG, true).conversions[0];
    assert.equal(conv.gclid, GCLID);
    assert.equal(conv.order_id, oid(order));
    assert.equal(conv.conversion_value, 89.99);
    assert.equal(conv.currency_code, 'GBP');
    assert.deepEqual(conv.consent, { ad_user_data: 'DENIED', ad_personalization: 'DENIED' });
    assert.equal(conv.user_identifiers, undefined);
    assert.equal(conv.cart_data, undefined);
    assert.equal(conv.customer_type, undefined);
  });

  it('"hold" keeps it as no_consent (unanswered)', () => {
    const db = tempDb();
    setMode(db, 'adler-bay', 'hold');
    const order = makeOrder(UK);
    assert.equal(ingestBackfillOrder(db, UK, order), 'no_consent');
    const row = rowOf(db, UK, order);
    assert.equal(row.consent_decision, 'unanswered');
    assert.equal(row.user_data_hash_json, '{}');
    assert.equal(classifyMissReason(row).hold_reason, 'unanswered');
  });

  it('old pixel (DENIED, no choice recorded) counts as unanswered → click only', () => {
    const db = tempDb();
    const order = makeOrder(UK);
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-old', order_id: oid(order), consent_ad_user_data: 'DENIED', consent_marketing: '0', consent_analytics: '0' });
    assert.equal(ingestBackfillOrder(db, UK, order), 'queued');
    const row = rowOf(db, UK, order);
    assert.equal(row.consent_basis, 'click_only');
    assert.equal(row.consent_source, 'legacy_pixel');
    assert.equal(row.user_data_hash_json, '{}');
  });

  it('new pixel "unanswered" → click only, hashes from the pixel are not used', () => {
    const db = tempDb();
    const order = makeOrder(UK);
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-un', order_id: oid(order), consent_decision: 'unanswered', consent_source: 'consent_cookie', consent_ad_user_data: 'DENIED', hashed_email: hashEmail('x@example.com') });
    assert.equal(pixelRowOf(db, UK, oid(order)).consent_decision, 'unanswered');
    ingestBackfillOrder(db, UK, order);
    const row = rowOf(db, UK, order);
    assert.equal(row.status, 'queued');
    assert.equal(row.user_data_hash_json, '{}');
    assert.equal(row.consent_source, 'consent_cookie');
  });
});

// ── 2. Explicit decline ──────────────────────────────────────────────────────
describe('UK explicit decline', () => {
  for (const mode of ['click_only', 'hold']) {
    it(`never queued in ${mode} mode, no hashes stored (pixel)`, () => {
      const db = tempDb();
      setMode(db, 'adler-bay', mode);
      const order = makeOrder(UK);
      pixelPost(db, UK, { event: 'checkout_completed', checkout_token: `tok-d-${mode}`, order_id: oid(order), consent_decision: 'declined', consent_source: 'consent_event', consent_ad_user_data: 'DENIED', consent_marketing: '0' });
      assert.equal(ingestBackfillOrder(db, UK, order), 'no_consent');
      const row = rowOf(db, UK, order);
      assert.equal(row.consent_decision, 'declined');
      assert.equal(row.user_data_hash_json, '{}');
      assert.equal(classifyMissReason(row).hold_reason, 'declined');
    });
  }

  it('cart attribute from the theme snippet (m=no) declines when the pixel missed the order', () => {
    const db = tempDb();
    const order = makeOrder(UK, { customAttributes: [{ key: '_moar_consent', value: 'm=no,a=no,p=,s=' }] });
    assert.equal(ingestBackfillOrder(db, UK, order), 'no_consent');
    assert.equal(rowOf(db, UK, order).consent_source, 'cart_attr');
    assert.deepEqual(parseConsentAttr('m=,a=,p=,s='), { decision: 'unanswered', sale: '' });
    assert.deepEqual(parseConsentAttr('m=yes,a=no,p=,s='), { decision: 'granted', sale: '' });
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
  it('is never uploaded and stores no hashes', () => {
    const db = tempDb();
    const order = makeOrder(US);
    pixelPost(db, US, { event: 'checkout_completed', checkout_token: 'tok-gpc', order_id: oid(order), consent_sale_of_data: '0', consent_ad_user_data: 'DENIED', consent_marketing: '1' });
    assert.equal(ingestBackfillOrder(db, US, order), 'no_consent');
    const row = rowOf(db, US, order);
    assert.equal(row.consent_decision, 'declined');
    assert.equal(row.consent_source, 'sale_of_data');
    assert.equal(row.user_data_hash_json, '{}');
  });
});

// ── 5. Adler House unchanged ─────────────────────────────────────────────────
describe('Adler House (US) normal orders', () => {
  it('gclid order without pixel: queued, UNSPECIFIED, hashes, market default', () => {
    const db = tempDb();
    const order = makeOrder(US);
    assert.equal(ingestBackfillOrder(db, US, order), 'queued');
    const row = rowOf(db, US, order);
    assert.equal(row.consent_ad_user_data, 'UNSPECIFIED');
    assert.equal(row.consent_basis, 'market_default');
    assert.ok(JSON.parse(row.user_data_hash_json).email);
    assert.notEqual(row.cart_json, '');
    const conv = buildConversionPayload(row, CFG, true).conversions[0];
    assert.equal(conv.consent, undefined);
    assert.ok(conv.user_identifiers.length >= 1);
  });

  it('old pixel DENIED (ambiguous) in the US: queued click without identifiers, as before', () => {
    const db = tempDb();
    const order = makeOrder(US);
    pixelPost(db, US, { event: 'checkout_completed', checkout_token: 'tok-us-old', order_id: oid(order), consent_ad_user_data: 'DENIED', consent_marketing: '0' });
    assert.equal(ingestBackfillOrder(db, US, order), 'queued');
    const row = rowOf(db, US, order);
    assert.equal(row.consent_ad_user_data, 'DENIED');
    assert.equal(row.user_data_hash_json, '{}');
    assert.notEqual(row.consent_basis, 'click_only');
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

// ── 7. Re-check ──────────────────────────────────────────────────────────────
describe('re-check applies the consent rule', () => {
  it('never queues a held explicit decline, even when a click arrives', () => {
    const db = tempDb();
    const order = makeOrder(UK);
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-rd', order_id: oid(order), consent_decision: 'declined', consent_ad_user_data: 'DENIED', click_id: GCLID, click_id_type: 'gclid', click_ts: String(Date.parse('2026-12-18T09:40:00Z')) });
    ingestBackfillOrder(db, UK, order);
    assert.equal(rowOf(db, UK, order).status, 'no_consent');
    db.prepare(`UPDATE tracking_upload_queue SET recheck_until = ? WHERE store_slug = 'adler-bay'`).run(new Date(Date.now() + 3600_000).toISOString());
    recheckNoClickRows(db, 'adler-bay');
    assert.equal(rowOf(db, UK, order).status, 'no_consent');
    assert.equal(recheckRow(db, rowOf(db, UK, order), UK), false);
  });

  it('hold mode keeps unanswered; click-only mode queues it without identifiers; later consent grants it', () => {
    const db = tempDb();
    setMode(db, 'adler-bay', 'hold');
    const a = makeOrder(UK);
    const b = makeOrder(UK);
    ingestBackfillOrder(db, UK, a);
    ingestBackfillOrder(db, UK, b);
    assert.equal(recheckRow(db, rowOf(db, UK, a), UK), false);
    // b: the shopper accepted later (pixel event after the order)
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-late', order_id: oid(b), consent_decision: 'granted', consent_source: 'consent_event', consent_ad_user_data: 'GRANTED', consent_ad_personalization: 'GRANTED', hashed_email: hashEmail('late@example.com') });
    assert.equal(recheckRow(db, rowOf(db, UK, b), UK), true);
    const rb = rowOf(db, UK, b);
    assert.equal(rb.status, 'queued');
    assert.equal(rb.consent_ad_user_data, 'GRANTED');
    assert.equal(JSON.parse(rb.user_data_hash_json).email, hashEmail('late@example.com'));
    setMode(db, 'adler-bay', 'click_only');
    assert.equal(recheckRow(db, rowOf(db, UK, a), UK), true);
    const ra = rowOf(db, UK, a);
    assert.equal(ra.consent_basis, 'click_only');
    assert.equal(ra.user_data_hash_json, '{}');
    assert.equal(ra.consent_ad_user_data, 'DENIED');
  });
});

// ── 8. Repair ────────────────────────────────────────────────────────────────
describe('held-order repair', () => {
  function seedHeld(db) {
    setMode(db, 'adler-bay', 'hold');
    const unanswered = makeOrder(UK);
    const declined = makeOrder(UK);
    const granted = makeOrder(UK);
    const old = makeOrder(UK);
    for (const o of [unanswered, declined, granted, old]) ingestBackfillOrder(db, UK, o);
    // Rows held under the old rule carry no recorded choice.
    db.prepare(`UPDATE tracking_upload_queue SET consent_decision = '', consent_source = '' WHERE store_slug = 'adler-bay'`).run();
    db.prepare(`UPDATE tracking_upload_queue SET consent_decision = 'declined' WHERE order_id = ?`).run(oid(declined));
    db.prepare(`UPDATE tracking_upload_queue SET click_ts = ? WHERE order_id = ?`).run(String(Date.now() - 95 * 86_400_000), oid(old));
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-rp', order_id: oid(granted), consent_ad_user_data: 'GRANTED', consent_marketing: '1', hashed_email: hashEmail('g@example.com') });
    return { unanswered, declined, granted, old };
  }

  it('dry run classifies and writes nothing; confirm queues only eligible rows', () => {
    const db = tempDb();
    const o = seedHeld(db);
    setMode(db, 'adler-bay', 'click_only');
    const dry = runConsentRepair(db, 'adler-bay', { dryRun: true });
    assert.equal(dry.counts.held, 4);
    assert.equal(dry.counts.declined, 1);
    assert.equal(dry.counts.granted, 1);
    assert.equal(dry.counts.unanswered, 2);
    assert.equal(dry.counts.too_old, 1);
    assert.equal(dry.eligible, 2);
    assert.ok(!JSON.stringify(dry).includes(GCLID), 'no click ids in the preview');
    for (const k of Object.values(o)) assert.equal(rowOf(db, UK, k).status, 'no_consent');

    const done = runConsentRepair(db, 'adler-bay', { dryRun: false });
    assert.equal(done.eligible, 2);
    const ru = rowOf(db, UK, o.unanswered);
    assert.equal(ru.status, 'queued');
    assert.equal(ru.consent_basis, 'click_only');
    assert.equal(ru.user_data_hash_json, '{}');
    const rg = rowOf(db, UK, o.granted);
    assert.equal(rg.status, 'queued');
    assert.equal(rg.consent_ad_user_data, 'GRANTED');
    assert.equal(JSON.parse(rg.user_data_hash_json).email, hashEmail('g@example.com'));
    assert.equal(rowOf(db, UK, o.declined).status, 'no_consent');
    assert.equal(rowOf(db, UK, o.old).status, 'no_consent');
    // Running again finds nothing new to send.
    assert.equal(runConsentRepair(db, 'adler-bay', { dryRun: false }).eligible, 0);
  });

  it('hold mode: unanswered rows stay held', () => {
    const db = tempDb();
    seedHeld(db);
    const r = runConsentRepair(db, 'adler-bay', { dryRun: true });
    assert.equal(r.mode, 'hold');
    assert.equal(r.eligible, 1); // granted only
  });

  it('API: dry run by default, confirm with dry_run false', async () => {
    await withApp(async ({ db, call }) => {
      tempConfig(db);
      const o = seedHeld(db);
      setMode(db, 'adler-bay', 'click_only');
      const dry = await (await call('POST', '/api/tracking/consent-repair/adler-bay', {})).json();
      assert.equal(dry.dry_run, true);
      assert.equal(rowOf(db, UK, o.unanswered).status, 'no_consent');
      const live = await (await call('POST', '/api/tracking/consent-repair/adler-bay', { dry_run: false })).json();
      assert.equal(live.eligible, 2);
      assert.equal(rowOf(db, UK, o.unanswered).status, 'queued');
    });
  });
});

// ── 9. Health + 48h alert ────────────────────────────────────────────────────
describe('health', () => {
  it('counts by reason and alerts when a live store sent nothing for 48h', () => {
    const db = tempDb();
    setMode(db, 'adler-bay', 'hold');
    const now = Date.now();
    const a = makeOrder(UK);
    const b = makeOrder(UK);
    const c = makeOrder(UK, { customerJourneySummary: null });
    pixelPost(db, UK, { event: 'checkout_completed', checkout_token: 'tok-h', order_id: oid(b), consent_decision: 'declined', consent_ad_user_data: 'DENIED' });
    for (const o of [a, b, c]) ingestBackfillOrder(db, UK, o, { now });
    const h = buildUploadHealth(db, 'adler-bay', 30, now);
    assert.equal(h.counts.held_unanswered, 1);
    assert.equal(h.counts.held_declined, 1);
    assert.equal(h.counts.no_click_id, 1);
    assert.equal(h.orders.length, 3);
    assert.ok(h.silent, '48h alert');
    assert.equal(h.silent.held, 2);
    assert.ok(!JSON.stringify(h).includes(GCLID));
    const strip = buildHealth(db, 7).stores.find((s) => s.slug === 'adler-bay');
    assert.ok(strip.warnings.includes('nothing_sent_48h'));
    assert.equal(strip.counts.held_declined, 1);
    assert.equal(strip.counts.held_unanswered, 1);
    // One accepted upload in the window clears the alert; not live → no alert.
    db.prepare(`UPDATE tracking_upload_queue SET status = 'accepted', updated_at = ? WHERE order_id = ?`).run(new Date(now).toISOString(), oid(a));
    assert.equal(silentStoreCheck(db, 'adler-bay', 'live', now), null);
    db.prepare(`UPDATE tracking_upload_queue SET status = 'no_consent' WHERE order_id = ?`).run(oid(a));
    assert.equal(silentStoreCheck(db, 'adler-bay', 'validate', now), null);
    assert.ok(silentStoreCheck(db, 'adler-bay', 'live', now));
  });

  it('log endpoint shows the decision and hold reason, diagnostics carries uploads', async () => {
    await withApp(async ({ db, call }) => {
      tempConfig(db);
      setMode(db, 'adler-bay', 'hold');
      const order = makeOrder(UK);
      ingestBackfillOrder(db, UK, order);
      const log = await (await call('GET', '/api/tracking/log/adler-bay')).json();
      const r = log.rows.find((x) => x.order_id === oid(order));
      assert.equal(r.consent_decision, 'unanswered');
      assert.equal(r.hold_reason, 'unanswered');
      const diag = await (await call('GET', '/api/tracking/diagnostics/adler-bay?days=30')).json();
      assert.equal(diag.uploads.counts.held_unanswered, 1);
      assert.ok(diag.alerts.some((x) => x.code === 'nothing_sent_48h'));
    });
  });
});

// ── 10. The setting drives the upload path ───────────────────────────────────
describe('"UK orders without a cookie answer" setting', () => {
  it('unanswered_consent_mode and the old upload_without_consent flag both drive evaluateOrder', async () => {
    await withApp(async ({ db, call }) => {
      tempConfig(db);
      const put = async (body) => (await call('PUT', '/api/tracking/config/adler-bay', body)).json();
      let cfg = (await put({ upload_without_consent: false })).config;
      assert.equal(cfg.unanswered_consent_mode, 'hold');
      assert.equal(evaluateOrder(db, UK, makeOrder(UK), { readOnly: true }).status, 'no_consent');
      cfg = (await put({ upload_without_consent: true })).config;
      assert.equal(cfg.unanswered_consent_mode, 'click_only');
      assert.equal(evaluateOrder(db, UK, makeOrder(UK), { readOnly: true }).status, 'queued');
      cfg = (await put({ unanswered_consent_mode: 'hold' })).config;
      assert.equal(cfg.upload_without_consent, false);
      assert.equal(db.prepare(`SELECT upload_without_consent FROM tracking_config WHERE store_slug = 'adler-bay'`).get().upload_without_consent, 0);
      assert.equal(evaluateOrder(db, UK, makeOrder(UK), { readOnly: true }).status, 'no_consent');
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
