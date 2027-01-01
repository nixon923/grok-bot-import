// R88 — Google purchases stuck since R84: address_info refused, gbraid refused by one-per-click.
// Mocks only: no Google Ads, Composio or Shopify calls.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openDatabase } from '../server/db.js';
import { buildConversionPayload, buildMutateConversionActionArgs, executeTracking } from '../server/tracking/composio.js';
import { processQueueRow, recoverStuckUploads } from '../server/tracking/queue.js';
import { runRecon } from '../server/tracking/recon.js';

process.env.COMPOSIO_TRANSPORT = 'rest';
process.env.COMPOSIO_API_KEY = 'ak_test_r88_fake';

const GCLID = 'CjwKCAiA_gclidR88_0123456789abcdefghij';
const GBRAID = '0AAAAAGbraidR88abcdefghijklmnopq12';
const WBRAID = 'CjgKEAiWbraidR88xyz_0123456789-abcd';
const HASHES = {
  email: 'e'.repeat(64), phone: 'p'.repeat(64), firstName: 'f'.repeat(64), lastName: 'l'.repeat(64),
  countryCode: 'US', postalCode: '98101',
};
const UNSUPPORTED = 'The provided user identifiers are not supported. Use only hashed email or phone number and try again., at conversions[0].user_identifiers[2]';
const ONE_PER_CLICK = "Conversion actions that use one-per-click counting can't be used with gbraid or wbraid parameters., at conversions[0].gbraid";

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r88-'));
  const db = openDatabase({ dataDir: dir });
  db.prepare(
    `UPDATE tracking_config SET ads_customer_id = '1234567890', conversion_action_id = '999', enabled = 1,
       live = 1, kill_switch = 0, hashed_only_fallback = 0, allow_google_referrer_evidence = 0, updated_at = ?
     WHERE store_slug = 'adler-house'`,
  ).run(new Date().toISOString());
  return db;
}
const cfg = (db) => db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get('adler-house');
const byId = (db, id) => db.prepare('SELECT * FROM tracking_upload_queue WHERE id = ?').get(id);

let seq = 88000;
function insertRow(db, overrides = {}) {
  const now = new Date().toISOString();
  const r = {
    order_id: String(++seq), order_name: `#AH${seq}`, event_type: 'conversion', click_id_type: 'gclid', click_id: GCLID,
    click_source: 'cart_attr', conversion_time: '2026-12-15 10:00:00-08:00', value: 64.99, currency: 'USD',
    consent_ad_user_data: 'UNSPECIFIED', consent_ad_personalization: 'UNSPECIFIED',
    user_data_hash_json: JSON.stringify(HASHES), status: 'queued', retries: 0, capture_sources: '["cart_attr"]',
    fallback_done: 0, error: '', created_at: now,
    ...overrides,
  };
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, order_id, order_name, event_type, click_id_type, click_id, click_source,
       conversion_time, value, currency, consent_ad_user_data, consent_ad_personalization, user_data_hash_json,
       status, retries, capture_sources, fallback_done, error, created_at, updated_at)
     VALUES ('adler-house', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(r.order_id, r.order_name, r.event_type, r.click_id_type, r.click_id, r.click_source, r.conversion_time, r.value,
    r.currency, r.consent_ad_user_data, r.consent_ad_personalization, r.user_data_hash_json, r.status, r.retries,
    r.capture_sources, r.fallback_done, r.error, r.created_at, now);
  return db.prepare('SELECT * FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ? AND event_type = ?')
    .get('adler-house', r.order_id, r.event_type);
}

// What Google really answers for an accepted live conversion: one filled result per row.
const GOOGLE_OK = { results: [{ conversion_action: 'customers/1234567890/conversionActions/999', conversion_date_time: '2026-12-15 10:00:00-08:00' }] };

function fakeComposio({ validate = {}, live = GOOGLE_OK } = {}) {
  const calls = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    const isValidate = body.arguments?.validate_only === true;
    calls.push({ validate: isValidate, args: body.arguments });
    const pick = isValidate ? validate : live;
    const data = typeof pick === 'function' ? pick(body.arguments) : pick;
    return { ok: true, json: async () => ({ successful: true, data }) };
  };
  return { fetchImpl, calls };
}

function quiet(fn) {
  const w = console.warn, l = console.log;
  console.warn = () => {}; console.log = () => {};
  return Promise.resolve().then(fn).finally(() => { console.warn = w; console.log = l; });
}

// ── 1. address_info never sent ───────────────────────────────────────────────

