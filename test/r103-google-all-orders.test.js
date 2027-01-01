// R103: every paid order goes to Google — orders with no Google click (organic, direct,
// Shop app, email, Meta…) are sent hashed-only by email / phone, consent GRANTED, whatever the
// cookie choice. Google-click orders keep R102. Past no-click / Shop-app orders are queued once
// on boot. An unmatched hashed-only upload counts as accepted. Attribution and Meta unchanged.
// Fakes only: no Google, Shopify or Meta calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openDatabase, getStore, updateStore } from '../server/db.js';
import { buildConversionPayload } from '../server/tracking/composio.js';
import { processQueueRow, recoverStuckUploads, runQueue } from '../server/tracking/queue.js';
import { ingestBackfillOrder } from '../server/tracking/backfill.js';
import { evaluateOrder } from '../server/tracking/ingest.js';
import { recheckRow } from '../server/tracking/recheck.js';
import { classifyReconOrder } from '../server/tracking/recon.js';
import { classifyMissReason, buildReconciliation, buildUploadHealth } from '../server/tracking/health.js';
import { ingestMetaOrder } from '../server/tracking/metaCapi.js';
import { processOrderPaid } from '../server/tracking/webhooks.js';
import { runGoogleAllOrdersBoot, queuePastNoClickRows } from '../server/tracking/allOrders.js';
import { hashEmail, hashPhone } from '../server/tracking/capture.js';

process.env.NODE_ENV = 'test';
process.env.COMPOSIO_TRANSPORT = 'rest';
process.env.COMPOSIO_API_KEY = 'ak_test_r103_fake';
if (!process.env.APP_SECRET) process.env.APP_SECRET = 'r103-test-app-secret-0123456789abcdef';

const DAY = 86_400_000;
const GCLID = 'CjwKCAiA_gclidR103_0123456789abcdefghij';
const GBRAID = '0AAAAAGbraidR103abcdefghijklmnopq1';
const US = { slug: 'adler-house', market: 'US', shopify_domain: 'adler-house.myshopify.com', ads_time_zone: 'America/Vancouver' };
const UK = { slug: 'adler-bay', market: 'UK', shopify_domain: 'adler-bay.myshopify.com', ads_time_zone: 'Europe/London' };
const NOW = Date.parse('2026-12-22T12:00:00Z');

function tempDb() {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r103-')) });
  db.prepare(
    `UPDATE tracking_config SET ads_customer_id = '1234567890', conversion_action_id = '999', enabled = 1,
       live = 1, kill_switch = 0 WHERE store_slug IN ('adler-house', 'adler-bay')`,
  ).run();
  return db;
}
const cfgOf = (db, slug = 'adler-house') => db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get(slug);

let seq = 103000;
function makeOrder(store, o = {}) {
  seq += 1;
  const uk = store.market === 'UK';
  return {
    id: `gid://shopify/Order/${seq}`, name: `#${uk ? 'ABAY' : 'AH'}${seq}`,
    processedAt: '2026-12-20T18:00:00Z', createdAt: '2026-12-20T18:00:00Z',
    test: false, cancelledAt: null, displayFinancialStatus: 'PAID', currencyCode: uk ? 'GBP' : 'USD',
    taxesIncluded: false, sourceName: 'web', app: { name: 'Online Store' },
    currentSubtotalPriceSet: { shopMoney: { amount: '64.99', currencyCode: uk ? 'GBP' : 'USD' } },
    currentTotalTaxSet: { shopMoney: { amount: '0' } },
    customAttributes: [],
    customerJourneySummary: null,
    lineItems: { nodes: [{ quantity: 1, sku: 'S1', discountedTotalSet: { shopMoney: { amount: '64.99' } }, taxLines: [], product: { legacyResourceId: '11' }, variant: { legacyResourceId: '22' } }] },
    customer: {
      id: 'gid://shopify/Customer/9', email: 'Buyer.R103@example.com', phone: '+1 604 555 0199',
      firstName: 'Ada', lastName: 'Lovelace', numberOfOrders: 2,
      defaultAddress: { country: uk ? 'United Kingdom' : 'United States', countryCodeV2: uk ? 'GB' : 'US', zip: '98101' },
    },
    ...o,
  };
}
const NO_CONTACT = { id: 'gid://shopify/Customer/10', email: '', phone: '', firstName: 'No', lastName: 'Contact', numberOfOrders: 1 };
const oid = (order) => String(order.id).replace(/\D/g, '');
const rowOf = (db, store, order) => db.prepare(
  `SELECT * FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = 'conversion'`,
).get(store.slug, typeof order === 'string' ? order : oid(order));

