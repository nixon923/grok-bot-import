// R85 — server-side tracking for every store (no per-store code change).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/app.js';
import { ensureTrackingForStore } from '../server/tracking/schema.js';
import { runQueue, processQueueRow } from '../server/tracking/queue.js';
import { trackingSlugs } from '../server/tracking/schedule.js';
import { runRecon, storeTimeZone } from '../server/tracking/recon.js';
import { runRepair } from '../server/tracking/backfill.js';
import { strictComposioGoogleAdsAccount } from '../server/ads/composioMcp.js';

process.env.COMPOSIO_TRANSPORT = 'rest';
process.env.COMPOSIO_API_KEY = 'ak_test_r85_fake';

const ADMIN = 'r85-admin';
process.env.APP_SECRET = process.env.APP_SECRET || 'r85-test-app-secret-0123456789abcdef';

function tempDb() {
  return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r85-')) });
}

async function withApp(fn, { trackingFetch } = {}) {
  const db = tempDb();
  const prev = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = ADMIN;
  const app = createApp(db, { trackingFetch });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (method, url, body) => fetch(`${base}${url}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-admin-password': ADMIN },
    body: body ? JSON.stringify(body) : undefined,
  });
  try { await fn({ db, call }); } finally {
    if (prev === undefined) delete process.env.ADMIN_PASSWORD; else process.env.ADMIN_PASSWORD = prev;
    server.close();
    db.close();
  }
}

const cfgRow = (db, slug) => db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get(slug);
const metaRow = (db, slug) => db.prepare('SELECT * FROM tracking_meta_config WHERE store_slug = ?').get(slug);

function addStore(db, slug) {
  db.prepare(
    `INSERT INTO stores (slug, name, niche, market, language, currency, currency_symbol, shopify_domain, access_token_enc,
       shipping_local, duty_pct, vat_pct, cny_per_currency, created_at, updated_at)
     VALUES (?, ?, 'x', 'US', 'en', 'USD', '$', ?, '', 0, 0, 0, 7, datetime('now'), datetime('now'))`,
  ).run(slug, slug, `${slug}.myshopify.com`);
}

function queueRow(db, slug, orderId) {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO tracking_upload_queue (store_slug, order_id, order_name, event_type, click_id_type, click_id, click_source,
       conversion_time, value, currency, status, retries, capture_sources, created_at, updated_at)
     VALUES (?, ?, ?, 'conversion', 'gclid', 'CjwKCAiA_gclidR85_0123456789abcdefghij', 'pixel', ?, 50, 'USD', 'queued', 0, '[]', ?, ?)`,
  ).run(slug, orderId, `#${orderId}`, now, now, now);
  return db.prepare('SELECT * FROM tracking_upload_queue WHERE store_slug = ? AND order_id = ?').get(slug, orderId);
}

describe('R85 tracking config for every store', () => {
  it('POST /api/stores creates safe-default tracking rows', async () => {
    await withApp(async ({ db, call }) => {
      const r = await call('POST', '/api/stores', { slug: 'urban-parker', name: 'Urban Parker', market: 'US' });
      assert.equal(r.status, 201);
      const c = cfgRow(db, 'urban-parker');
      assert.ok(c);
      assert.equal(c.enabled, 0);
      assert.equal(c.live, 0);
      assert.equal(c.kill_switch, 0);
      assert.equal(c.allow_google_referrer_evidence, 0);
      assert.ok(c.pixel_key.length >= 32);
      const m = metaRow(db, 'urban-parker');
      assert.ok(m);
      assert.equal(m.live, 0);
    });
  });

  it('startup creates rows for stores without them; twice changes nothing; Adler rows untouched', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r85-'));
    let db = openDatabase({ dataDir: dir });
    addStore(db, 'ava-greene');
    db.prepare("UPDATE tracking_config SET ads_customer_id = '111', enabled = 1, live = 1 WHERE store_slug = 'adler-house'").run();
    assert.equal(cfgRow(db, 'ava-greene'), undefined);
    const before = {
      h: cfgRow(db, 'adler-house'), b: cfgRow(db, 'adler-bay'),
      mh: metaRow(db, 'adler-house'), mb: metaRow(db, 'adler-bay'),
    };
    db.close();

    db = openDatabase({ dataDir: dir });
    const afterOne = { ava: cfgRow(db, 'ava-greene'), meta: metaRow(db, 'ava-greene') };
    assert.ok(afterOne.ava && afterOne.meta);
    assert.equal(afterOne.ava.enabled, 0);
    assert.equal(afterOne.ava.live, 0);
    db.close();

    db = openDatabase({ dataDir: dir });
    assert.deepEqual(cfgRow(db, 'ava-greene'), afterOne.ava);
    assert.deepEqual(metaRow(db, 'ava-greene'), afterOne.meta);
    assert.deepEqual(cfgRow(db, 'adler-house'), before.h);
    assert.deepEqual(cfgRow(db, 'adler-bay'), before.b);
    assert.deepEqual(metaRow(db, 'adler-house'), before.mh);
    assert.deepEqual(metaRow(db, 'adler-bay'), before.mb);
    // ensureTrackingForStore never rewrites an existing row.
    ensureTrackingForStore(db, 'adler-house');
    assert.deepEqual(cfgRow(db, 'adler-house'), before.h);
    db.close();
  });

  it('GET /api/tracking/config/:slug returns 200 for a store with no row, 404 for no store', async () => {
    await withApp(async ({ db, call }) => {
      addStore(db, 'third-store');
      db.prepare("DELETE FROM tracking_config WHERE store_slug = 'third-store'").run();
      const r = await call('GET', '/api/tracking/config/third-store');
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.config.enabled, false);
      assert.equal(body.config.pixel_key, undefined);
      assert.equal((await call('GET', '/api/tracking/config/nope')).status, 404);
    });
  });
});