describe('no address_info', () => {
  const config = { ads_customer_id: '1', conversion_action_id: '2', send_address_info: 1 };

  it('gclid payload: email + phone only, even with every address hash present', () => {
    const conv = buildConversionPayload({ click_id: GCLID, click_id_type: 'gclid', user_data_hash_json: JSON.stringify(HASHES),
      consent_ad_user_data: 'UNSPECIFIED', consent_ad_personalization: 'UNSPECIFIED', order_id: 1, value: 1, currency: 'USD' }, config).conversions[0];
    assert.deepEqual(conv.user_identifiers, [{ hashed_email: HASHES.email }, { hashed_phone_number: HASHES.phone }]);
    assert.ok(!JSON.stringify(conv).includes('address_info'));
  });

  it('hashed-only payload: no address_info', () => {
    const conv = buildConversionPayload({ click_id: '', click_id_type: '', user_data_hash_json: JSON.stringify(HASHES),
      consent_ad_user_data: 'GRANTED', consent_ad_personalization: 'GRANTED', order_id: 1, value: 1, currency: 'USD' }, config).conversions[0];
    assert.equal(conv.user_identifiers.length, 2);
    assert.ok(!JSON.stringify(conv).includes('address_info'));
    assert.equal(conv.gclid, undefined);
  });

  it('consent DENIED still sends no identifiers', () => {
    const conv = buildConversionPayload({ click_id: GCLID, click_id_type: 'gclid', user_data_hash_json: JSON.stringify(HASHES),
      consent_ad_user_data: 'DENIED', consent_ad_personalization: 'DENIED', order_id: 1, value: 1, currency: 'USD' }, config).conversions[0];
    assert.equal(conv.user_identifiers, undefined);
  });

  it('"user identifiers are not supported" → stripped and retried in the same pass', async () => {
    const db = tempDb();
    const row = insertRow(db);
    let n = 0;
    const { fetchImpl, calls } = fakeComposio({
      validate: () => (n++ === 0 ? { partial_failure_error: UNSUPPORTED } : {}),
    });
    const outcome = await quiet(() => processQueueRow(db, row, cfg(db), fetchImpl));
    assert.equal(outcome, 'accepted');
    assert.equal(calls.filter((c) => c.validate).length, 2);
    assert.equal(byId(db, row.id).status, 'accepted');
  });
});

// ── 2. Conversion action: MANY_PER_CLICK ────────────────────────────────────

describe('conversion action shape', () => {
  it('new "Purchase (Server)" uses MANY_PER_CLICK', () => {
    const args = buildMutateConversionActionArgs('123', 'Purchase (Server)');
    const c = args.operations[0].create;
    assert.equal(c.counting_type, 'MANY_PER_CLICK');
    assert.equal(c.type, 'UPLOAD_CLICKS');
    assert.equal(c.category, 'PURCHASE');
    assert.equal(c.status, 'ENABLED');
    assert.equal(c.primary_for_goal, false);
  });

  it('guard rejects any other shape', async () => {
    const base = buildMutateConversionActionArgs('123', 'Purchase (Server)');
    const variants = [
      { counting_type: 'ONE_PER_CLICK' },
      { type: 'WEBPAGE' },
      { status: 'PAUSED' },
      { category: 'LEAD' },
      { primary_for_goal: true },
      { name: 'Other' },
    ];
    for (const v of variants) {
      const args = { ...base, operations: [{ create: { ...base.operations[0].create, ...v } }] };
      await assert.rejects(
        executeTracking('GOOGLEADS_MUTATE_CONVERSION_ACTIONS', args, { composio_googleads_account: 'x' }, async () => { throw new Error('no network'); }),
        (err) => err.code === 'INVALID_MUTATE',
        JSON.stringify(v),
      );
    }
  });
});

// ── 3. Braid one-per-click fallback ─────────────────────────────────────────

describe('gbraid/wbraid refused by one-per-click', () => {
  for (const type of ['gbraid', 'wbraid']) {
    it(`${type} + email hash → converted once to hashed-only`, async () => {
      const db = tempDb();
      const row = insertRow(db, { click_id_type: type, click_id: type === 'gbraid' ? GBRAID : WBRAID,
        user_data_hash_json: JSON.stringify(HASHES) });
      const { fetchImpl } = fakeComposio({ validate: { partial_failure_error: ONE_PER_CLICK } });
      assert.equal(await quiet(() => processQueueRow(db, row, cfg(db), fetchImpl)), 'fallback');
      const after = byId(db, row.id);
      assert.equal(after.status, 'queued');
      assert.equal(after.fallback_done, 1);
      assert.equal(after.click_id, '');

      // Next pass: hashed-only, no braid, no address_info → accepted.
      const { fetchImpl: f2, calls } = fakeComposio({ validate: {} });
      assert.equal(await quiet(() => processQueueRow(db, after, cfg(db), f2)), 'accepted');
      const conv = calls.find((c) => !c.validate).args.conversions[0];
      assert.equal(conv.gbraid, undefined);
      assert.equal(conv.wbraid, undefined);
      assert.equal(conv.gclid, undefined);
      assert.ok(conv.user_identifiers.some((u) => u.hashed_email));
      assert.ok(!JSON.stringify(conv).includes('address_info'));
    });
  }

  it('also falls back when Google classifies it INVALID_ARGUMENT', async () => {
    const db = tempDb();
    const row = insertRow(db, { click_id_type: 'gbraid', click_id: GBRAID });
    const { fetchImpl } = fakeComposio({ validate: { partial_failure_error: `INVALID_ARGUMENT: ${ONE_PER_CLICK}` } });
    assert.equal(await quiet(() => processQueueRow(db, row, cfg(db), fetchImpl)), 'fallback');
  });

  it('no identifiers → rejected with Google\'s message', async () => {
    const db = tempDb();
    const row = insertRow(db, { click_id_type: 'gbraid', click_id: GBRAID, user_data_hash_json: '{}' });
    const { fetchImpl } = fakeComposio({ validate: { partial_failure_error: ONE_PER_CLICK } });
    assert.equal(await quiet(() => processQueueRow(db, row, cfg(db), fetchImpl)), 'rejected');
    const after = byId(db, row.id);
    assert.equal(after.click_id, GBRAID);
    assert.match(after.error, /one-per-click counting/);
  });

  it('consent DENIED → no fallback', async () => {
    const db = tempDb();
    const row = insertRow(db, { click_id_type: 'gbraid', click_id: GBRAID, consent_ad_user_data: 'DENIED' });
    const { fetchImpl } = fakeComposio({ validate: { partial_failure_error: ONE_PER_CLICK } });
    assert.equal(await quiet(() => processQueueRow(db, row, cfg(db), fetchImpl)), 'rejected');
    assert.equal(byId(db, row.id).click_id, GBRAID);
  });

  it('real conversion-action config errors still block the fallback', async () => {
    const db = tempDb();
    const row = insertRow(db, { click_id_type: 'gbraid', click_id: GBRAID });
    const { fetchImpl } = fakeComposio({ validate: { partial_failure_error: 'INVALID_ARGUMENT: conversion action not found' } });
    assert.equal(await quiet(() => processQueueRow(db, row, cfg(db), fetchImpl)), 'rejected');
    assert.equal(byId(db, row.id).click_id, GBRAID);
  });
});