const ORGANIC = { lastVisit: { landingPage: 'https://adlerhouse.com/products/boot', referrerUrl: '', occurredAt: '2026-12-20T17:40:00Z', utmParameters: {} } };
const DIRECT = null;
const EMAIL = { lastVisit: { landingPage: '/?utm_source=klaviyo&utm_medium=email', referrerUrl: '', occurredAt: '2026-12-20T17:40:00Z', utmParameters: { source: 'klaviyo', medium: 'email' } } };
const META = { lastVisit: { landingPage: '/?fbclid=IwAR0r103abc&utm_source=facebook&utm_medium=paid', referrerUrl: 'https://l.facebook.com/', occurredAt: '2026-12-20T17:40:00Z', utmParameters: { source: 'facebook', medium: 'paid' } } };

function assertHashedOnly(row, email = 'buyer.r103@example.com') {
  assert.equal(row.status, 'queued');
  assert.equal(row.click_id, '');
  assert.equal(row.click_id_type, '');
  assert.equal(row.consent_ad_user_data, 'GRANTED');
  assert.equal(row.consent_ad_personalization, 'GRANTED');
  assert.equal(row.consent_basis, 'all_orders');
  assert.ok(JSON.parse(row.capture_sources).includes('hashed_only'));
  const conv = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, false).conversions[0];
  assert.equal(conv.gclid, undefined);
  assert.equal(conv.gbraid, undefined);
  assert.equal(conv.wbraid, undefined);
  assert.equal(conv.order_id, row.order_id);
  assert.deepEqual(conv.consent, { ad_user_data: 'GRANTED', ad_personalization: 'GRANTED' });
  assert.ok(conv.user_identifiers.some((u) => u.hashed_email === hashEmail(email)));
  assert.equal(conv.user_identifier_source, 'FIRST_PARTY');
  return conv;
}

