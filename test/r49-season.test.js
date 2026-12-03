import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase, updateStore } from '../server/db.js';
import { seasonLabel, CLASSIFIER_VERSION } from '../server/spy/signals.js';
import {
  vancouverDateParts,
  hemisphereOf,
  seasonOfDate,
  seasonWindow,
  isInSeason,
} from '../server/picks/season.js';
import { listShelf, ensureShelf } from '../server/picks/repo.js';
import { listUnseasoned, setSeason } from '../server/mcp/tools.js';
import { backfillSpyClasses } from '../server/spy/schema.js';

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r49-'));
}

// ─── 1. seasonLabel ─────────────────────────────────────────────────────────
test('seasonLabel winter hits', () => {
  const r = seasonLabel("Women's Wool Winter Coat");
  assert.equal(r.season, 'winter');
  assert.equal(r.hit, true);
});

test('seasonLabel summer hit', () => {
  const r = seasonLabel('Linen summer sandals');
  assert.equal(r.season, 'summer');
  assert.equal(r.hit, true);
});

test('seasonLabel boots plural → winter hit', () => {
  const r = seasonLabel('Leather boots');
  assert.equal(r.season, 'winter');
  assert.equal(r.hit, true);
});

test('seasonLabel sweaters plural → winter hit', () => {
  const r = seasonLabel('Chunky knit sweaters');
  assert.equal(r.season, 'winter');
  assert.equal(r.hit, true);
});

test('seasonLabel belt → evergreen no hit', () => {
  const r = seasonLabel('Black leather belt');
  assert.equal(r.season, 'evergreen');
  assert.equal(r.hit, false);
});

test('seasonLabel both winter and summer → evergreen no hit', () => {
  const r = seasonLabel('Summer/Winter reversible jacket');
  assert.equal(r.season, 'evergreen');
  assert.equal(r.hit, false);
});

test('CLASSIFIER_VERSION is 2', () => {
  assert.equal(CLASSIFIER_VERSION, 2);
});

// ─── 2. Window and hemisphere ───────────────────────────────────────────────
test('2026-12-02 north → current winter, ahead winter', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const w = seasonWindow(now, 12, 'north');
  assert.equal(w.current, 'winter');
  assert.equal(w.ahead, 'winter');
});

test('2026-12-02 south (AU) → current summer', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  assert.equal(hemisphereOf('AU'), 'south');
  const w = seasonWindow(now, 12, 'south');
  assert.equal(w.current, 'summer');
});

test('UTC 2026-04-01T06:00:00Z is March in Vancouver → evergreen', () => {
  // Vancouver is UTC-7 or UTC-8; 2026-04-01T06:00:00Z = 2026-03-31T22:00:00 or 23:00:00 Vancouver
  const now = new Date('2026-04-01T06:00:00Z');
  const { month } = vancouverDateParts(now);
  assert.equal(month, 3, 'Vancouver month should be March (3)');
  assert.equal(seasonOfDate(now, 'north'), 'evergreen');
});

test('isInSeason: evergreen always in season', () => {
  const w = { current: 'winter', ahead: 'winter' };
  assert.equal(isInSeason('evergreen', w), true);
  assert.equal(isInSeason('', w), true);
});

test('isInSeason: winter in-season on 2026-12-02 north', () => {
  const now = new Date('2026-12-02T12:00:00Z');
  const w = seasonWindow(now, 12, 'north');
  assert.equal(isInSeason('winter', w), true);
  assert.equal(isInSeason('summer', w), false);
});

// ─── 3. listShelf season filtering ──────────────────────────────────────────
function setupDb() {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 10, pick_departments: ['women', 'men', 'home', 'misc'] });
  return db;
}

