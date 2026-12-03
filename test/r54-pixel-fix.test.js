import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ensureTrackingSchema } from '../server/tracking/schema.js';
import { handlePixelPost } from '../server/tracking/pixel.js';
import {
  extractConversionActionId,
  applyConversionActionCreate,
  applyDiscoveryAutoFill,
} from '../server/tracking/routes.js';
import { mcpExecuteTool } from '../server/ads/composioMcp.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

// Build a minimal DB with stores + tracking schema (fresh, no old unique).
function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureTrackingSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS stores (
      slug TEXT PRIMARY KEY, name TEXT NOT NULL, niche TEXT NOT NULL DEFAULT '',
      market TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'en',
      currency TEXT NOT NULL DEFAULT 'GBP', currency_symbol TEXT NOT NULL DEFAULT '£',
      shopify_domain TEXT NOT NULL DEFAULT '', feed_domain TEXT NOT NULL DEFAULT '',
      access_token_enc TEXT NOT NULL DEFAULT '',
      shipping_local REAL NOT NULL DEFAULT 0, duty_pct REAL NOT NULL DEFAULT 0,
      vat_pct REAL NOT NULL DEFAULT 0, cny_per_currency REAL NOT NULL DEFAULT 11,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ads_accounts (
      store_slug TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'google',
      customer_id TEXT NOT NULL DEFAULT '',
      composio_connected_account_id TEXT NOT NULL DEFAULT '',
      composio_user_id TEXT NOT NULL DEFAULT '',
      composio_googleads_account TEXT NOT NULL DEFAULT '',
      login_customer_id TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (store_slug, channel)
    );
  `);
  db.prepare(
    `INSERT OR IGNORE INTO stores
       (slug,name,niche,market,language,currency,currency_symbol,shopify_domain,feed_domain,
        access_token_enc,shipping_local,duty_pct,vat_pct,cny_per_currency,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('adler-house','Adler House','Fashion','US','en','USD','$','adlerhouse.myshopify.com','',
    '',0,0,0,7.3,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
  db.prepare(
    `INSERT OR IGNORE INTO stores
       (slug,name,niche,market,language,currency,currency_symbol,shopify_domain,feed_domain,
        access_token_enc,shipping_local,duty_pct,vat_pct,cny_per_currency,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('adler-bay','Adler Bay','Fashion','UK','en-GB','GBP','£','adlerbay.myshopify.com','adlerbay.com',
    '',0,0,20,11,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
  return db;
}

// Build a DB with the OLD table-level UNIQUE(store_slug, order_id) — simulating
// a production DB that was created before R34 was applied to an existing database.
function makeOldDb() {
  const db = new DatabaseSync(':memory:');
  // Tracking config and other tables (not affected)
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_config (
      store_slug TEXT PRIMARY KEY,
      ads_customer_id TEXT NOT NULL DEFAULT '',
      conversion_action_id TEXT NOT NULL DEFAULT '',
      conversion_action_created_at TEXT NOT NULL DEFAULT '',
      value_mode TEXT NOT NULL DEFAULT 'net_sales',
      enabled INTEGER NOT NULL DEFAULT 0,
      live INTEGER NOT NULL DEFAULT 0,
      kill_switch INTEGER NOT NULL DEFAULT 0,
      pixel_key TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  // Old table with the bad table-level unique
  db.exec(`
    CREATE TABLE tracking_pixel_events (
      id INTEGER PRIMARY KEY,
      store_slug TEXT NOT NULL,
      order_id TEXT NOT NULL DEFAULT '',
      click_ids_json TEXT NOT NULL DEFAULT '{}',
      hashed_email TEXT NOT NULL DEFAULT '',
      hashed_phone TEXT NOT NULL DEFAULT '',
      received_at TEXT NOT NULL DEFAULT '',
      joined_at TEXT NOT NULL DEFAULT '',
      UNIQUE(store_slug, order_id)
    );
  `);
  // Add R34/R52 columns as ALTER TABLE (same as production would have done)
  for (const [col, def] of [
    ['checkout_token', "TEXT NOT NULL DEFAULT ''"],
    ['click_id_type', "TEXT NOT NULL DEFAULT ''"],
    ['click_id', "TEXT NOT NULL DEFAULT ''"],
    ['utm_json', "TEXT NOT NULL DEFAULT '{}'"],
    ['user_agent', "TEXT NOT NULL DEFAULT ''"],
    ['consent_ad_user_data', "TEXT NOT NULL DEFAULT ''"],
    ['consent_ad_personalization', "TEXT NOT NULL DEFAULT ''"],
    ['client_id', "TEXT NOT NULL DEFAULT ''"],
    ['click_ts', "TEXT NOT NULL DEFAULT ''"],
    ['first_click_id', "TEXT NOT NULL DEFAULT ''"],
    ['first_click_type', "TEXT NOT NULL DEFAULT ''"],
    ['first_click_ts', "TEXT NOT NULL DEFAULT ''"],
    ['landing_params', "TEXT NOT NULL DEFAULT ''"],
    ['referrer_host', "TEXT NOT NULL DEFAULT ''"],
    ['cart_id', "TEXT NOT NULL DEFAULT ''"],
    ['consent_marketing', "TEXT NOT NULL DEFAULT ''"],
    ['consent_analytics', "TEXT NOT NULL DEFAULT ''"],
    ['cookie_seen', "TEXT NOT NULL DEFAULT ''"],
    ['page_url_has_click', 'INTEGER DEFAULT 0'],
  ]) {
    try { db.exec(`ALTER TABLE tracking_pixel_events ADD COLUMN ${col} ${def}`); } catch { /* skip */ }
  }
  // Also create other required tables
  db.exec(`
    CREATE TABLE IF NOT EXISTS tracking_webhooks (
      id INTEGER PRIMARY KEY, store_slug TEXT NOT NULL, topic TEXT NOT NULL,
      shopify_webhook_id TEXT NOT NULL DEFAULT '', order_id TEXT NOT NULL DEFAULT '',
      received_at TEXT NOT NULL, processed INTEGER NOT NULL DEFAULT 0,
      UNIQUE(store_slug, topic, shopify_webhook_id)
    );
    CREATE TABLE IF NOT EXISTS tracking_upload_queue (
      id INTEGER PRIMARY KEY, store_slug TEXT NOT NULL, order_id TEXT NOT NULL,
      order_name TEXT NOT NULL DEFAULT '', event_type TEXT NOT NULL DEFAULT 'conversion',
      refund_id TEXT NOT NULL DEFAULT '', click_id_type TEXT NOT NULL DEFAULT '',
      click_id TEXT NOT NULL DEFAULT '', click_source TEXT NOT NULL DEFAULT '',
      conversion_time TEXT NOT NULL DEFAULT '', value REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT '', consent_ad_user_data TEXT NOT NULL DEFAULT 'UNSPECIFIED',
      consent_ad_personalization TEXT NOT NULL DEFAULT 'UNSPECIFIED',
      user_data_hash_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'queued',
      retries INTEGER NOT NULL DEFAULT 0, next_retry_at TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '', google_response TEXT NOT NULL DEFAULT '',
      webhook_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tracking_discovery_cache (
      store_slug TEXT PRIMARY KEY, report_json TEXT NOT NULL DEFAULT '',
      ran_at TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS stores (
      slug TEXT PRIMARY KEY, name TEXT NOT NULL, niche TEXT NOT NULL DEFAULT '',
      market TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'en',
      currency TEXT NOT NULL DEFAULT 'USD', currency_symbol TEXT NOT NULL DEFAULT '$',
      shopify_domain TEXT NOT NULL DEFAULT '', feed_domain TEXT NOT NULL DEFAULT '',
      access_token_enc TEXT NOT NULL DEFAULT '',
      shipping_local REAL NOT NULL DEFAULT 0, duty_pct REAL NOT NULL DEFAULT 0,
      vat_pct REAL NOT NULL DEFAULT 0, cny_per_currency REAL NOT NULL DEFAULT 7.3,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ads_accounts (
      store_slug TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'google',
      customer_id TEXT NOT NULL DEFAULT '',
      composio_connected_account_id TEXT NOT NULL DEFAULT '',
      composio_user_id TEXT NOT NULL DEFAULT '',
      composio_googleads_account TEXT NOT NULL DEFAULT '',
      login_customer_id TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (store_slug, channel)
    );
  `);
  db.prepare(
    `INSERT OR IGNORE INTO stores
       (slug,name,niche,market,language,currency,currency_symbol,shopify_domain,feed_domain,
        access_token_enc,shipping_local,duty_pct,vat_pct,cny_per_currency,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run('adler-house','Adler House','Fashion','US','en','USD','$','adlerhouse.myshopify.com','',
    '',0,0,0,7.3,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');
  return db;
}

function makeFakeReq(body = {}, overrides = {}) {
  return {
    body, headers: { origin: '', 'x-pixel-token': '' },
    ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' },
    ...overrides,
  };
}

function makeFakeRes() {
  const res = {
    _status: 200, _body: null, _headers: {}, _ended: false,
    status(code) { this._status = code; return this; },
    json(body) { this._body = body; return this; },
    set(k, v) { this._headers[k] = v; return this; },
    end() { this._ended = true; return this; },
  };
  return res;
}

function pixelOpts(db) {
  return {
    pixelRateLimit: () => true,
    getStoreByDomain: (db2, domain) =>
      db2.prepare('SELECT slug,name,market,shopify_domain,feed_domain FROM stores WHERE shopify_domain = ?').get(domain) || null,
  };
}

// ════════════════════════════════════════════════════════════════════════════
// Bug 1: schema migration + pixel ingest
// ════════════════════════════════════════════════════════════════════════════

describe('Bug 1 — schema migration: old UNIQUE(store_slug, order_id) rebuilt', () => {
  it('ensureTrackingSchema removes the old table-level unique so two page_viewed rows with empty order_id both insert', () => {
    const db = makeOldDb();

    // Confirm old unique exists before migration
    const autoIdxBefore = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='tracking_pixel_events' AND name LIKE 'sqlite_autoindex_%'"
    ).get();
    assert.ok(autoIdxBefore, 'old autoindex must exist before migration');

    ensureTrackingSchema(db);

    // After migration: no autoindex (old constraint gone)
    const autoIdxAfter = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='tracking_pixel_events' AND name LIKE 'sqlite_autoindex_%'"
    ).get();
    assert.ok(!autoIdxAfter, 'autoindex must be gone after migration');

    // The partial unique indexes (checkout / order_id) must exist
    const ckIdx = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_pixel_events_checkout'"
    ).get();
    assert.ok(ckIdx, 'idx_pixel_events_checkout must exist after migration');

    const ordIdx = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_pixel_events_order'"
    ).get();
    assert.ok(ordIdx, 'idx_pixel_events_order must exist after migration');

    // Two page_viewed rows for the same store with empty order_id and different tokens
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, received_at, checkout_token)
       VALUES (?,?,?,?,?)`
    ).run('adler-house', '', '{}', now, 'page_viewed:client1');
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, received_at, checkout_token)
       VALUES (?,?,?,?,?)`
    ).run('adler-house', '', '{}', now, 'page_viewed:client2');

    const rows = db.prepare(`SELECT id FROM tracking_pixel_events WHERE store_slug='adler-house'`).all();
    assert.equal(rows.length, 2, 'both page_viewed rows must be stored');
  });

  it('after migration, same non-empty checkout_token still conflicts (partial unique preserved)', () => {
    const db = makeOldDb();
    ensureTrackingSchema(db);

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, received_at, checkout_token)
       VALUES (?,?,?,?,?)`
    ).run('adler-house', '', '{}', now, 'tok_same');

    assert.throws(
      () => db.prepare(
        `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, received_at, checkout_token)
         VALUES (?,?,?,?,?)`
      ).run('adler-house', '', '{}', now, 'tok_same'),
      /UNIQUE constraint failed/i,
      'duplicate non-empty checkout_token must still conflict',
    );
  });

  it('after migration, same non-empty order_id still conflicts (partial unique preserved)', () => {
    const db = makeOldDb();
    ensureTrackingSchema(db);

    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, received_at, checkout_token)
       VALUES (?,?,?,?,?)`
    ).run('adler-house', '999001', '{}', now, '');

    assert.throws(
      () => db.prepare(
        `INSERT INTO tracking_pixel_events (store_slug, order_id, click_ids_json, received_at, checkout_token)
         VALUES (?,?,?,?,?)`
      ).run('adler-house', '999001', '{}', now, ''),
      /UNIQUE constraint failed/i,
      'duplicate non-empty order_id must still conflict',
    );
  });

  it('ensureTrackingSchema is a no-op on a fresh DB (no old unique)', () => {
    const db = makeDb(); // fresh DB, no old unique
    // Should not throw and table must exist
    ensureTrackingSchema(db);
    const tbl = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tracking_pixel_events'").get();
    assert.ok(tbl);
  });
});