describe('R85 webhooks on Shopify save', () => {
  it('tries registration in the background; a Shopify error never fails the save', async () => {
    const urls = [];
    const trackingFetch = async (url) => {
      urls.push(String(url));
      if (String(url).includes('oauth/access_token')) {
        return new Response(JSON.stringify({ access_token: 'shpat_x', scope: 'read_orders', expires_in: 3600 }), { status: 200 });
      }
      return new Response(JSON.stringify({ errors: ['boom'] }), { status: 500 });
    };
    await withApp(async ({ call }) => {
      const r = await call('PUT', '/api/stores/adler-bay/shopify', {
        shop_domain: 'adler-bay-test.myshopify.com', client_id: 'cid', client_secret: 'csecret',
      });
      assert.equal(r.status, 200, await r.clone().text());
      for (let i = 0; i < 40 && !urls.some((u) => u.includes('webhooks.json')); i++) await new Promise((s) => setTimeout(s, 25));
      assert.ok(urls.some((u) => u.includes('adler-bay-test.myshopify.com') && u.includes('webhooks.json')), 'tried to list/register webhooks');
    }, { trackingFetch });
  });
});

describe('R85 schedulers and setup', () => {
  it('trackingSlugs includes a third store; recon tz does not throw for stores outside PNL config', () => {
    const db = tempDb();
    addStore(db, 'urban-parker');
    ensureTrackingForStore(db, 'urban-parker');
    assert.ok(trackingSlugs(db).includes('urban-parker'));
    assert.equal(storeTimeZone('urban-parker', null), 'America/Vancouver');
    assert.equal(storeTimeZone('urban-parker', { ads_time_zone: 'Europe/London' }), 'Europe/London');
    db.close();
  });

  it('incomplete config: row stays queued with not_configured reason, no upload call', async () => {
    const db = tempDb();
    addStore(db, 'urban-parker');
    ensureTrackingForStore(db, 'urban-parker');
    db.prepare("UPDATE tracking_config SET enabled = 1, live = 1 WHERE store_slug = 'urban-parker'").run();
    const row = queueRow(db, 'urban-parker', '9001');
    let calls = 0;
    const fetchImpl = async () => { calls += 1; throw new Error('must not be called'); };

    let res = await runQueue(db, 'urban-parker', { fetchImpl });
    assert.equal(res.reason, 'not_configured');
    assert.match(res.message, /missing Google Ads customer ID/);
    let after = db.prepare('SELECT * FROM tracking_upload_queue WHERE id = ?').get(row.id);
    assert.equal(after.status, 'queued');
    assert.equal(after.retries, 0);
    assert.equal(after.error, 'not_configured: missing Google Ads customer ID');

    db.prepare("UPDATE tracking_config SET ads_customer_id = '1234567890' WHERE store_slug = 'urban-parker'").run();
    res = await runQueue(db, 'urban-parker', { fetchImpl });
    assert.match(res.message, /conversion action ID/);

    db.prepare("UPDATE tracking_config SET conversion_action_id = '55' WHERE store_slug = 'urban-parker'").run();
    res = await runQueue(db, 'urban-parker', { fetchImpl });
    assert.match(res.message, /missing Google Ads connection/);

    const outcome = await processQueueRow(db, after, db.prepare("SELECT * FROM tracking_config WHERE store_slug = 'urban-parker'").get(), fetchImpl);
    assert.equal(outcome, 'not_configured');
    after = db.prepare('SELECT * FROM tracking_upload_queue WHERE id = ?').get(row.id);
    assert.equal(after.status, 'queued');
    assert.equal(calls, 0);
    db.close();
  });

  it('a new store never uses the Adler House Composio login; Adler stores keep theirs', () => {
    assert.equal(strictComposioGoogleAdsAccount('', 'urban-parker'), '');
    assert.equal(strictComposioGoogleAdsAccount(null, 'ava-greene'), '');
    // R86: Adler logins now come from the saved ads_accounts row (migration), not a slug default.
    assert.equal(strictComposioGoogleAdsAccount('', 'adler-house'), '');
    assert.equal(strictComposioGoogleAdsAccount('googleads_coft-refall', 'adler-house'), 'googleads_coft-refall');
    assert.equal(strictComposioGoogleAdsAccount('googleads_own-1', 'urban-parker'), 'googleads_own-1');
  });

  it('with a connection saved the new store proceeds to upload (validate) using its own login', async () => {
    const db = tempDb();
    addStore(db, 'urban-parker');
    ensureTrackingForStore(db, 'urban-parker');
    db.prepare("UPDATE tracking_config SET enabled = 1, ads_customer_id = '1234567890', conversion_action_id = '55' WHERE store_slug = 'urban-parker'").run();
    db.prepare(
      `INSERT INTO ads_accounts (store_slug, channel, customer_id, composio_connected_account_id, composio_user_id, composio_googleads_account, login_customer_id, enabled, created_at, updated_at)
       VALUES ('urban-parker', 'google', '1234567890', '', '', 'googleads_urban-1', '', 1, datetime('now'), datetime('now'))`,
    ).run();
    const row = queueRow(db, 'urban-parker', '9002');
    const bodies = [];
    const fetchImpl = async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ data: { results: [{}] }, successful: true }), { status: 200 }); };
    const out = await processQueueRow(db, row, db.prepare("SELECT * FROM tracking_config WHERE store_slug = 'urban-parker'").get(), fetchImpl);
    assert.equal(out, 'validated');
    assert.equal(bodies[0].account, 'googleads_urban-1');
    db.close();
  });

  it('GET /api/tracking/setup/:slug returns statuses and no secrets', async () => {
    await withApp(async ({ db, call }) => {
      addStore(db, 'urban-parker');
      ensureTrackingForStore(db, 'urban-parker');
      const key = cfgRow(db, 'urban-parker').pixel_key;
      db.prepare(
        `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, received_at) VALUES ('urban-parker', '', '{}', ?)`,
      ).run(new Date().toISOString());
      const r = await call('GET', '/api/tracking/setup/urban-parker?check_shopify=0');
      assert.equal(r.status, 200);
      const text = await r.text();
      const body = JSON.parse(text);
      assert.equal(body.shopify_connected, false);
      assert.deepEqual(body.webhooks.registered, []);
      assert.equal(body.google_ads.customer_id_set, false);
      assert.equal(body.google_ads.connection_set, false);
      assert.equal(body.meta.token_set, false);
      assert.equal(body.pixel.status, 'installed');
      assert.equal(body.theme_snippet.status, 'not_installed');
      assert.ok(body.last_event_seen_at);
      assert.equal(body.enabled, false);
      assert.equal(body.live, false);
      assert.match(body.not_configured, /not_configured/);
      assert.ok(!text.includes(key), 'pixel_key must not leak');
      assert.equal((await call('GET', '/api/tracking/setup/nope')).status, 404);
    });
  });

  it('repair and recon run for a third store and report instead of throwing', async () => {
    const db = tempDb();
    addStore(db, 'urban-parker');
    ensureTrackingForStore(db, 'urban-parker');
    const graphql = async () => ({ orders: { nodes: [], pageInfo: { hasNextPage: false } } });
    const repair = await runRepair(db, 'urban-parker', { days: 7, dryRun: true, graphql });
    assert.equal(repair.store, 'urban-parker');
    const recon = await runRecon(db, 'urban-parker', '2026-12-10', { graphql, skipRefundSweep: true });
    assert.ok(recon);
    db.close();
  });
});
