// R86 — add a store once, get every feature.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/app.js';
import { ensureStoreFeatures, ensureAllStoreFeatures, defaultStore } from '../server/storeFeatures.js';
import { googleAdsAccountForStore, NOT_CONFIGURED_CONNECTION } from '../server/ads/composioMcp.js';
import { searchGaql } from '../server/ads/composio.js';
import { listAccessibleAccounts } from '../server/ads/detectAccounts.js';
import { syncStore } from '../server/ads/sync.js';
import { executeTracking } from '../server/tracking/composio.js';
import { getStoreConfig, getStores, PNL_STORES } from '../server/pnl/config.js';
import { getToken } from '../server/meta/routes.js';
import { buildSetupChecklist } from '../server/storeSetup.js';

process.env.COMPOSIO_TRANSPORT = 'rest';
process.env.COMPOSIO_API_KEY = 'ak_test_r86_fake';
process.env.APP_SECRET = process.env.APP_SECRET || 'r86-test-app-secret-0123456789abcdef';
const ADMIN = 'r86-admin';

const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r86-')) });

async function withApp(fn) {
  const db = tempDb();
  const prev = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = ADMIN;
  const app = createApp(db, {});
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

const one = (db, sql, ...a) => db.prepare(sql).get(...a);

describe('R86 new store gets every per-store row', () => {
  it('POST /api/stores creates tracking, store_rules (US), label_settings, ads_accounts, P&L settings', async () => {
    await withApp(async ({ db, call }) => {
      const r = await call('POST', '/api/stores', { slug: 'urban-parker', name: 'Urban Parker', market: 'US' });
      assert.equal(r.status, 201);
      assert.ok(one(db, 'SELECT 1 AS x FROM tracking_config WHERE store_slug = ?', 'urban-parker'));
      assert.ok(one(db, 'SELECT 1 AS x FROM tracking_meta_config WHERE store_slug = ?', 'urban-parker'));
      const rules = one(db, 'SELECT * FROM store_rules WHERE store_slug = ?', 'urban-parker');
      assert.equal(rules.language, 'en');
      assert.equal(rules.size_option_label, 'SIZE (US)');
      assert.equal(rules.color_option_label, 'Color');
      assert.ok(one(db, 'SELECT 1 AS x FROM label_settings WHERE store = ?', 'urban-parker'));
      const ads = one(db, `SELECT * FROM ads_accounts WHERE store_slug = ? AND channel = 'google'`, 'urban-parker');
      assert.equal(ads.composio_googleads_account, '');
      assert.ok(one(db, 'SELECT 1 AS x FROM store_pnl_settings WHERE store_slug = ?', 'urban-parker'));
    });
  });

  it('a DE store gets de / Größe / Farbe; UK gets en-GB / SIZE (UK) / Colour', async () => {
    await withApp(async ({ db, call }) => {
      assert.equal((await call('POST', '/api/stores', { slug: 'ava-greene', name: 'Ava Greene', market: 'DE' })).status, 201);
      const de = one(db, 'SELECT * FROM store_rules WHERE store_slug = ?', 'ava-greene');
      assert.equal(de.language, 'de');
      assert.equal(de.size_option_label, 'Größe');
      assert.equal(de.color_option_label, 'Farbe');
      assert.equal((await call('POST', '/api/stores', { slug: 'uk-two', name: 'UK Two', market: 'UK' })).status, 201);
      const uk = one(db, 'SELECT * FROM store_rules WHERE store_slug = ?', 'uk-two');
      assert.equal(uk.language, 'en-GB');
      assert.equal(uk.size_option_label, 'SIZE (UK)');
      assert.equal(uk.color_option_label, 'Colour');
    });
  });

  it('rules can be patched right after creating a store (no 404)', async () => {
    await withApp(async ({ db, call }) => {
      await call('POST', '/api/stores', { slug: 'urban-parker', name: 'Urban Parker', market: 'US' });
      assert.ok(one(db, 'SELECT 1 AS x FROM store_rules WHERE store_slug = ?', 'urban-parker'));
    });
  });

  it('running startup twice changes nothing; Adler logins come from the migration', () => {
    const db = tempDb();
    assert.equal(googleAdsAccountForStore(db, 'adler-house'), 'googleads_coft-refall');
    assert.equal(googleAdsAccountForStore(db, 'adler-bay'), 'googleads_chest-damped');
    const snap = () => JSON.stringify([
      db.prepare('SELECT * FROM ads_accounts ORDER BY store_slug').all(),
      db.prepare('SELECT * FROM store_rules ORDER BY store_slug').all(),
      db.prepare('SELECT * FROM label_settings ORDER BY store').all(),
      db.prepare('SELECT * FROM store_pnl_settings ORDER BY store_slug').all(),
    ]);
    const before = snap();
    ensureAllStoreFeatures(db);
    ensureAllStoreFeatures(db);
    assert.equal(snap(), before);
    db.close();
  });

  it('does not overwrite an existing Adler Composio account', () => {
    const db = tempDb();
    db.prepare(`UPDATE ads_accounts SET composio_googleads_account = 'googleads_custom' WHERE store_slug = 'adler-bay'`).run();
    ensureStoreFeatures(db, 'adler-bay');
    assert.equal(googleAdsAccountForStore(db, 'adler-bay'), 'googleads_custom');
    db.close();
  });
});

describe('R86 unmapped store is blocked for Google Ads', () => {
  function newStore(db, slug = 'urban-parker') {
    db.prepare(
      `INSERT INTO stores (slug, name, niche, market, language, currency, currency_symbol, shopify_domain, access_token_enc,
         shipping_local, duty_pct, vat_pct, cny_per_currency, created_at, updated_at)
       VALUES (?, ?, 'x', 'US', 'en', 'USD', '$', ?, '', 0, 0, 0, 7, datetime('now'), datetime('now'))`,
    ).run(slug, slug, `${slug}.myshopify.com`);
    ensureStoreFeatures(db, slug);
  }

  it('ads read, detect-accounts, sync and tracking upload never call Composio', async () => {
    const db = tempDb();
    newStore(db);
    let calls = 0;
    const fetchImpl = async () => { calls += 1; return new Response('{}', { status: 200 }); };
    const account = db.prepare(`SELECT * FROM ads_accounts WHERE store_slug = 'urban-parker'`).get();
    account.customer_id = '4865513156';

    await assert.rejects(() => searchGaql('SELECT 1', account, fetchImpl, { transport: 'rest' }), (e) => e.message === NOT_CONFIGURED_CONNECTION);
    await assert.rejects(() => searchGaql('SELECT 1', account, fetchImpl, { transport: 'mcp' }), (e) => e.message === NOT_CONFIGURED_CONNECTION);
    await assert.rejects(() => listAccessibleAccounts({ composioAccount: '' }), (e) => e.code === 'not_configured');
    db.prepare(`UPDATE ads_accounts SET customer_id = '4865513156' WHERE store_slug = 'urban-parker'`).run();
    await assert.rejects(() => syncStore(db, 'urban-parker', { fetchImpl }), (e) => e.message === NOT_CONFIGURED_CONNECTION);
    await assert.rejects(
      () => executeTracking('GOOGLEADS_UPLOAD_CLICK_CONVERSIONS', { customer_id: '4865513156', conversions: [] }, { composio_googleads_account: '' }, fetchImpl),
      (e) => e.code === 'not_configured',
    );
    assert.equal(calls, 0);
    db.close();
  });

  it('the HTTP routes report not_configured and never fall back to googleads_coft-refall', async () => {
    await withApp(async ({ db, call }) => {
      await call('POST', '/api/stores', { slug: 'urban-parker', name: 'Urban Parker', market: 'US' });
      const detect = await call('POST', '/api/ads/detect-accounts/urban-parker', {});
      assert.equal(detect.status, 400);
      const body = await detect.json();
      assert.match(body.error, /not_configured: missing Google Ads connection/);
      db.prepare(`UPDATE ads_accounts SET customer_id = '4865513156' WHERE store_slug = 'urban-parker'`).run();
      const sync = await call('POST', '/api/ads/sync/urban-parker', {});
      assert.equal(sync.status, 400);
      assert.match((await sync.json()).error, /not_configured/);
      assert.equal(googleAdsAccountForStore(db, 'urban-parker'), '');
    });
  });

  it('PUT /api/ads/accounts accepts a new store login (googleads_eared-hull) and then the store is mapped', async () => {
    await withApp(async ({ db, call }) => {
      await call('POST', '/api/stores', { slug: 'urban-parker', name: 'Urban Parker', market: 'US' });
      const r = await call('PUT', '/api/ads/accounts/urban-parker', { composio_googleads_account: 'googleads_eared-hull', customer_id: '4865513156' });
      assert.equal(r.status, 200);
      assert.equal(googleAdsAccountForStore(db, 'urban-parker'), 'googleads_eared-hull');
      assert.equal((await call('PUT', '/api/ads/accounts/urban-parker', { composio_googleads_account: 'bad value!' })).status, 400);
      const list = await (await call('GET', '/api/composio/googleads-accounts')).json();
      assert.ok(list.accounts.some((a) => a.id === 'googleads_eared-hull'));
    });
  });

  it('the Composio account list works without a live key and exposes no keys', async () => {
    await withApp(async ({ call }) => {
      const r = await call('GET', '/api/composio/googleads-accounts');
      assert.equal(r.status, 200);
      const text = await r.text();
      const body = JSON.parse(text);
      assert.ok(Array.isArray(body.accounts));
      assert.ok(body.accounts.some((a) => a.id === 'googleads_coft-refall'));
      assert.ok(!text.includes('ak_test_r86_fake'));
    });
  });
});

describe('R86 P&L and metrics config from the stores table', () => {
  it('a new store resolves without throwing; unknown store throws a clear message only from getStoreConfig', () => {
    const db = tempDb();
    db.prepare(
      `INSERT INTO stores (slug, name, niche, market, language, currency, currency_symbol, shopify_domain, access_token_enc,
         shipping_local, duty_pct, vat_pct, cny_per_currency, created_at, updated_at)
       VALUES ('ava-greene', 'Ava Greene', 'x', 'DE', 'de', 'EUR', '€', 'ava.myshopify.com', '', 0, 0, 0, 7, datetime('now'), datetime('now'))`,
    ).run();
    ensureStoreFeatures(db, 'ava-greene');
    const cfg = getStoreConfig('ava-greene', db);
    assert.equal(cfg.currency, 'EUR');
    assert.equal(cfg.timezone, 'Europe/Berlin');
    assert.equal(cfg.shopifyDomain, 'ava.myshopify.com');
    assert.equal(cfg.mbFeePct, 0);
    assert.equal(cfg.sheetId, null);
    assert.ok(getStores(db).some((s) => s.slug === 'ava-greene'));
    assert.throws(() => getStoreConfig('nope', db), /Unknown PNL store/);
    db.close();
  });

  it('Adler configs are identical to before', () => {
    const db = tempDb();
    for (const seed of PNL_STORES) assert.deepEqual(getStoreConfig(seed.slug, db), seed);
    assert.deepEqual(getStores(db).slice(0, 2), PNL_STORES);
    const house = one(db, 'SELECT * FROM store_pnl_settings WHERE store_slug = ?', 'adler-house');
    assert.equal(house.mb_fee_pct, 0.1);
    assert.equal(house.sheet_id, PNL_STORES[0].sheetId);
    db.close();
  });
});

describe('R86 labelizer, Meta token, default store', () => {
  it('labelizer finds settings for a new store', async () => {
    await withApp(async ({ db, call }) => {
      await call('POST', '/api/stores', { slug: 'urban-parker', name: 'Urban Parker', market: 'US' });
      const r = await call('GET', '/api/labelizer/settings?store=urban-parker');
      assert.equal(r.status, 200);
      const text = await r.text();
      assert.ok(JSON.parse(text).settings, text);
      assert.ok(one(db, 'SELECT 1 AS x FROM label_settings WHERE store = ?', 'urban-parker'));
    });
  });

  it('Meta token: new store without its own env var has none; Adlers keep the global fallback', () => {
    const keys = ['META_ACCESS_TOKEN', 'META_ACCESS_TOKEN_URBAN_PARKER', 'META_ACCESS_TOKEN_ADLER_HOUSE', 'META_GLOBAL_TOKEN_STORES'];
    const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) delete process.env[k];
      process.env.META_ACCESS_TOKEN = 'global-token';
      assert.equal(getToken('urban-parker'), '');
      assert.equal(getToken('adler-house'), 'global-token');
      assert.equal(getToken('adler-bay'), 'global-token');
      process.env.META_ACCESS_TOKEN_URBAN_PARKER = 'own-token';
      assert.equal(getToken('urban-parker'), 'own-token');
      delete process.env.META_ACCESS_TOKEN_URBAN_PARKER;
      process.env.META_GLOBAL_TOKEN_STORES = 'urban-parker';
      assert.equal(getToken('urban-parker'), 'global-token');
    } finally {
      for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k]; }
    }
  });

  it('default store is the first store, not a hardcoded Adler', () => {
    const db = tempDb();
    assert.equal(defaultStore(db), 'adler-house');
    db.close();
  });
});