describe('Bug 1 — handlePixelPost: two clients both save (old-schema DB)', () => {
  it('first and second page_viewed clients both return 200 after migration', () => {
    const db = makeOldDb();
    ensureTrackingSchema(db);
    const opts = pixelOpts(db);

    const res1 = makeFakeRes();
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerhouse.myshopify.com',
      event: 'page_viewed',
      client_id: 'cli-aaa',
    }), res1, opts);
    assert.equal(res1._status, 200, `client1: ${res1._body?.error}`);

    const res2 = makeFakeRes();
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerhouse.myshopify.com',
      event: 'page_viewed',
      client_id: 'cli-bbb',
    }), res2, opts);
    assert.equal(res2._status, 200, `client2: ${res2._body?.error}`);

    const rows = db.prepare(`SELECT checkout_token FROM tracking_pixel_events WHERE store_slug='adler-house'`).all();
    assert.equal(rows.length, 2);
    assert.ok(rows.some(r => r.checkout_token === 'page_viewed:cli-aaa'));
    assert.ok(rows.some(r => r.checkout_token === 'page_viewed:cli-bbb'));
  });

  it('same client updating a row does not wipe a stored click_id', () => {
    const db = makeOldDb();
    ensureTrackingSchema(db);
    const opts = pixelOpts(db);

    // First post: has click_id
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerhouse.myshopify.com',
      event: 'page_viewed',
      client_id: 'cli-upd',
      click_id: 'ORIG_CLICK',
      click_id_type: 'gclid',
    }), makeFakeRes(), opts);

    // Second post: same client, no click_id — must not wipe
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerhouse.myshopify.com',
      event: 'page_viewed',
      client_id: 'cli-upd',
      click_id: '',
    }), makeFakeRes(), opts);

    const rows = db.prepare(`SELECT * FROM tracking_pixel_events WHERE store_slug='adler-house'`).all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].click_id, 'ORIG_CLICK', 'stored click_id must not be wiped');
  });
});

