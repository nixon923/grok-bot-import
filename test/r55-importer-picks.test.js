/**
 * r55-importer-picks.test.js
 * Tests for r55: custom shoe sizes, shelf daily_new cap, finds off gather, promote_finds.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { ensureShelf, promoteFinds, storeProfiles } from '../server/picks/repo.js';
import { createApp } from '../server/app.js';
import { getSetting } from '../server/db.js';

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r55-'));
  return openDatabase({ dataDir: dir });
}

function insertStore(db, { slug = 'store-a', name = 'Store A', quota = 10, pick_daily_new = 30, pick_finds_max = 5 } = {}) {
  db.prepare(
    `INSERT OR IGNORE INTO stores (slug, name, language, currency, currency_symbol, market, pick_quota, created_at, updated_at)
     VALUES (?, ?, 'en', 'USD', '$', 'US', ?, datetime('now'), datetime('now'))`,
  ).run(slug, name, quota);
  // Set pick_daily_new and pick_finds_max
  db.prepare(`UPDATE stores SET pick_daily_new = ?, pick_finds_max = ? WHERE slug = ?`).run(pick_daily_new, pick_finds_max, slug);
}

function insertSpyStore(db, { id = 1, domain = 'comp.com', cohort = 'competitor' } = {}) {
  db.prepare(
    `INSERT OR IGNORE INTO spy_stores (id, domain, name, cohort, category, market, own_slug, enabled, health, health_detail, best_sellers, created_at, updated_at)
     VALUES (?, ?, 'Comp', ?, '', '', '', 1, '', '', '', datetime('now'), datetime('now'))`,
  ).run(id, domain, cohort);
}

function insertSpyProduct(db, { id, storeId = 1, title = null } = {}) {
  const t = title || `Product ${id}`;
  db.prepare(
    `INSERT OR IGNORE INTO spy_products (id, store_id, handle, title, product_url, image_url, image_filename, title_signature, first_seen_at, updated_at, class_department, class_season, class_version, class_manual)
     VALUES (?, ?, ?, ?, '', ?, ?, ?, datetime('now'), datetime('now'), 'women', 'evergreen', 2, 0)`,
  ).run(id, storeId, `h-${id}`, t, `https://cdn.test/${id}.jpg`, `${id}.jpg`, t.toLowerCase().replace(/\s+/g, '-'));
}

function insertFind(db, { id, supplierId = 1, title = 'Red Jacket', status = 'new', offerUrl = null } = {}) {
  db.prepare(
    `INSERT OR IGNORE INTO spy_suppliers (id, shop_url, host, created_at) VALUES (?, 'https://1688.com/', '1688.com', datetime('now'))`,
  ).run(supplierId);
  db.prepare(
    `INSERT OR IGNORE INTO spy_finds (id, supplier_id, offer_url, image_url, title, season, department, status, created_at)
     VALUES (?, ?, ?, '', ?, 'evergreen', 'women', ?, datetime('now'))`,
  ).run(id, supplierId, offerUrl || `https://1688.com/offer/${id}.html`, title, status);
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// ─── Job 3: daily_new cap ──────────────────────────────────────────────────────

test('r55: pick_daily_new=0 means no cap — fills normally', () => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 5, pick_daily_new: 0 });
  insertSpyStore(db, { id: 1 });
  for (let i = 1; i <= 10; i++) insertSpyProduct(db, { id: i });

  ensureShelf(db, new Date('2026-12-04T12:00:00Z'));

  const open = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE week='shelf' AND store_slug='store-a' AND status='open'`).get().n;
  assert.ok(open > 0, 'shelf should have items when daily_new=0 (no cap)');
  db.close();
});

test('r55: pick_daily_new=1 — only one item added per day', () => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10, pick_daily_new: 1 });
  insertSpyStore(db, { id: 1 });
  for (let i = 1; i <= 10; i++) insertSpyProduct(db, { id: i });

  const now = new Date('2026-12-04T12:00:00Z');
  ensureShelf(db, now);

  const open = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE week='shelf' AND store_slug='store-a' AND status='open'`).get().n;
  assert.equal(open, 1, 'only 1 item should be added when daily_new=1');
  db.close();
});

test('r55: second ensureShelf call same day does not add more when daily_new=1', () => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10, pick_daily_new: 1 });
  insertSpyStore(db, { id: 1 });
  for (let i = 1; i <= 10; i++) insertSpyProduct(db, { id: i });

  const now = new Date('2026-12-04T12:00:00Z');
  ensureShelf(db, now);
  ensureShelf(db, now); // second call same day

  const open = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE week='shelf' AND store_slug='store-a' AND status='open'`).get().n;
  assert.equal(open, 1, 'second ensureShelf on same day must not add more when daily_new=1');
  db.close();
});

// ─── Job 4: finds not in gather ───────────────────────────────────────────────

test('r55: new find does NOT auto-fill shelf — only spy products fill', () => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10 });
  insertSpyStore(db, { id: 1 });
  insertFind(db, { id: 1 });
  // No spy products

  ensureShelf(db, new Date('2026-12-04T00:00:00Z'));

  const findOnShelf = db.prepare(`SELECT id FROM pick_items WHERE week='shelf' AND source='find' AND source_id=1`).get();
  assert.ok(!findOnShelf, 'find must NOT auto-fill shelf — use promote_finds');
  db.close();
});

// ─── Job 4: promote_finds ─────────────────────────────────────────────────────

test('r55: promote_finds adds find to shelf with 1688 FIND tag', () => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10, pick_finds_max: 5 });
  insertFind(db, { id: 42 });

  const result = promoteFinds(db, { store: 'store-a', find_ids: [42] });
  assert.deepEqual(result.promoted, [42]);
  assert.equal(result.errors.length, 0);

  const row = db.prepare(`SELECT * FROM pick_items WHERE week='shelf' AND source='find' AND source_id=42`).get();
  assert.ok(row, 'promoted find should be in pick_items');
  assert.equal(row.status, 'open');
  const tags = JSON.parse(row.tags_json || '[]');
  assert.ok(tags.includes('1688 FIND'), 'promoted find should have 1688 FIND tag');
  db.close();
});

test('r55: promote_finds respects pick_finds_max', () => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10, pick_finds_max: 2 });
  for (let i = 1; i <= 5; i++) insertFind(db, { id: i, offerUrl: `https://1688.com/offer/${i}.html` });

  const result = promoteFinds(db, { store: 'store-a', find_ids: [1, 2, 3, 4, 5] });
  assert.equal(result.promoted.length, 2, 'only finds_max=2 items should be promoted');
  assert.equal(result.finds_open, 2);
  db.close();
});

test('r55: promote_finds throws when finds_max already reached', () => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10, pick_finds_max: 1 });
  insertFind(db, { id: 10, offerUrl: 'https://1688.com/offer/10.html' });
  insertFind(db, { id: 11, offerUrl: 'https://1688.com/offer/11.html' });

  promoteFinds(db, { store: 'store-a', find_ids: [10] }); // fills max
  assert.throws(
    () => promoteFinds(db, { store: 'store-a', find_ids: [11] }),
    /finds_max/,
    'should throw finds_max error when already at cap',
  );
  db.close();
});

test('r55: promote_finds skips dismissed finds', () => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10, pick_finds_max: 5 });
  insertFind(db, { id: 99, status: 'dismissed' });

  const result = promoteFinds(db, { store: 'store-a', find_ids: [99] });
  assert.equal(result.promoted.length, 0, 'dismissed find should not be promoted');
  assert.equal(result.errors.length, 1);
  db.close();
});

// ─── Job 4: bot /spy/finds auto-create supplier ────────────────────────────────

test('r55: bot POST /spy/finds auto-creates supplier — 201', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r55-bot-'));
  const db = openDatabase({ dataDir: dir });
  const app = createApp(db);
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = getSetting(db, 'bot_api_key');
  try {
    const r = await fetch(`${base}/bot/v1/spy/finds`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        offer_url: 'https://detail.1688.com/offer/123.html',
        supplier_ref: 'newshop.1688.com',
        title: 'Blue Coat',
        price_cny: 50,
      }),
    });
    assert.equal(r.status, 201);
    const body = await r.json();
    assert.ok(body.finds?.length > 0, 'find created');
    assert.equal(body.added, 1);

    // Supplier should now exist
    const sup = db.prepare(`SELECT id FROM spy_suppliers WHERE host = 'newshop.1688.com'`).get();
    assert.ok(sup, 'supplier auto-created');
  } finally {
    server.close();
    db.close();
  }
});

test('r55: bot POST /spy/finds accepts top-level array', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r55-arr-'));
  const db = openDatabase({ dataDir: dir });
  const app = createApp(db);
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = getSetting(db, 'bot_api_key');
  try {
    // First save a supplier
    db.prepare(`INSERT OR IGNORE INTO spy_suppliers (id, shop_url, host, created_at) VALUES (1, 'https://arr.1688.com/', 'arr.1688.com', datetime('now'))`).run();
    const r = await fetch(`${base}/bot/v1/spy/finds`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify([
        { offer_url: 'https://arr.1688.com/offer/1.html', supplier_ref: 'arr.1688.com', title: 'Red Blouse' },
        { offer_url: 'https://arr.1688.com/offer/2.html', supplier_ref: 'arr.1688.com', title: 'Blue Skirt' },
      ]),
    });
    assert.equal(r.status, 201);
    const body = await r.json();
    assert.equal(body.added, 2, 'both finds created');
  } finally {
    server.close();
    db.close();
  }
});

// ─── Job 4: POST /api/shelf/promote-finds route ────────────────────────────────

test('r55: POST /api/shelf/promote-finds — 200 with promoted list', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r55-pf-'));
  const db = openDatabase({ dataDir: dir });
  const prevAdmin = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = 'test-admin';
  const app = createApp(db);
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    db.prepare(`INSERT OR IGNORE INTO spy_suppliers (id, shop_url, host, created_at) VALUES (1, 'https://pf.1688.com/', 'pf.1688.com', datetime('now'))`).run();
    db.prepare(`INSERT OR IGNORE INTO spy_finds (id, supplier_id, offer_url, image_url, title, season, department, status, created_at) VALUES (1, 1, 'https://pf.1688.com/offer/1.html', '', 'Green Coat', 'evergreen', 'women', 'new', datetime('now'))`).run();
    const r = await fetch(`${base}/api/shelf/promote-finds`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-admin-password': 'test-admin' },
      body: JSON.stringify({ store: 'adler-house', find_ids: [1] }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.deepEqual(body.promoted, [1]);
  } finally {
    process.env.ADMIN_PASSWORD = prevAdmin;
    server.close();
    db.close();
  }
});

// ─── storeProfiles includes daily_new and finds_max ───────────────────────────

test('r55: storeProfiles includes daily_new and finds_max', () => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', pick_daily_new: 15, pick_finds_max: 3 });
  const profiles = storeProfiles(db);
  const p = profiles.find((pp) => pp.slug === 'store-a');
  assert.ok(p, 'profile found');
  assert.equal(p.daily_new, 15);
  assert.equal(p.finds_max, 3);
  db.close();
});