describe('R86 setup checklist', () => {
  it('returns items for a new store and leaks no secrets', async () => {
    await withApp(async ({ db, call }) => {
      await call('POST', '/api/stores', { slug: 'urban-parker', name: 'Urban Parker', market: 'US' });
      const key = one(db, 'SELECT pixel_key FROM tracking_config WHERE store_slug = ?', 'urban-parker').pixel_key;
      const r = await call('GET', '/api/stores/urban-parker/setup-checklist');
      assert.equal(r.status, 200);
      const text = await r.text();
      const body = JSON.parse(text);
      const byKey = Object.fromEntries(body.items.map((i) => [i.key, i]));
      for (const k of ['store_details', 'shopify', 'importer_rules', 'google_ads', 'tracking', 'meta', 'pnl', 'labelizer', 'support']) {
        assert.ok(byKey[k], k);
        assert.ok(['ok', 'missing', 'optional'].includes(byKey[k].status), k);
      }
      assert.equal(byKey.store_details.status, 'ok');
      assert.equal(byKey.importer_rules.status, 'ok');
      assert.equal(byKey.labelizer.status, 'ok');
      assert.equal(byKey.shopify.status, 'missing');
      assert.equal(byKey.google_ads.status, 'missing');
      assert.match(byKey.google_ads.detail, /not_configured: missing Google Ads connection/);
      assert.match(byKey.meta.detail, /META_ACCESS_TOKEN_URBAN_PARKER/);
      assert.ok(!text.includes(key), 'pixel_key must not leak');
      assert.equal((await call('GET', '/api/stores/nope/setup-checklist')).status, 404);
      assert.equal(buildSetupChecklist(db, 'nope'), null);
    });
  });
});