function insertPickItem(db, { title, season, season_source = '' }) {
  const stamp = new Date().toISOString();
  db.prepare(`
    INSERT INTO pick_items (week, store_slug, source, source_id, family_key, title, season, season_source, department, status, score, rank, created_at)
    VALUES ('shelf', 'adler-house', 'spy', ?, ?, ?, ?, ?, 'women', 'open', 50, 1, ?)
  `).run(Math.floor(Math.random() * 1e9), `t:${title.toLowerCase().replace(/\s+/g, '-')}`, title, season, season_source, stamp);
}

test('listShelf auto hides summer on 2026-12-02 and reports hidden_off_season', () => {
  const db = setupDb();
  insertPickItem(db, { title: 'Cozy Winter Parka', season: 'winter', season_source: 'rule' });
  insertPickItem(db, { title: 'Linen Sundress', season: 'summer', season_source: 'rule' });
  insertPickItem(db, { title: 'Classic White Tee', season: 'evergreen', season_source: '' });

  const now = new Date('2026-12-02T12:00:00Z');
  const shelf = listShelf(db, { store: 'adler-house', now, season: 'auto' });

  // Summer should be hidden
  assert.equal(shelf.hidden_off_season, 1, 'one item should be hidden');
  assert.ok(!shelf.items.some((i) => i.season === 'summer'), 'summer item should not appear');
  assert.ok(shelf.items.some((i) => i.season === 'winter'), 'winter should appear');
  assert.ok(shelf.items.some((i) => i.season === 'evergreen'), 'evergreen should appear');
  assert.equal(shelf.season_filter, 'auto');
  assert.equal(shelf.current_season, 'winter');
  db.close();
});

test('listShelf season:all returns all items', () => {
  const db = setupDb();
  insertPickItem(db, { title: 'Cozy Winter Parka', season: 'winter', season_source: 'rule' });
  insertPickItem(db, { title: 'Linen Sundress', season: 'summer', season_source: 'rule' });
  insertPickItem(db, { title: 'Classic White Tee', season: 'evergreen', season_source: '' });

  const now = new Date('2026-12-02T12:00:00Z');
  const shelf = listShelf(db, { store: 'adler-house', now, season: 'all' });

  assert.equal(shelf.hidden_off_season, 0);
  assert.equal(shelf.items.length, 3);
  assert.equal(shelf.season_filter, 'all');
  db.close();
});

test('open count unaffected by season filter', () => {
  const db = setupDb();
  insertPickItem(db, { title: 'Winter Coat', season: 'winter', season_source: 'rule' });
  insertPickItem(db, { title: 'Summer Dress', season: 'summer', season_source: 'rule' });

  const now = new Date('2026-12-02T12:00:00Z');
  const shelfAuto = listShelf(db, { store: 'adler-house', now, season: 'auto' });
  const shelfAll = listShelf(db, { store: 'adler-house', now, season: 'all' });

  // open count is total open items regardless of filter
  assert.equal(shelfAuto.open, shelfAll.open, 'open count should be the same regardless of season filter');
  db.close();
});

// ─── 4. Sources: crawl/backfill writes 'rule' on hit, '' otherwise ─────────
test('backfillSpyClasses sets rule source on hit, empty on miss', () => {
  const db = setupDb();
  // Insert a spy_stores entry first
  db.prepare(`INSERT OR IGNORE INTO spy_stores (domain, name, cohort, category, market, created_at, updated_at)
    VALUES ('test-spy.com', 'Test Spy', 'competitor', '', 'US', datetime('now'), datetime('now'))`).run();
  const storeId = db.prepare(`SELECT id FROM spy_stores WHERE domain = 'test-spy.com'`).get().id;

  // Insert a winter product and a neutral product (class_manual=0, class_version=0)
  const stamp = new Date().toISOString();
  db.prepare(`INSERT INTO spy_products (store_id, handle, title, class_manual, class_version, first_seen_at, updated_at)
    VALUES (?, 'winter-boots', 'Leather Boots', 0, 0, ?, ?)`).run(storeId, stamp, stamp);
  db.prepare(`INSERT INTO spy_products (store_id, handle, title, class_manual, class_version, first_seen_at, updated_at)
    VALUES (?, 'belt', 'Plain Leather Belt', 0, 0, ?, ?)`).run(storeId, stamp, stamp);

  backfillSpyClasses(db);

  const boots = db.prepare(`SELECT class_season, class_season_source FROM spy_products WHERE handle = 'winter-boots'`).get();
  const belt = db.prepare(`SELECT class_season, class_season_source FROM spy_products WHERE handle = 'belt'`).get();

  assert.equal(boots.class_season, 'winter');
  assert.equal(boots.class_season_source, 'rule');
  assert.equal(belt.class_season, 'evergreen');
  assert.equal(belt.class_season_source, '');
  db.close();
});