// ── 1. New orders of every channel ───────────────────────────────────────────
describe('R103: new no-click orders are sent hashed-only', () => {
  for (const [label, journey] of [['organic', ORGANIC], ['direct', DIRECT], ['email', EMAIL], ['Meta', META]]) {
    it(`${label} order with an email / phone → queued hashed-only, no click id`, () => {
      const db = tempDb();
      const order = makeOrder(US, { customerJourneySummary: journey });
      assert.equal(ingestBackfillOrder(db, US, order, { now: NOW }), 'queued');
      const conv = assertHashedOnly(rowOf(db, US, order));
      assert.ok(conv.user_identifiers.some((u) => u.hashed_phone_number === hashPhone('+1 604 555 0199', 'US')));
    });
  }

  it('Shop-app order with an email → queued hashed-only; Meta / attribution skip it as before', () => {
    const db = tempDb();
    const order = makeOrder(US, { app: { name: 'Shop' }, sourceName: 'shop' });
    const ev = evaluateOrder(db, US, order, { now: NOW });
    assert.equal(ev.result, 'ok');
    assert.equal(ev.shopApp, true);
    assert.equal(ingestBackfillOrder(db, US, order, { now: NOW }), 'queued');
    assertHashedOnly(rowOf(db, US, order));
    assert.equal(ingestMetaOrder(db, US, order, { pixelRow: null }), 'skipped', 'Meta unchanged: Shop app never sent');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_order_attribution WHERE order_id = ?').get(oid(order)).n, 0);
  });

  it('Shop-app order with a click sends the click', () => {
    const db = tempDb();
    const order = makeOrder(US, { app: { name: 'Shop' }, sourceName: 'shop', customAttributes: [{ key: '_gclid', value: GCLID }] });
    assert.equal(ingestBackfillOrder(db, US, order, { now: NOW }), 'queued');
    assert.equal(rowOf(db, US, order).click_id, GCLID);
  });

  it('Shop-app order with no click and no email / phone is skipped; zero value is skipped', () => {
    const db = tempDb();
    const none = makeOrder(US, { app: { name: 'Shop' }, sourceName: 'shop', customer: NO_CONTACT });
    assert.equal(ingestBackfillOrder(db, US, none, { now: NOW }), 'skipped');
    assert.equal(rowOf(db, US, none), undefined);
    const free = makeOrder(US, { app: { name: 'Shop' }, sourceName: 'shop', currentSubtotalPriceSet: { shopMoney: { amount: '0', currencyCode: 'USD' } } });
    assert.equal(evaluateOrder(db, US, free, { now: NOW }).reason, 'zero_value');
  });

  it('POS, draft and test orders stay excluded', () => {
    const db = tempDb();
    for (const o of [
      { app: { name: 'Point of Sale' }, sourceName: 'pos' },
      { app: { name: 'Draft Orders' }, sourceName: 'shopify_draft_order' },
      { test: true },
    ]) {
      assert.equal(ingestBackfillOrder(db, US, makeOrder(US, o), { now: NOW }), 'skipped');
    }
  });

  it('no click and no email / phone → stays no_click_id (nothing invented)', () => {
    const db = tempDb();
    const order = makeOrder(US, { customerJourneySummary: ORGANIC, customer: NO_CONTACT });
    assert.equal(ingestBackfillOrder(db, US, order, { now: NOW }), 'no_click_id');
    const row = rowOf(db, US, order);
    const h = JSON.parse(row.user_data_hash_json);
    assert.equal(h.email, undefined);
    assert.equal(h.phone, undefined);
    assert.equal(recheckRow(db, row, US), false);
  });

  it('UK declined cookies, no click: sent GRANTED hashed-only, real choice recorded', () => {
    const db = tempDb();
    const order = makeOrder(UK, { customerJourneySummary: ORGANIC, customAttributes: [{ key: '_moar_consent', value: 'm=no,a=no,p=,s=' }] });
    assert.equal(ingestBackfillOrder(db, UK, order, { now: NOW }), 'queued');
    const row = rowOf(db, UK, order);
    assertHashedOnly(row);
    assert.equal(row.consent_decision, 'declined');
    assert.equal(row.consent_source, 'cart_attr');
  });

  it('a Google-click order still uploads the click with full data (R102)', () => {
    const db = tempDb();
    const order = makeOrder(US, { customerJourneySummary: { lastVisit: { landingPage: `/?gclid=${GCLID}`, occurredAt: '2026-12-20T17:40:00Z', utmParameters: { source: 'google', medium: 'cpc' } } } });
    assert.equal(ingestBackfillOrder(db, US, order, { now: NOW }), 'queued');
    const row = rowOf(db, US, order);
    assert.equal(row.click_id, GCLID);
    assert.equal(row.consent_basis, 'google_click');
    const conv = buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, false).conversions[0];
    assert.equal(conv.gclid, GCLID);
    assert.ok(conv.user_identifiers.length >= 2);
  });

  it('braid rule kept: a gbraid upload sends no identifiers', () => {
    const db = tempDb();
    const order = makeOrder(US, { customAttributes: [{ key: '_gbraid', value: GBRAID }] });
    ingestBackfillOrder(db, US, order, { now: NOW });
    const conv = buildConversionPayload(rowOf(db, US, order), { ads_customer_id: '1', conversion_action_id: '2' }, false).conversions[0];
    assert.equal(conv.gbraid, GBRAID);
    assert.equal(conv.user_identifiers, undefined);
  });

  it('recheck: a no_click_id row that gets a pixel email is queued hashed-only', () => {
    const db = tempDb();
    const order = makeOrder(US, { customer: NO_CONTACT });
    ingestBackfillOrder(db, US, order, { now: NOW });
    assert.equal(rowOf(db, US, order).status, 'no_click_id');
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at, click_id_type, click_id, checkout_token)
       VALUES ('adler-house', ?, '{}', ?, '', ?, '', '', 'tok-r103')`,
    ).run(oid(order), hashEmail('late.r103@example.com'), new Date().toISOString());
    assert.equal(recheckRow(db, rowOf(db, US, order), US), true);
    assertHashedOnly(rowOf(db, US, order), 'late.r103@example.com');
  });
});

// ── 2. Webhook path: Meta + attribution unchanged ───────────────────────────
describe('R103: orders/paid webhook', () => {
  const TOKEN = 'shpua_r103_token';
  function graphFetch(order) {
    return async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/admin/oauth/access_token')) {
        const b = { access_token: TOKEN, expires_in: 86400, scope: 'read_orders' };
        return { ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) };
      }
      if (!u.includes('myshopify.com')) throw new Error(`unexpected fetch ${u}`);
      const body = { data: { order: { ...order, refunds: { nodes: [] } } } };
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    };
  }
  function seed(db) {
    updateStore(db, 'adler-house', { shopify_domain: 'r103-house.myshopify.com', shopify_client_id: 'cid', shopify_client_secret: 'sec', access_token: TOKEN });
    return getStore(db, 'adler-house');
  }

  it('a Meta-click order is queued hashed-only; its attribution channel stays meta', async () => {
    const db = tempDb();
    const store = seed(db);
    const order = makeOrder(US, { customerJourneySummary: META, landingSite: '/?fbclid=IwAR0r103abc' });
    const status = await processOrderPaid(db, store, { id: oid(order) }, null, { fetchImpl: graphFetch(order) });
    assert.equal(status, 'queued');
    assertHashedOnly(rowOf(db, store, order));
    const attr = db.prepare('SELECT * FROM tracking_order_attribution WHERE store_slug = ? AND order_id = ?').get('adler-house', oid(order));
    assert.ok(attr, 'attribution still written for Online Store orders');
    assert.notEqual(attr.last_paid_channel, 'google');
  });

  it('a Shop-app order is queued hashed-only, with no attribution or Meta row (unchanged)', async () => {
    const db = tempDb();
    const store = seed(db);
    const order = makeOrder(US, { app: { name: 'Shop' }, sourceName: 'shop' });
    const status = await processOrderPaid(db, store, { id: oid(order), source_name: 'shop' }, null, { fetchImpl: graphFetch(order) });
    assert.equal(status, 'queued');
    assertHashedOnly(rowOf(db, store, order));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_order_attribution WHERE order_id = ?').get(oid(order)).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tracking_meta_events WHERE order_id = ?').get(oid(order)).n, 0);
  });
});

// ── 3. Upload status: unmatched hashed-only is accepted ─────────────────────
describe('R103: status of hashed-only uploads', () => {
  // What Google really answers for an accepted live conversion: one filled result per row.
  const GOOGLE_OK = { results: [{ conversion_action: 'customers/1234567890/conversionActions/999', conversion_date_time: '2026-12-15 10:00:00-08:00' }] };
  function fakeComposio({ validate = {}, live = GOOGLE_OK, throwLive = '' } = {}) {
    const calls = [];
    const fetchImpl = async (_url, init) => {
      const body = JSON.parse(init.body);
      const isValidate = body.arguments?.validate_only === true;
      calls.push({ validate: isValidate, args: body.arguments });
      if (!isValidate && throwLive) return { ok: true, json: async () => ({ successful: false, error: throwLive }) };
      return { ok: true, json: async () => ({ successful: true, data: isValidate ? validate : live }) };
    };
    return { fetchImpl, calls };
  }
  function hashedRow(db) {
    const order = makeOrder(US, { customerJourneySummary: ORGANIC });
    ingestBackfillOrder(db, US, order, { now: NOW });
    return { order, row: rowOf(db, US, order) };
  }
  // The seeded adler-house Google Ads account is already configured (no network in tests).
  function adsReady() {}

  it('accepted by Google → accepted', async () => {
    const db = tempDb(); adsReady(db);
    const { row } = hashedRow(db);
    const { fetchImpl, calls } = fakeComposio();
    assert.equal(await processQueueRow(db, row, cfgOf(db), fetchImpl), 'accepted');
    const live = calls.find((c) => !c.validate).args.conversions[0];
    assert.equal(live.gclid, undefined);
    assert.ok(live.user_identifiers.length);
  });

  it('CLICK_NOT_FOUND / could not be matched → accepted_unmatched, never retried', async () => {
    const db = tempDb(); adsReady(db);
    for (const msg of ['CLICK_NOT_FOUND: no click matched', 'The conversion could not be matched to a click', 'UNKNOWN_CLICK']) {
      const { row } = hashedRow(db);
      const { fetchImpl } = fakeComposio({ live: { partial_failure_error: msg } });
      assert.equal(await processQueueRow(db, row, cfgOf(db), fetchImpl), 'accepted');
      const after = db.prepare('SELECT * FROM tracking_upload_queue WHERE id = ?').get(row.id);
      assert.equal(after.status, 'accepted');
      assert.equal(after.error, 'accepted_unmatched');
      assert.equal(after.next_retry_at, '');
      const c = classifyMissReason(after);
      assert.equal(c.category, 'accepted');
      assert.equal(c.label, 'Sent hashed-only');
    }
  });

  it('unmatched answer in validate goes on to the live upload; thrown unmatched → accepted', async () => {
    const db = tempDb(); adsReady(db);
    const { row } = hashedRow(db);
    const { fetchImpl, calls } = fakeComposio({ validate: { partial_failure_error: 'CLICK_NOT_FOUND' }, throwLive: 'CLICK_NOT_FOUND for user identifiers' });
    assert.equal(await processQueueRow(db, row, cfgOf(db), fetchImpl), 'accepted');
    assert.equal(calls.filter((c) => !c.validate).length, 1);
    assert.equal(db.prepare('SELECT error FROM tracking_upload_queue WHERE id = ?').get(row.id).error, 'accepted_unmatched');
  });

  it('validate-only store: unmatched in validate stays validated (nothing live)', async () => {
    const db = tempDb(); adsReady(db);
    db.prepare(`UPDATE tracking_config SET live = 0 WHERE store_slug = 'adler-house'`).run();
    const { row } = hashedRow(db);
    const { fetchImpl, calls } = fakeComposio({ validate: { partial_failure_error: 'CLICK_NOT_FOUND' } });
    assert.equal(await processQueueRow(db, row, cfgOf(db), fetchImpl), 'validated');
    assert.equal(calls.filter((c) => !c.validate).length, 0);
  });

  it('a gclid upload with CLICK_NOT_FOUND still retries (unchanged)', async () => {
    const db = tempDb(); adsReady(db);
    const order = makeOrder(US, { customAttributes: [{ key: '_gclid', value: GCLID }] });
    ingestBackfillOrder(db, US, order, { now: NOW });
    const { fetchImpl } = fakeComposio({ live: { partial_failure_error: 'CLICK_NOT_FOUND' } });
    assert.equal(await processQueueRow(db, rowOf(db, US, order), cfgOf(db), fetchImpl), 'retrying');
  });

  it('a real error on a hashed-only upload is still rejected', async () => {
    const db = tempDb(); adsReady(db);
    const { row } = hashedRow(db);
    const { fetchImpl } = fakeComposio({ live: { partial_failure_error: 'INVALID_ARGUMENT: conversion_value' } });
    assert.equal(await processQueueRow(db, row, cfgOf(db), fetchImpl), 'rejected');
  });

  it('boot recovery requeues hashed-only rows stuck on an unmatched answer', () => {
    const db = tempDb();
    const { row } = hashedRow(db);
    db.prepare(`UPDATE tracking_upload_queue SET status = 'retrying', error = 'partial_failure in live upload: CLICK_NOT_FOUND', retries = 3 WHERE id = ?`).run(row.id);
    assert.equal(recoverStuckUploads(db, 'adler-house', { log: false }), 1);
    assert.equal(db.prepare('SELECT status FROM tracking_upload_queue WHERE id = ?').get(row.id).status, 'queued');
  });

  it('kill switch still stops uploads', async () => {
    const db = tempDb(); adsReady(db);
    hashedRow(db);
    db.prepare(`UPDATE tracking_config SET kill_switch = 1 WHERE store_slug = 'adler-house'`).run();
    const { fetchImpl, calls } = fakeComposio();
    const r = await runQueue(db, 'adler-house', { fetchImpl });
    assert.equal(r.reason, 'kill_switch');
    assert.equal(calls.length, 0);
  });
});

// ── 4. Reconciliation / health / log ─────────────────────────────────────────
describe('R103: shown as sent hashed-only, not as misses', () => {
  it('reconciliation lists the row as hashed-only; daily recon does not count it as missed', () => {
    const db = tempDb();
    const order = makeOrder(US, { processedAt: new Date().toISOString(), createdAt: new Date().toISOString(), customerJourneySummary: { lastVisit: { landingPage: '/', occurredAt: new Date().toISOString(), utmParameters: { source: 'google', medium: 'cpc' } } } });
    ingestBackfillOrder(db, US, order);
    const row = rowOf(db, US, order);
    const rec = buildReconciliation(db, 'adler-house', 14);
    const listed = rec.orders.find((o) => o.order_id === oid(order));
    assert.equal(listed.category, 'hashed_only');
    assert.equal(listed.label, 'Sending hashed-only');
    assert.equal(rec.summary.hashed_only, 1);
    assert.equal(rec.summary.no_click_id, 0);
    const c = classifyReconOrder(order, row, { live: true });
    assert.equal(c.missed, false);
    assert.equal(c.reason, 'hashed_only');
    assert.equal(buildUploadHealth(db, 'adler-house', 7).counts.hashed_only, 1);
  });
});

// ── 5. Boot: past orders queued once ─────────────────────────────────────────
describe('R103: boot queues past no-click and Shop-app orders once', () => {
  function legacyRow(db, store, { name, hashes = {}, status = 'no_click_id', daysAgo = 3, consent = 'DENIED' } = {}) {
    seq += 1;
    const id = String(seq);
    const at = new Date(NOW - daysAgo * DAY).toISOString();
    db.prepare(
      `INSERT INTO tracking_upload_queue (store_slug, order_id, order_name, event_type, click_id_type, click_id, click_source,
         conversion_time, value, currency, consent_ad_user_data, consent_ad_personalization, user_data_hash_json,
         status, retries, capture_sources, consent_decision, order_created_at, created_at, updated_at)
       VALUES (?, ?, ?, 'conversion', '', '', '', '2026-12-19 10:00:00-08:00', 64.99, 'USD', ?, ?, ?, ?, 0, '[]', 'declined', ?, ?, ?)`,
    ).run(store.slug, id, name || `#AH${id}`, consent, consent, JSON.stringify(hashes), status, at, at, at);
    return id;
  }

  it('queues #AH1496 / #AH1498 / #AH1500 with stored hashes, recovers others, skips the rest, runs once', async () => {
    const db = tempDb();
    const ah1496 = legacyRow(db, US, { name: '#AH1496', hashes: { email: hashEmail('a1496@example.com') } });
    const ah1498 = legacyRow(db, US, { name: '#AH1498', hashes: { phone: hashPhone('+1 604 555 1498', 'US') } });
    const ah1500 = legacyRow(db, US, { name: '#AH1500', hashes: { email: hashEmail('a1500@example.com'), phone: hashPhone('+1 604 555 1500', 'US') } });
    const pixelOnly = legacyRow(db, US, { name: '#AH1501' });
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, hashed_email, hashed_phone, received_at, click_id_type, click_id, checkout_token)
       VALUES ('adler-house', ?, '{}', ?, '', ?, '', '', 'tok-1501')`,
    ).run(pixelOnly, hashEmail('p1501@example.com'), new Date(NOW).toISOString());
    const shopifyOnly = legacyRow(db, US, { name: '#AH1502' });
    const nothing = legacyRow(db, US, { name: '#AH1503' });
    const heldNoClick = legacyRow(db, US, { name: '#AH1504', status: 'no_consent', hashes: { email: hashEmail('h1504@example.com') } });
    const tooOld = legacyRow(db, US, { name: '#AH1400', daysAgo: 95, hashes: { email: hashEmail('old@example.com') } });
    const accepted = legacyRow(db, US, { name: '#AH1490', status: 'accepted', hashes: { email: hashEmail('acc@example.com') } });

    // Shopify (fake): contacts for #AH1502, and the 90-day order list with two Shop-app orders.
    const shopApp = makeOrder(US, { app: { name: 'Shop' }, sourceName: 'shop', name: '#AH1505' });
    const shopAppNoContact = makeOrder(US, { app: { name: 'Shop' }, sourceName: 'shop', customer: NO_CONTACT });
    const alreadyListed = makeOrder(US, { app: { name: 'Shop' }, sourceName: 'shop', customAttributes: [{ key: '_gclid', value: GCLID }] });
    ingestBackfillOrder(db, US, alreadyListed, { now: NOW });
    db.prepare(`UPDATE tracking_upload_queue SET status = 'accepted' WHERE order_id = ?`).run(oid(alreadyListed));
    const organicListed = makeOrder(US);
    let calls = 0;
    const graphql = async (query, vars) => {
      calls += 1;
      if (/nodes\(ids/.test(query)) {
        return { nodes: vars.ids.filter((g) => g.endsWith(`/${shopifyOnly}`)).map((g) => ({ id: g, email: 's1502@example.com', customer: null })) };
      }
      return { orders: { nodes: [shopApp, shopAppNoContact, alreadyListed, organicListed], pageInfo: { hasNextPage: false } } };
    };
    const first = await runGoogleAllOrdersBoot(db, { now: NOW, graphqlFor: (s) => (s.slug === 'adler-house' ? graphql : null), slugs: ['adler-house', 'adler-bay'] });
    assert.equal(first['adler-house'].queued_rows, 6);
    assert.equal(first['adler-house'].shop_app_queued, 1);
    assert.equal(first['adler-house'].no_identifiers, 1);
    assert.ok(calls >= 2);

    for (const id of [ah1496, ah1498, ah1500, pixelOnly, shopifyOnly, heldNoClick]) {
      const row = rowOf(db, US, id);
      assert.equal(row.status, 'queued', `${row.order_name} queued`);
      assert.equal(row.consent_ad_user_data, 'GRANTED');
      assert.equal(row.consent_basis, 'all_orders');
      assert.equal(row.consent_decision, 'declined', 'real choice kept');
      assert.equal(row.click_id, '');
      assert.ok(buildConversionPayload(row, { ads_customer_id: '1', conversion_action_id: '2' }, false).conversions[0].user_identifiers.length);
    }
    assert.equal(JSON.parse(rowOf(db, US, shopifyOnly).user_data_hash_json).email, hashEmail('s1502@example.com'));
    assert.equal(rowOf(db, US, nothing).status, 'no_click_id');
    assert.equal(rowOf(db, US, tooOld).status, 'no_click_id');
    assert.equal(rowOf(db, US, accepted).status, 'accepted');
    assert.equal(rowOf(db, US, alreadyListed).status, 'accepted');
    assertHashedOnly(rowOf(db, US, shopApp));
    assert.equal(rowOf(db, US, shopAppNoContact), undefined);
    assert.equal(rowOf(db, US, organicListed), undefined, 'only Shop-app orders are added from Shopify');

    // Second boot: marker set, nothing re-queued, no Shopify calls.
    db.prepare(`UPDATE tracking_upload_queue SET status = 'accepted' WHERE order_id = ?`).run(ah1496);
    db.prepare(`UPDATE tracking_upload_queue SET status = 'no_click_id' WHERE order_id = ?`).run(ah1498);
    const before = calls;
    const second = await runGoogleAllOrdersBoot(db, { now: NOW, graphqlFor: () => graphql, slugs: ['adler-house'] });
    assert.equal(second['adler-house'].skipped, 'already_ran');
    assert.equal(calls, before);
    assert.equal(rowOf(db, US, ah1496).status, 'accepted');
    assert.equal(rowOf(db, US, ah1498).status, 'no_click_id');
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM tracking_upload_queue WHERE store_slug = 'adler-house' AND order_id = ?`).get(oid(shopApp)).n, 1, 'one row per order');
  });

  it('a Shopify failure leaves the marker unset so the next boot retries; queued rows are not re-queued', async () => {
    const db = tempDb();
    const id = legacyRow(db, US, { hashes: { email: hashEmail('f@example.com') } });
    const bad = async () => { throw new Error('Shopify down'); };
    const r = await runGoogleAllOrdersBoot(db, { now: NOW, graphqlFor: () => bad, slugs: ['adler-house'] });
    assert.equal(r['adler-house'].queued_rows, 1);
    assert.ok(r['adler-house'].shop_app_error);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM tracking_once_tasks WHERE name = 'r103_google_all_orders'`).get().n, 0);
    db.prepare(`UPDATE tracking_upload_queue SET status = 'accepted' WHERE order_id = ?`).run(id);
    const again = await runGoogleAllOrdersBoot(db, { now: NOW, graphqlFor: () => null, slugs: ['adler-house'] });
    assert.equal(again['adler-house'].queued_rows, 0);
    assert.equal(rowOf(db, US, id).status, 'accepted');
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM tracking_once_tasks WHERE name = 'r103_google_all_orders'`).get().n, 1);
  });

  it('dry run writes nothing', () => {
    const db = tempDb();
    const id = legacyRow(db, US, { hashes: { email: hashEmail('d@example.com') } });
    const plan = queuePastNoClickRows(db, 'adler-house', { now: NOW, dryRun: true });
    assert.equal(plan.queued, 1);
    assert.equal(rowOf(db, US, id).status, 'no_click_id');
  });
});