describe('Bug 1 — handlePixelPost: two clients both save (fresh DB)', () => {
  it('first and second page_viewed clients both return 200 on a DB with no old unique', () => {
    const db = makeDb();
    const opts = pixelOpts(db);

    const res1 = makeFakeRes();
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerhouse.myshopify.com',
      event: 'page_viewed',
      client_id: 'fresh-aaa',
    }), res1, opts);
    assert.equal(res1._status, 200, `client1 on fresh DB: ${res1._body?.error}`);

    const res2 = makeFakeRes();
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerhouse.myshopify.com',
      event: 'page_viewed',
      client_id: 'fresh-bbb',
    }), res2, opts);
    assert.equal(res2._status, 200, `client2 on fresh DB: ${res2._body?.error}`);

    const rows = db.prepare(`SELECT id FROM tracking_pixel_events WHERE store_slug='adler-house'`).all();
    assert.equal(rows.length, 2);
  });
});

describe('Bug 1 — handlePixelPost: unexpected DB error returns 204 not 500', () => {
  it('returns 204 (not 500) when insert fails with non-unique error', () => {
    const db = makeDb();
    const opts = pixelOpts(db);

    // Wrap db.prepare to throw an unexpected error on INSERT and return null on SELECT
    const realPrepare = db.prepare.bind(db);
    db.prepare = (sql) => {
      if (/INSERT INTO tracking_pixel_events/i.test(sql)) {
        return { run: () => { throw new Error('disk full'); } };
      }
      if (/SELECT \* FROM tracking_pixel_events WHERE store_slug.*checkout_token/i.test(sql)) {
        return { get: () => null };
      }
      if (/SELECT \* FROM tracking_pixel_events WHERE store_slug.*order_id/i.test(sql)) {
        return { get: () => null };
      }
      return realPrepare(sql);
    };

    const res = makeFakeRes();
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerhouse.myshopify.com',
      event: 'page_viewed',
      client_id: 'cli-err',
    }), res, opts);

    db.prepare = realPrepare; // restore
    assert.equal(res._status, 204, 'must return 204, not 500, on unexpected DB error');
    assert.equal(res._ended, true);
  });

  it('unknown shop still returns 404', () => {
    const db = makeDb();
    const res = makeFakeRes();
    handlePixelPost(db, makeFakeReq({ shop: 'nobody.myshopify.com', checkout_token: 'tok1' }),
      res, pixelOpts(db));
    assert.equal(res._status, 404);
  });

  it('raw email still returns 400', () => {
    const db = makeDb();
    const res = makeFakeRes();
    handlePixelPost(db, makeFakeReq({
      shop: 'adlerhouse.myshopify.com', checkout_token: 'tok1', email: 'bad@bad.com',
    }), res, pixelOpts(db));
    assert.equal(res._status, 400);
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Bug 2: conversion action ID extraction + config saves
// ════════════════════════════════════════════════════════════════════════════

describe('Bug 2 — extractConversionActionId', () => {
  it('extracts trailing id from resourceName', () => {
    const result = { results: [{ resourceName: 'customers/5957841942/conversionActions/7928684871' }] };
    assert.equal(extractConversionActionId(result), '7928684871');
  });

  it('extracts from snake_case resource_name', () => {
    const result = { results: [{ resource_name: 'customers/123/conversionActions/456' }] };
    assert.equal(extractConversionActionId(result), '456');
  });

  it('extracts from direct numeric .id field', () => {
    const result = { results: [{ id: 7928684871 }] };
    assert.equal(extractConversionActionId(result), '7928684871');
  });

  it('extracts from result-level id', () => {
    assert.equal(extractConversionActionId({ id: '999' }), '999');
  });

  it('returns empty string when no id or resourceName', () => {
    assert.equal(extractConversionActionId({ results: [{}] }), '');
    assert.equal(extractConversionActionId(null), '');
  });
});

describe('Bug 2 — applyConversionActionCreate saves id and ads_customer_id', () => {
  it('saves conversion_action_id from resourceName and ads_customer_id from ads_accounts fallback', () => {
    const db = makeDb();
    // ads_accounts has the customer_id; tracking_config is empty
    db.prepare(
      `INSERT INTO ads_accounts (store_slug,channel,customer_id,composio_connected_account_id,
        composio_user_id,composio_googleads_account,login_customer_id,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run('adler-house','google','5957841942','','','','',1,
      '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');

    const cfg = db.prepare('SELECT * FROM tracking_config WHERE store_slug=?').get('adler-house');
    const adsAccount = db.prepare('SELECT * FROM ads_accounts WHERE store_slug=? AND channel=?').get('adler-house','google');

    const fakeResult = { results: [{ resourceName: 'customers/5957841942/conversionActions/7928684871' }] };
    applyConversionActionCreate(db, 'adler-house', fakeResult, cfg, adsAccount);

    const updated = db.prepare('SELECT * FROM tracking_config WHERE store_slug=?').get('adler-house');
    assert.equal(updated.conversion_action_id, '7928684871');
    assert.ok(updated.conversion_action_created_at, 'created_at must be set');
    assert.equal(updated.ads_customer_id, '5957841942', 'ads_customer_id must be saved from accounts fallback');
  });

  it('does not overwrite an already-set ads_customer_id', () => {
    const db = makeDb();
    db.prepare(
      `INSERT INTO ads_accounts (store_slug,channel,customer_id,composio_connected_account_id,
        composio_user_id,composio_googleads_account,login_customer_id,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run('adler-house','google','NEW_ID','','','','',1,
      '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');

    // Config already has ads_customer_id set
    db.prepare(`UPDATE tracking_config SET ads_customer_id=? WHERE store_slug=?`)
      .run('EXISTING_ID', 'adler-house');

    const cfg = db.prepare('SELECT * FROM tracking_config WHERE store_slug=?').get('adler-house');
    const adsAccount = db.prepare('SELECT * FROM ads_accounts WHERE store_slug=? AND channel=?').get('adler-house','google');

    applyConversionActionCreate(db, 'adler-house',
      { results: [{ resourceName: 'customers/X/conversionActions/111' }] }, cfg, adsAccount);

    const updated = db.prepare('SELECT * FROM tracking_config WHERE store_slug=?').get('adler-house');
    assert.equal(updated.ads_customer_id, 'EXISTING_ID', 'must not overwrite pre-set ads_customer_id');
  });
});

describe('Bug 2 — applyDiscoveryAutoFill', () => {
  it('saves conversion_action_id from Purchase (Server) and fills empty ads_customer_id', () => {
    const db = makeDb();
    db.prepare(
      `INSERT INTO ads_accounts (store_slug,channel,customer_id,composio_connected_account_id,
        composio_user_id,composio_googleads_account,login_customer_id,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run('adler-house','google','9876543210','','','','',1,
      '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');

    const report = {
      checks: [{
        id: 'conversion_actions',
        actions: [{ name: 'Purchase (Server)', id: '7928684871', status: 'ENABLED' }],
      }],
    };
    applyDiscoveryAutoFill(db, 'adler-house', report);

    const updated = db.prepare('SELECT * FROM tracking_config WHERE store_slug=?').get('adler-house');
    assert.equal(updated.conversion_action_id, '7928684871');
    assert.equal(updated.ads_customer_id, '9876543210');
  });

  it('does not overwrite a pre-set conversion_action_id', () => {
    const db = makeDb();
    db.prepare(`UPDATE tracking_config SET conversion_action_id=? WHERE store_slug=?`)
      .run('PRESET_ID', 'adler-house');

    const report = {
      checks: [{
        id: 'conversion_actions',
        actions: [{ name: 'Purchase (Server)', id: '99999', status: 'ENABLED' }],
      }],
    };
    applyDiscoveryAutoFill(db, 'adler-house', report);

    const updated = db.prepare('SELECT * FROM tracking_config WHERE store_slug=?').get('adler-house');
    assert.equal(updated.conversion_action_id, 'PRESET_ID', 'pre-set id must not be overwritten');
  });

  it('fills ads_customer_id even when conversion_action_id is already set', () => {
    const db = makeDb();
    db.prepare(`UPDATE tracking_config SET conversion_action_id=? WHERE store_slug=?`)
      .run('123', 'adler-house');
    db.prepare(
      `INSERT INTO ads_accounts (store_slug,channel,customer_id,composio_connected_account_id,
        composio_user_id,composio_googleads_account,login_customer_id,enabled,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run('adler-house','google','5551234567','','','','',1,
      '2026-01-01T00:00:00Z','2026-01-01T00:00:00Z');

    applyDiscoveryAutoFill(db, 'adler-house', { checks: [] });

    const updated = db.prepare('SELECT * FROM tracking_config WHERE store_slug=?').get('adler-house');
    assert.equal(updated.conversion_action_id, '123', 'unchanged');
    assert.equal(updated.ads_customer_id, '5551234567', 'ads_customer_id must be filled from ads_accounts');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Bug 3: Composio deep error extraction
// ════════════════════════════════════════════════════════════════════════════

describe('Bug 3 — mcpExecuteTool surfaces nested Google error, not wrapper', () => {
  let origKey;
  before(() => { origKey = process.env.COMPOSIO_API_KEY; process.env.COMPOSIO_API_KEY = 'test-r54'; });
  after(() => { if (origKey == null) delete process.env.COMPOSIO_API_KEY; else process.env.COMPOSIO_API_KEY = origKey; });

  // Build a fake fetchImpl that returns a Composio multi-execute response
  // with the wrapper "1 out of 1 tool failed" and a nested USER_PERMISSION_DENIED.
  function makeFetch(innerError) {
    const payload = {
      successful: true,
      data: {
        error_count: 1,
        results: [{
          index: 0,
          tool_slug: 'GOOGLEADS_MUTATE_CONVERSION_ACTIONS',
          error: '1 out of 1 tool failed',
          response: { error: innerError, data: null },
        }],
      },
    };
    return async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
      }),
    });
  }

  it('throws an error that includes permission wording, not the wrapper message', async () => {
    const fetchImpl = makeFetch('USER_PERMISSION_DENIED: This user does not have permission to create conversion actions.');
    let thrown;
    try {
      await mcpExecuteTool('GOOGLEADS_MUTATE_CONVERSION_ACTIONS', { customer_id: '123' }, { fetchImpl });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown, 'must throw');
    assert.ok(
      /permission|access|admin|standard/i.test(thrown.message),
      `expected permission wording in: "${thrown.message}"`,
    );
    assert.ok(
      !/^1 out of 1 tool/i.test(thrown.message),
      `must not be just the wrapper: "${thrown.message}"`,
    );
  });

  it('error nested in response.data.message is surfaced', async () => {
    const payload = {
      successful: true,
      data: {
        error_count: 1,
        results: [{
          index: 0,
          tool_slug: 'GOOGLEADS_MUTATE_CONVERSION_ACTIONS',
          error: '1 out of 1 tool failed',
          response: { error: null, data: { message: 'USER_PERMISSION_DENIED: detail from data.message' } },
        }],
      },
    };
    const fetchImpl = async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({
        result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
      }),
    });
    let thrown;
    try {
      await mcpExecuteTool('GOOGLEADS_MUTATE_CONVERSION_ACTIONS', { customer_id: '123' }, { fetchImpl });
    } catch (err) { thrown = err; }
    assert.ok(thrown, 'must throw');
    assert.ok(
      /permission|access|admin|standard/i.test(thrown.message),
      `expected permission wording in: "${thrown.message}"`,
    );
  });

  it('non-permission errors propagate message text (not wrapper)', async () => {
    const fetchImpl = makeFetch('INVALID_ARGUMENT: conversion action already exists');
    let thrown;
    try {
      await mcpExecuteTool('GOOGLEADS_MUTATE_CONVERSION_ACTIONS', { customer_id: '123' }, { fetchImpl });
    } catch (err) { thrown = err; }
    assert.ok(thrown, 'must throw');
    // Should NOT be just the wrapper
    assert.ok(!/^1 out of 1 tool/i.test(thrown.message), `must not be wrapper: "${thrown.message}"`);
  });
});