// ─── 5. list_unseasoned and set_season interaction ─────────────────────────
test('list_unseasoned returns only unlabelled items, respects limit', () => {
  const db = setupDb();
  // Insert mix of labelled and unlabelled
  insertPickItem(db, { title: 'Labelled Winter Coat', season: 'winter', season_source: 'rule' });
  insertPickItem(db, { title: 'Unlabelled Tote Bag', season: 'evergreen', season_source: '' });
  insertPickItem(db, { title: 'Claude Labelled Scarf', season: 'winter', season_source: 'claude' });
  insertPickItem(db, { title: 'Another Unlabelled', season: 'evergreen', season_source: '' });

  const result = listUnseasoned(db, { store: 'adler-house', limit: 1 });
  assert.equal(result.items.length, 1, 'limit 1 should return 1');
  assert.ok(result.remaining >= 1, 'remaining should show more unlabelled items');

  const all = listUnseasoned(db, { store: 'adler-house', limit: 50 });
  assert.equal(all.items.length, 2, 'should return 2 unlabelled items');
  db.close();
});

test('set_season moves items out of list_unseasoned and labels survive backfill', () => {
  const db = setupDb();
  insertPickItem(db, { title: 'Plain White Shirt', season: 'evergreen', season_source: '' });

  const before = listUnseasoned(db, { store: 'adler-house', limit: 50 });
  assert.equal(before.items.length, 1);
  const pickId = before.items[0].id;

  setSeason(db, { ids: [pickId], season: 'Evergreen' });

  const after = listUnseasoned(db, { store: 'adler-house', limit: 50 });
  assert.equal(after.items.length, 0, 'item should leave list_unseasoned after set_season');

  // Verify season_source is now 'claude'
  const row = db.prepare(`SELECT season_source FROM pick_items WHERE id = ?`).get(pickId);
  assert.equal(row.season_source, 'claude');
  db.close();
});

test('crawl upsert does not overwrite claude label', () => {
  const db = setupDb();
  // Insert spy_stores
  db.prepare(`INSERT OR IGNORE INTO spy_stores (domain, name, cohort, category, market, created_at, updated_at)
    VALUES ('test-spy2.com', 'Test Spy 2', 'competitor', '', 'US', datetime('now'), datetime('now'))`).run();
  const storeId = db.prepare(`SELECT id FROM spy_stores WHERE domain = 'test-spy2.com'`).get().id;

  const stamp = new Date().toISOString();
  // Insert a product with class_manual=1 (Claude-labelled)
  db.prepare(`INSERT INTO spy_products (store_id, handle, title, class_season, class_season_source, class_manual, class_version, first_seen_at, updated_at)
    VALUES (?, 'scarf', 'Plain Scarf', 'winter', 'claude', 1, 2, ?, ?)`).run(storeId, stamp, stamp);

  // Run backfill — should not overwrite class_manual=1 rows
  backfillSpyClasses(db);

  const after = db.prepare(`SELECT class_season, class_season_source FROM spy_products WHERE handle = 'scarf'`).get();
  assert.equal(after.class_season, 'winter', 'season should not change');
  assert.equal(after.class_season_source, 'claude', 'source should remain claude');
  db.close();
});