// ── 4. Startup recovery ──────────────────────────────────────────────────────

describe('startup recovery', () => {
  it('requeues stuck rows from the two errors only; idempotent', async () => {
    const db = tempDb();
    const a = insertRow(db, { status: 'retrying', retries: 3, error: `partial_failure in validate: ${UNSUPPORTED}` });
    const b = insertRow(db, { status: 'rejected', retries: 6, click_id_type: 'gbraid', click_id: GBRAID,
      error: `partial_failure_error in validate: ${ONE_PER_CLICK}` });
    const c = insertRow(db, { status: 'rejected', retries: 6, error: 'INVALID_ARGUMENT: EXPIRED_EVENT' });
    const d = insertRow(db, { status: 'accepted', error: UNSUPPORTED });
    const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
    const e = insertRow(db, { status: 'rejected', error: UNSUPPORTED, created_at: old });
    const f = insertRow(db, { event_type: 'retraction', status: 'rejected', error: UNSUPPORTED });

    const logs = [];
    const orig = console.log;
    console.log = (...x) => logs.push(x.join(' '));
    let first, second;
    try {
      first = recoverStuckUploads(db, 'adler-house');
      second = recoverStuckUploads(db, 'adler-house');
    } finally { console.log = orig; }

    assert.equal(first, 2);
    assert.equal(second, 0);
    assert.ok(logs.includes('[tracking] recovery adler-house: requeued=2'));
    for (const r of [a, b]) {
      const x = byId(db, r.id);
      assert.equal(x.status, 'queued');
      assert.equal(x.retries, 0);
      assert.equal(x.next_retry_at, '');
    }
    assert.equal(byId(db, c.id).status, 'rejected');
    assert.equal(byId(db, d.id).status, 'accepted');
    assert.equal(byId(db, e.id).status, 'rejected');
    assert.equal(byId(db, f.id).status, 'rejected');
  });
});

// ── 5. Recon ─────────────────────────────────────────────────────────────────

describe('recon', () => {
  it('captured orders all retrying → warn', async () => {
    const db = tempDb();
    const at = '2026-12-15T20:00:00Z';
    const orders = [1, 2, 3].map(() => {
      seq += 1;
      return {
        id: `gid://shopify/Order/${seq}`, name: `#AH${seq}`, processedAt: at, createdAt: at, test: false, cancelledAt: null,
        displayFinancialStatus: 'PAID', currencyCode: 'USD', taxesIncluded: false, sourceName: 'web', app: { name: 'Online Store' },
        currentSubtotalPriceSet: { shopMoney: { amount: '64.99', currencyCode: 'USD' } }, currentTotalTaxSet: { shopMoney: { amount: '0' } },
        customAttributes: [{ key: '_gclid', value: GCLID }], customerJourneySummary: null,
      };
    });
    for (const o of orders) {
      insertRow(db, { order_id: String(o.id).replace(/\D/g, ''), status: 'retrying', retries: 1,
        error: `partial_failure in validate: ${UNSUPPORTED}` });
    }
    db.prepare('UPDATE tracking_upload_queue SET paid_likely = 1').run();
    const graphql = async () => ({ orders: { nodes: orders, pageInfo: { hasNextPage: false } } });
    const r = await quiet(() => runRecon(db, 'adler-house', '2026-12-15', { graphql, skipRefundSweep: true }));
    assert.equal(r.accepted, 0);
    assert.equal(r.missed, 3);
    assert.equal(r.status, 'warn');
  });
});
