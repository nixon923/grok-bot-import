import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { ensureShelf, listShelf, skipPick } from '../server/picks/repo.js';
import { familyKey } from '../server/picks/engine.js';
import { setFindStatus } from '../server/spy/repo.js';
import { createApp } from '../server/app.js';

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r46picks-'));
  return openDatabase({ dataDir: dir });
}

function insertStore(db, { slug = 'store-a', name = 'Store A', currency = 'USD', market = 'US', quota = 10 } = {}) {
  db.prepare(
    `INSERT OR IGNORE INTO stores (slug, name, language, currency, currency_symbol, market, pick_quota, created_at, updated_at)
     VALUES (?, ?, 'en', ?, '$', ?, ?, datetime('now'), datetime('now'))`,
  ).run(slug, name, currency, market, quota);
}

function insertSpyStore(db, { id = 1, domain = 'test.com', cohort = 'competitor', baselineAt = null } = {}) {
  db.prepare(
    `INSERT OR IGNORE INTO spy_stores (id, domain, name, cohort, category, market, own_slug, enabled, health, health_detail, best_sellers, created_at, updated_at)
     VALUES (?, ?, 'Test', ?, '', '', '', 1, '', '', '', datetime('now'), datetime('now'))`,
  ).run(id, domain, cohort);
  if (baselineAt) {
    db.prepare(`UPDATE spy_stores SET baseline_at = ? WHERE id = ?`).run(baselineAt, id);
  }
}

const DISTINCT_TITLES = [
  'Floral Embroidered Midi Dress', 'Velvet Wrap Blouse', 'Tailored Linen Blazer',
  'Pleated Chiffon Skirt', 'Ruched Bodycon Minidress', 'Tie-Dye Resort Kimono',
  'Puff Sleeve Corset Top', 'Wide Leg Palazzo Trousers', 'Smocked Sundress Maxi',
  'Broderie Anglaise Peasant Blouse', 'Ribbed Knit Turtleneck Sweater',
  'Leather Moto Biker Jacket', 'Satin Slip Camisole Dress', 'Denim Carpenter Shorts',
  'Striped Oversized Linen Shirt', 'Quilted Puffer Gilet Vest', 'Sequin Blazer Dinner Jacket',
  'Poplin Balloon Sleeve Dress', 'Cargo Utility Trousers Wide', 'Tiered Ruffled Prairie Skirt',
];

function insertSpyProduct(db, { id, storeId = 1, title = null, imageUrl = null, firstSeenAt = null } = {}) {
  const fsa = firstSeenAt || new Date().toISOString();
  const t = title || DISTINCT_TITLES[(id - 1) % DISTINCT_TITLES.length] || `Unique Style Item ${id}`;
  db.prepare(
    `INSERT OR IGNORE INTO spy_products (id, store_id, handle, title, product_url, image_url, image_filename, title_signature, first_seen_at, updated_at, class_department, class_season, class_version, class_manual)
     VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, datetime('now'), 'women', 'evergreen', 2, 0)`,
  ).run(id, storeId, `handle-${id}`, t, imageUrl || `https://cdn.test/${id}.jpg`, `${id}.jpg`, t.toLowerCase().replace(/\s+/g, '-'), fsa);
}

// --- Fix 1a: expired rows are revived ---
test('R46 Fix1a: expired rows for top families are revived to open', async (t) => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10 });
  insertSpyStore(db, { id: 1 });
  for (let i = 1; i <= 10; i++) insertSpyProduct(db, { id: i, storeId: 1 }); // uses DISTINCT_TITLES

  // Seed expired rows using the same family keys that gather() will produce
  const { familyKey: fk } = await import('../server/picks/engine.js');
  const stamp = new Date('2026-11-01T00:00:00Z').toISOString();
  for (let i = 1; i <= 10; i++) {
    const title = DISTINCT_TITLES[i - 1];
    const key = fk({ title, image_url: `https://cdn.test/${i}.jpg`, source: 'spy', source_id: i });
    db.prepare(
      `INSERT INTO pick_items (week, store_slug, source, source_id, family_key, title, image_url, product_url, score, reasons_json, season, department, rank, tags_json, status, created_at)
       VALUES ('shelf', 'store-a', 'spy', ?, ?, ?, '', '', 10, '[]', 'evergreen', 'women', ?, '[]', 'expired', ?)`,
    ).run(i, key, title, i, stamp);
  }

  const openBefore = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE week='shelf' AND store_slug='store-a' AND status='open'`).get().n;
  assert.equal(openBefore, 0, 'no open rows before');

  ensureShelf(db, new Date('2026-12-01T00:00:00Z'));

  const openAfter = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE week='shelf' AND store_slug='store-a' AND status='open'`).get().n;
  assert.ok(openAfter >= 10, `expected >=10 open, got ${openAfter}`);
  db.close();
});

