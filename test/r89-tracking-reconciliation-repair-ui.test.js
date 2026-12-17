// R89 — Tracking: miss reasons, reconciliation list, all-stores health, scoped repair.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/app.js';
import { classifyMissReason } from '../server/tracking/health.js';
import { runRepairWithStore } from '../server/tracking/backfill.js';

const ADMIN = 'r89-admin-pass';
process.env.APP_SECRET = process.env.APP_SECRET || 'r89-test-app-secret-0123456789abcdef';
const GBRAID = '0AAAAAGbraidR89abcdefghijklmnopq12';
const GCLID = 'CjwKCAiA_gclidR89_0123456789abcdefghij';
const STORE = { slug: 'adler-house', market: 'US', shopify_domain: 'adler-house.myshopify.com', ads_time_zone: 'America/Vancouver' };
const ONE_ERR = "Conversion actions that use one-per-click counting can't be used with gbraid or wbraid parameters.";

function tempDb() { return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r89-')) }); }

async function withApp(fn) {
  const db = tempDb();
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

let seq = 9000;
function makeOrder(o = {}) {
  seq += 1;
  return {
    id: `gid://shopify/Order/${seq}`, name: `#AH${seq}`, processedAt: '2026-12-10T18:00:00Z', createdAt: '2026-12-10T18:00:00Z',
    test: false, cancelledAt: null, displayFinancialStatus: 'PAID', currencyCode: 'USD', taxesIncluded: false,
    sourceName: 'web', app: { name: 'Online Store' },
    currentSubtotalPriceSet: { shopMoney: { amount: '64.99', currencyCode: 'USD' } },
    currentTotalTaxSet: { shopMoney: { amount: '0' } },
    customAttributes: [], customerJourneySummary: null,
    customer: { id: 'gid://shopify/Customer/42', email: 'buyer@example.com', phone: '+1 604 555 0100', firstName: 'Ada', lastName: 'L',
      numberOfOrders: 1, defaultAddress: { country: 'United States', countryCodeV2: 'US', zip: '98101' } },
    ...o,
  };
}
const oid = (o) => String(o.id).replace(/\D/g, '');
const gq = (orders) => async () => ({ orders: { nodes: orders, pageInfo: { hasNextPage: false, endCursor: null } } });

function insertRow(db, o = {}) {
  const now = new Date().toISOString();
  const r = { order_id: String(++seq), click_id_type: 'gbraid', click_id: GBRAID, status: 'retrying', error: '', capture_sources: '["cart_attr"]',
    consent: 'UNSPECIFIED', paid_likely: 0, ...o };
  r.order_name = r.order_name || `#AH${r.order_id}`;
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, order_id, order_name, event_type, click_id_type, click_id, click_source, conversion_time,
       value, currency, consent_ad_user_data, user_data_hash_json, status, retries, error, capture_sources, paid_likely, order_created_at, created_at, updated_at)
     VALUES ('adler-house', ?, ?, 'conversion', ?, ?, 'cart_attr', '2026-12-10 10:00:00-08:00', 64.99, 'USD', ?, '{"email":"abc"}', ?, 0, ?, ?, ?, ?, ?, ?)`,
  ).run(r.order_id, r.order_name, r.click_id_type, r.click_id, r.consent, r.status, r.error, r.capture_sources, r.paid_likely, now, now, now);
  return r;
}
const rowOf = (db, id) => db.prepare(`SELECT * FROM tracking_upload_queue WHERE store_slug='adler-house' AND order_id=?`).get(String(id));

describe('classifyMissReason', () => {
  it('classifies each category', () => {
    assert.equal(classifyMissReason({ status: 'no_consent' }).category, 'no_consent');
    assert.equal(classifyMissReason({ status: 'no_consent' }).resendable, false);
    const op = classifyMissReason({ status: 'retrying', click_id_type: 'gbraid', error: ONE_ERR });
    assert.equal(op.category, 'one_per_click'); assert.equal(op.resendable, true);
    const fb = classifyMissReason({ status: 'retrying', click_id_type: '', capture_sources: '["fallback_from:gbraid"]', error: `fallback_hashed_only after gbraid failed: ${ONE_ERR}` });
    assert.equal(fb.category, 'one_per_click');
    const rj = classifyMissReason({ status: 'rejected', click_id_type: 'gclid', error: 'BAD_THING' });
    assert.equal(rj.category, 'rejected'); assert.match(rj.explanation, /BAD_THING/);
    assert.equal(classifyMissReason({ status: 'retrying', click_id_type: 'gclid' }).category, 'retrying');
    assert.equal(classifyMissReason({ status: 'no_click_id', capture_sources: '[]' }).resendable, false);
    assert.equal(classifyMissReason({ status: 'no_click_id', capture_sources: '["evidence:x"]' }).resendable, true);
    assert.equal(classifyMissReason({ status: 'other_channel' }).category, 'skipped');
    assert.equal(classifyMissReason({ status: 'expired' }).category, 'skipped');
    assert.equal(classifyMissReason(null, { reconReason: 'shop_app_skipped' }).category, 'skipped');
    assert.equal(classifyMissReason({ status: 'accepted' }).category, 'accepted');
  });
});

describe('reconciliation + health API', () => {
  it('lists classified non-accepted orders without click IDs', async () => {
    await withApp(async ({ db, call }) => {
      insertRow(db, { status: 'no_consent', order_name: '#AH1' });
      insertRow(db, { status: 'retrying', error: ONE_ERR, order_name: '#AH2' });
      insertRow(db, { status: 'accepted', order_name: '#AH3' });
      db.prepare(`INSERT INTO tracking_recon_daily (store_slug, date, status, missed_json, created_at) VALUES ('adler-house', '2026-12-10', 'warn', '[{"name":"#AH9","reason":"not_in_tracker"}]', 'x')`).run();
      const res = await call('GET', '/api/tracking/reconciliation/adler-house?days=14');
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.ok(!text.includes(GBRAID) && !/user_data_hash/.test(text));
      const j = JSON.parse(text);
      const names = j.orders.map((o) => o.order_name);
      assert.ok(names.includes('#AH1') && names.includes('#AH2') && names.includes('#AH9'));
      assert.ok(!names.includes('#AH3'));
      assert.equal(j.orders.find((o) => o.order_name === '#AH2').category, 'one_per_click');
      assert.equal(j.daily[0].status, 'warn');
      assert.equal(j.summary.no_consent, 1);
      assert.equal((await call('GET', '/api/tracking/reconciliation/nope')).status, 404);
    });
  });

  it('health: one entry per store, modes, one-per-click, warnings', async () => {
    await withApp(async ({ db, call }) => {
      const stores = db.prepare('SELECT slug FROM stores').all().map((s) => s.slug);
      db.prepare(`UPDATE tracking_config SET enabled=1, live=1, kill_switch=0 WHERE store_slug='adler-house'`).run();
      insertRow(db, { status: 'retrying', error: ONE_ERR, paid_likely: 1 });
      db.prepare(`INSERT INTO tracking_recon_daily (store_slug, date, status, created_at) VALUES ('adler-house', '2026-12-10', 'warn', 'x')`).run();
      let j = await (await call('GET', '/api/tracking/health')).json();
      assert.equal(j.stores.length, stores.length);
      const ah = j.stores.find((s) => s.slug === 'adler-house');
      assert.equal(ah.mode, 'live');
      assert.deepEqual(ah.one_per_click, { state: 'yes', source: 'queue' });
      assert.ok(ah.warnings.includes('recon_warn') && ah.warnings.includes('one_per_click'));
      assert.equal(ah.counts.retrying, 1);
      db.prepare(`UPDATE tracking_config SET kill_switch=1 WHERE store_slug='adler-house'`).run();
      db.prepare(`UPDATE tracking_config SET enabled=1, live=0 WHERE store_slug != 'adler-house'`).run();
      j = await (await call('GET', '/api/tracking/health')).json();
      assert.equal(j.stores.find((s) => s.slug === 'adler-house').mode, 'kill_switch');
      const other = j.stores.find((s) => s.slug !== 'adler-house');
      if (other) assert.equal(other.mode, 'validate');
      // discovery cache wins over the queue
      db.prepare(`INSERT INTO tracking_discovery_cache (store_slug, report_json, ran_at, error) VALUES ('adler-house', ?, 'x', '')`)
        .run(JSON.stringify({ checks: [{ id: 'conversion_actions', actions: [{ name: 'Purchase (Server)', counting: 'MANY_PER_CLICK' }] }] }));
      j = await (await call('GET', '/api/tracking/health')).json();
      assert.deepEqual(j.stores.find((s) => s.slug === 'adler-house').one_per_click, { state: 'no', source: 'discovery' });
    });
  });

  it('repair endpoint: unknown store 404, >100 ids 400', async () => {
    await withApp(async ({ call }) => {
      assert.equal((await call('POST', '/api/tracking/repair/nope', {})).status, 404);
      const ids = Array.from({ length: 101 }, (_, i) => i + 1);
      assert.equal((await call('POST', '/api/tracking/repair/adler-house', { order_ids: ids })).status, 400);
    });
  });
});

describe('scoped repair', () => {
  it('only touches the named order; accepted and consent-protected rows untouched', async () => {
    const db = tempDb();
    const now = Date.parse('2026-12-14T00:00:00Z');
    const a = makeOrder({ customAttributes: [{ key: '_gclid', value: GCLID }] });
    const b = makeOrder({ customAttributes: [{ key: '_gclid', value: GCLID }] });
    const acc = makeOrder({ customAttributes: [{ key: '_gclid', value: GCLID }] });
    const nc = makeOrder({ customAttributes: [{ key: '_gclid', value: GCLID }] });
    insertRow(db, { order_id: oid(a), status: 'retrying' });
    insertRow(db, { order_id: oid(b), status: 'retrying' });
    insertRow(db, { order_id: oid(acc), status: 'accepted', click_id_type: 'gclid', click_id: GCLID });
    insertRow(db, { order_id: oid(nc), status: 'no_consent', consent: 'DENIED' });
    const graphql = gq([a, b, acc, nc]);

    const dry = await runRepairWithStore(db, STORE, { graphql, now, orderNames: [a.name.toLowerCase()], dryRun: true });
    assert.equal(dry.orders.length, 1);
    assert.equal(dry.orders[0].order_name, a.name);
    assert.equal(dry.eligible, 1);
    assert.ok(dry.orders[0].label);

    await runRepairWithStore(db, STORE, { graphql, now, dryRun: false, orderNames: [a.name], protectConsent: true });
    assert.equal(rowOf(db, oid(a)).status, 'queued');
    assert.equal(rowOf(db, oid(b)).status, 'retrying', 'other orders untouched');

    const nf = await runRepairWithStore(db, STORE, { graphql, now, dryRun: true, orderNames: ['#ZZ1'] });
    assert.equal(nf.orders[0].action, 'not_found');

    for (const dryRun of [true, false]) {
      const r = await runRepairWithStore(db, STORE, { graphql, now, dryRun, orderIds: [oid(acc), oid(nc)], protectConsent: true });
      const by = Object.fromEntries(r.orders.map((o) => [o.order_id, o]));
      assert.equal(by[oid(acc)].action, 'untouched');
      assert.equal(by[oid(nc)].action, 'untouched');
      assert.equal(by[oid(nc)].reason, 'no_consent');
    }
    assert.equal(rowOf(db, oid(nc)).status, 'no_consent');
    assert.equal(rowOf(db, oid(acc)).status, 'accepted');

    const plain = await runRepairWithStore(db, STORE, { graphql, now });
    assert.equal(plain.dry_run, true);
    assert.equal(plain.counts.found, 4);
  });
});