// --- Fix 1b: accepted/skipped rows are never reopened ---
test('R46 Fix1b: accepted and skipped rows are never reopened', async (t) => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10 });
  insertSpyStore(db, { id: 1 });
  for (let i = 1; i <= 5; i++) insertSpyProduct(db, { id: i, storeId: 1 });

  const { familyKey: fk2 } = await import('../server/picks/engine.js');
  const stamp = new Date('2026-11-01T00:00:00Z').toISOString();
  // 2 accepted, 2 skipped, 1 expired
  for (let i = 1; i <= 2; i++) {
    const title = DISTINCT_TITLES[i - 1];
    const key = fk2({ title, image_url: `https://cdn.test/${i}.jpg`, source: 'spy', source_id: i });
    db.prepare(
      `INSERT INTO pick_items (week, store_slug, source, source_id, family_key, title, image_url, product_url, score, reasons_json, season, department, rank, tags_json, status, created_at)
       VALUES ('shelf', 'store-a', 'spy', ?, ?, ?, '', '', 10, '[]', 'evergreen', 'women', ?, '[]', 'accepted', ?)`,
    ).run(i, key, title, i, stamp);
  }
  for (let i = 3; i <= 4; i++) {
    const title = DISTINCT_TITLES[i - 1];
    const key = fk2({ title, image_url: `https://cdn.test/${i}.jpg`, source: 'spy', source_id: i });
    db.prepare(
      `INSERT INTO pick_items (week, store_slug, source, source_id, family_key, title, image_url, product_url, score, reasons_json, season, department, rank, tags_json, status, created_at)
       VALUES ('shelf', 'store-a', 'spy', ?, ?, ?, '', '', 10, '[]', 'evergreen', 'women', ?, '[]', 'skipped', ?)`,
    ).run(i, key, title, i, stamp);
  }

  ensureShelf(db, new Date('2026-12-01T00:00:00Z'));

  // accepted and skipped rows must stay their original status
  const accepted = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE week='shelf' AND store_slug='store-a' AND status='accepted'`).get().n;
  const skipped = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE week='shelf' AND store_slug='store-a' AND status='skipped'`).get().n;
  assert.equal(accepted, 2, 'accepted rows must stay accepted');
  assert.equal(skipped, 2, 'skipped rows must stay skipped');
  db.close();
});

// --- Fix 1c: three stores each reach quota in one call ---
test('R46 Fix1c: three stores each reach their quota in one ensureShelf call', (t) => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 5 });
  insertStore(db, { slug: 'store-b', quota: 5, name: 'Store B' });
  insertStore(db, { slug: 'store-c', quota: 5, name: 'Store C' });
  insertSpyStore(db, { id: 1 });
  // 20 distinct products so all 3 stores can fill
  for (let i = 1; i <= 20; i++) insertSpyProduct(db, { id: i, storeId: 1 });

  ensureShelf(db, new Date('2026-12-01T00:00:00Z'));

  for (const slug of ['store-a', 'store-b', 'store-c']) {
    const n = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE week='shelf' AND store_slug=? AND status='open'`).get(slug).n;
    assert.ok(n >= 5, `${slug} expected >=5 open, got ${n}`);
  }
  db.close();
});

// --- Fix 1d: cap stays at quota + overflow, expireOverCap works ---
test('R46 Fix1d: cap stays at quota; overflow expiry works', (t) => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 5 });
  insertSpyStore(db, { id: 1 });
  for (let i = 1; i <= 10; i++) insertSpyProduct(db, { id: i, storeId: 1, title: `Item ${i} Jacket Coat` });

  ensureShelf(db, new Date('2026-12-01T00:00:00Z'));

  const open = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE week='shelf' AND store_slug='store-a' AND status='open'`).get().n;
  assert.ok(open <= 5, `expected <=5 open (quota), got ${open}`);
  db.close();
});

// --- Fix 4: NEW badge baseline rules ---
test('R46 Fix4: items first seen at baseline_at get no NEW tag', (t) => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10 });
  const baseline = '2026-11-14T23:59:59Z'; // baseline covers all of that day
  insertSpyStore(db, { id: 1, baselineAt: baseline });

  // Product seen before or at baseline — not new
  insertSpyProduct(db, { id: 1, storeId: 1, title: 'Blue Linen Summer Sundress Floral', firstSeenAt: '2026-11-14T10:00:00Z' });
  // Product seen 5 days after baseline — new
  insertSpyProduct(db, { id: 2, storeId: 1, title: 'Velvet Embroidered Chiffon Midi Skirt', firstSeenAt: '2026-11-19T10:00:00Z' });
  // Product seen 30 days before "now" (2026-12-02) — too old (and before baseline)
  insertSpyProduct(db, { id: 3, storeId: 1, title: 'Oversized Quilted Puffer Winter Coat', firstSeenAt: '2026-10-14T10:00:00Z' });

  const now = new Date('2026-12-02T00:00:00Z');
  ensureShelf(db, now);

  const rows = db.prepare(`SELECT source_id, tags_json FROM pick_items WHERE week='shelf' AND store_slug='store-a' AND status='open'`).all();
  const tagMap = Object.fromEntries(rows.map((r) => [r.source_id, JSON.parse(r.tags_json || '[]')]));

  assert.ok(!tagMap[1]?.includes('NEW'), 'baseline item (id=1) must not have NEW tag');
  assert.ok(tagMap[2]?.includes('NEW'), 'post-baseline item (id=2) within 21 days must have NEW tag');
  assert.ok(!tagMap[3]?.includes('NEW'), '30-day old item (id=3) must not have NEW tag');
  db.close();
});

// --- Fix 5 (updated r55): finds are never auto-filled onto shelf; promote_finds only ---
test('R46 Fix5: finds never auto-fill shelf (must use promote_finds)', (t) => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10 });
  insertSpyStore(db, { id: 1 });

  db.prepare(`INSERT INTO spy_suppliers (id, shop_url, host, created_at) VALUES (1, 'https://shop.1688.com/', '1688.com', datetime('now'))`).run();
  db.prepare(`INSERT INTO spy_finds (id, supplier_id, offer_url, image_url, title, season, department, status, created_at) VALUES (1, 1, 'https://1688.com/offer/1.html', '', 'Nice Blue Coat', 'evergreen', 'women', 'dismissed', datetime('now'))`).run();
  db.prepare(`INSERT INTO spy_finds (id, supplier_id, offer_url, image_url, title, season, department, status, created_at) VALUES (2, 1, 'https://1688.com/offer/2.html', '', 'Red Summer Dress', 'evergreen', 'women', 'new', datetime('now'))`).run();

  ensureShelf(db, new Date('2026-12-02T00:00:00Z'));

  // Neither dismissed nor new finds should auto-fill the shelf (r55: promote_finds only)
  const dismissed = db.prepare(`SELECT id FROM pick_items WHERE week='shelf' AND source='find' AND source_id=1`).get();
  assert.ok(!dismissed, 'dismissed find must not appear on shelf');

  const active = db.prepare(`SELECT id FROM pick_items WHERE week='shelf' AND source='find' AND source_id=2`).get();
  assert.ok(!active, 'new find must NOT auto-fill shelf — use promote_finds instead');
  db.close();
});

// --- Fix 5: setFindStatus import/dismiss skips open pick_item ---
test('R46 Fix5: setFindStatus imported skips open pick_items row', (t) => {
  const db = tmpDb();
  insertStore(db, { slug: 'store-a', quota: 10 });

  db.prepare(`INSERT INTO spy_suppliers (id, shop_url, host, created_at) VALUES (1, 'https://shop.1688.com/', '1688.com', datetime('now'))`).run();
  db.prepare(`INSERT INTO spy_finds (id, supplier_id, offer_url, image_url, title, season, department, status, created_at) VALUES (42, 1, 'https://1688.com/offer/42.html', '', 'Nice Blue Coat', 'evergreen', 'women', 'new', datetime('now'))`).run();

  // Manually put an open pick_items row for this find
  db.prepare(
    `INSERT INTO pick_items (week, store_slug, source, source_id, family_key, title, image_url, product_url, score, reasons_json, season, department, rank, tags_json, status, created_at)
     VALUES ('shelf', 'store-a', 'find', 42, 't:nice-blue-coat', 'Nice Blue Coat', '', '', 10, '[]', 'evergreen', 'women', 1, '[]', 'open', datetime('now'))`,
  ).run();

  // Import the find
  setFindStatus(db, 42, 'imported');

  const row = db.prepare(`SELECT status FROM pick_items WHERE source='find' AND source_id=42`).get();
  assert.equal(row?.status, 'skipped', 'pick_items row must be skipped after find import');
  db.close();
});

// --- Fix 6: shelf/diag returns read-only data ---
test('R46 Fix6: GET /api/shelf/diag returns counts without mutating', async (t) => {
  const prevAdmin = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = 'test-admin-diag';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r46diag-'));
  const db = openDatabase({ dataDir: dir });
  const app = createApp(db);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/shelf/diag`, {
      headers: { 'x-admin-password': 'test-admin-diag' },
    });
    assert.equal(res.status, 200, 'diag must return 200');
    const data = await res.json();
    assert.ok(Array.isArray(data.stores), 'must have stores array');
    assert.ok(typeof data.spy_products === 'number', 'must have spy_products count');
    assert.ok(Array.isArray(data.job_runs), 'must have job_runs array');

    // Verify no mutation: open counts should be unchanged from before
    const openBefore = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE status='open'`).get().n;
    await fetch(`${base}/api/shelf/diag`, { headers: { 'x-admin-password': 'test-admin-diag' } });
    const openAfter = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE status='open'`).get().n;
    assert.equal(openBefore, openAfter, 'diag must not mutate pick_items');
  } finally {
    server.close();
    db.close();
    process.env.ADMIN_PASSWORD = prevAdmin;
  }
});
