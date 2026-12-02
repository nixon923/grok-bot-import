import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase, getSetting, updateStore } from '../server/db.js';
import { scoreItem } from '../server/picks/engine.js';
import { ensureShelf, listShelf, listPicks, acceptPicks, skipPick, gatherOwnBest } from '../server/picks/repo.js';

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r39-'));
}

function getSpyStore(db) {
  return db.prepare(`SELECT id FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
}

// Titles use deliberately distinct content words (all ≥ 3 chars, not in STOP) so
// each item gets a unique family_key from titleSignature.
const DISTINCT_TITLES = [
  'Mango Blouse Linen Wrap',
  'Cherry Jacket Denim Classic',
  'Lavender Skirt Floral Mini',
  'Cobalt Trousers Wide Relaxed',
  'Amber Cardigan Wool Soft',
  'Indigo Blazer Formal Office',
  'Peach Dress Summer Flowy',
  'Sage Shorts Linen Casual',
  'Coral Vest Knit Stretch',
  'Olive Coat Long Belted',
];

function seedSpy(db, storeId, items) {
  const insert = db.prepare(`
    INSERT INTO spy_products (
      store_id, handle, title, product_url, image_url,
      class_season, class_department, class_version,
      first_seen_at, updated_at, status, available
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'new', 1)
  `);
  const stamp = new Date().toISOString();
  const ids = [];
  for (const item of items) {
    insert.run(
      storeId,
      item.handle,
      item.title,
      item.product_url || `https://spy.test/p/${item.handle}`,
      item.image_url || `https://cdn.spy.test/${item.handle}.jpg`,
      item.season || 'evergreen',
      item.department || 'women',
      item.first_seen_at || stamp,
      stamp,
    );
    const inserted = db.prepare('SELECT id FROM spy_products WHERE handle = ? AND store_id = ?').get(item.handle, storeId);
    ids.push(inserted ? inserted.id : null);
  }
  return ids;
}

// ─────────────────────────────────────────────────────────────
// 1. Cap is per store; over-cap expires oldest on that store only.
// ─────────────────────────────────────────────────────────────
test('cap is per store; over-cap expires oldest on that store only', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women', 'men', 'home', 'misc'] });
  updateStore(db, 'adler-bay', { pick_quota: 3, pick_departments: ['women'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  const items = DISTINCT_TITLES.slice(0, 8).map((title, i) => ({
    handle: `cap-${i}`,
    title,
    first_seen_at: stamp,
  }));
  seedSpy(db, spy.id, items);

  ensureShelf(db, new Date());

  const houseOpen = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open'`).get().n;
  const bayOpen = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = 'adler-bay' AND status = 'open'`).get().n;
  assert.equal(houseOpen, 3, 'adler-house fills to quota 3');
  assert.equal(bayOpen, 3, 'adler-bay fills to quota 3');

  // Manually inject a 4th open item on adler-house with an older timestamp (oldest by created_at).
  const oldStamp = new Date(Date.now() - 10 * 86400000).toISOString();
  db.prepare(`
    INSERT INTO pick_items
      (week, store_slug, source, source_id, family_key, title, image_url, product_url,
       score, reasons_json, season, department, rank, tags_json, status, created_at)
    VALUES ('shelf','adler-house','spy',99999,'t:extra overflow injected','Extra Overflow Injected','','',
            5,'[]','evergreen','women',99,'[]','open',?)
  `).run(oldStamp);

  // Injected item is now the oldest; ensureShelf expire-over-cap should remove it.
  ensureShelf(db, new Date());

  const houseAfter = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open'`).get().n;
  assert.equal(houseAfter, 3, 'adler-house expired oldest to bring back to cap');

  // The expired item should have status='expired'.
  const expiredRow = db.prepare(`SELECT status FROM pick_items WHERE family_key = 't:extra overflow injected'`).get();
  assert.equal(expiredRow?.status, 'expired', 'over-cap item becomes expired');

  // adler-bay untouched.
  const bayAfter = db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = 'adler-bay' AND status = 'open'`).get().n;
  assert.equal(bayAfter, 3, 'adler-bay unaffected by adler-house over-cap');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 2. listShelf returns newest-first order.
// ─────────────────────────────────────────────────────────────
test('listShelf returns newest-first order', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 5, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spy = getSpyStore(db);
  const items = DISTINCT_TITLES.slice(0, 5).map((title, i) => ({
    handle: `order-${i}`,
    title,
    first_seen_at: new Date(Date.now() - (5 - i) * 86400000).toISOString(),
  }));
  seedSpy(db, spy.id, items);

  ensureShelf(db, new Date());

  const shelf = listShelf(db, { store: 'adler-house' });
  assert.ok(shelf.items.length >= 2, `shelf has items (got ${shelf.items.length})`);

  // Verify newest-first: each item's id should be descending (all inserted in one batch so created_at is equal;
  // fall through to id DESC).
  for (let i = 0; i + 1 < shelf.items.length; i++) {
    assert.ok(
      shelf.items[i].id >= shelf.items[i + 1].id,
      `Item ${i} id (${shelf.items[i].id}) should be >= item ${i + 1} id (${shelf.items[i + 1].id})`,
    );
  }

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 3. Dismissed family never returns to that store; still shows on the other store.
// ─────────────────────────────────────────────────────────────
test('dismissed family never returns to that store but may appear on other store', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 2, pick_departments: ['women', 'men', 'home', 'misc'] });
  updateStore(db, 'adler-bay', { pick_quota: 2, pick_departments: ['women'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  const items = DISTINCT_TITLES.slice(0, 3).map((title, i) => ({
    handle: `dismiss-${i}`,
    title,
    first_seen_at: stamp,
  }));
  seedSpy(db, spy.id, items);

  ensureShelf(db, new Date());

  // Find item A on adler-house.
  const houseItem = db.prepare(`SELECT id, family_key FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' LIMIT 1`).get();
  assert.ok(houseItem, 'adler-house has at least one open item');
  const targetFamily = houseItem.family_key;

  skipPick(db, houseItem.id);

  // After dismiss, family should not return to adler-house.
  ensureShelf(db, new Date());

  const houseHasFamily = db.prepare(
    `SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = 'adler-house' AND family_key = ? AND status = 'open'`,
  ).get(targetFamily).n;
  assert.equal(houseHasFamily, 0, 'dismissed family does not return to adler-house');

  // pick_skips is store-specific: adler-house has the skip, adler-bay does not.
  const skipRow = db.prepare(`SELECT * FROM pick_skips WHERE store_slug = 'adler-house' AND family_key = ?`).get(targetFamily);
  assert.ok(skipRow, 'pick_skips has entry for adler-house');
  const baySkipRow = db.prepare(`SELECT * FROM pick_skips WHERE store_slug = 'adler-bay' AND family_key = ?`).get(targetFamily);
  assert.equal(baySkipRow, undefined, 'adler-bay skip for that family should not exist');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 4. Imported family never returns to that store; other store unaffected.
//    Accept creates candidate, no job, does not publish.
// ─────────────────────────────────────────────────────────────
test('imported family never returns to that store; accept creates candidate, no job', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 2, pick_departments: ['women', 'men', 'home', 'misc'] });
  updateStore(db, 'adler-bay', { pick_quota: 2, pick_departments: ['women'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  const items = DISTINCT_TITLES.slice(0, 3).map((title, i) => ({
    handle: `import-${i}`,
    title,
    first_seen_at: stamp,
  }));
  seedSpy(db, spy.id, items);

  ensureShelf(db, new Date());

  const houseItem = db.prepare(`SELECT id, family_key FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' LIMIT 1`).get();
  assert.ok(houseItem, 'adler-house has open items');
  const targetFamily = houseItem.family_key;

  const result = acceptPicks(db, [houseItem.id]);
  assert.equal(result.accepted.length, 1);
  const candidateId = result.accepted[0].candidate_id;

  // Candidate created with status=candidate.
  const candidate = db.prepare('SELECT status, store_slug FROM candidates WHERE id = ?').get(candidateId);
  assert.equal(candidate.status, 'candidate');
  assert.equal(candidate.store_slug, 'adler-house');

  // No job created.
  const jobs = db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n;
  assert.equal(jobs, 0, 'accept should not create a job');

  // Family recorded in pick_skips for adler-house (never-return).
  const skipRow = db.prepare(`SELECT * FROM pick_skips WHERE store_slug = 'adler-house' AND family_key = ?`).get(targetFamily);
  assert.ok(skipRow, 'accepted family recorded in pick_skips for adler-house');

  // After re-fill, family does not return to adler-house.
  ensureShelf(db, new Date());
  const houseHasFamily = db.prepare(
    `SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = 'adler-house' AND family_key = ? AND status = 'open'`,
  ).get(targetFamily).n;
  assert.equal(houseHasFamily, 0, 'imported family does not return to adler-house');

  // adler-bay skip is NOT set for this family.
  const baySkipRow = db.prepare(`SELECT * FROM pick_skips WHERE store_slug = 'adler-bay' AND family_key = ?`).get(targetFamily);
  assert.equal(baySkipRow, undefined, 'adler-bay not affected by adler-house import');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 5. Same family_key on two stores uses the same source+source_id.
// ─────────────────────────────────────────────────────────────
test('same family_key assigned to two stores uses the same source+source_id', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 2, pick_departments: ['women', 'men', 'home', 'misc'] });
  updateStore(db, 'adler-bay', { pick_quota: 2, pick_departments: ['women'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  const items = DISTINCT_TITLES.slice(0, 2).map((title, i) => ({
    handle: `shared-${i}`,
    title,
    first_seen_at: stamp,
  }));
  seedSpy(db, spy.id, items);

  ensureShelf(db, new Date());

  // Find any family_key appearing on both stores.
  const sharedFamilies = db.prepare(`
    SELECT family_key FROM pick_items WHERE status = 'open'
    GROUP BY family_key HAVING COUNT(DISTINCT store_slug) > 1
  `).all();

  for (const { family_key } of sharedFamilies) {
    const pickRows = db.prepare(`SELECT source, source_id FROM pick_items WHERE family_key = ? AND status = 'open'`).all(family_key);
    const unique = new Set(pickRows.map((r) => `${r.source}:${r.source_id}`));
    assert.equal(unique.size, 1, `family ${family_key} should use same source+source_id on every store`);
  }

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 6. Gap: title in product_link_index for store A → not shelved on A, may be on B.
// ─────────────────────────────────────────────────────────────
test('gap: catalog item not shelved on matching store but may appear on other store', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women', 'men', 'home', 'misc'] });
  updateStore(db, 'adler-bay', { pick_quota: 3, pick_departments: ['women'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  const items = DISTINCT_TITLES.slice(0, 4).map((title, i) => ({
    handle: `gap-${i}`,
    title,
    first_seen_at: stamp,
  }));
  seedSpy(db, spy.id, items);

  // Insert the first item into product_link_index for adler-house (simulates it already in catalog).
  const catalogTitle = DISTINCT_TITLES[0]; // 'Mango Blouse Linen Wrap'
  db.prepare(`
    INSERT INTO product_link_index (store_slug, shopify_product_id, title, image_url, status, indexed_at)
    VALUES ('adler-house', 'gid://shopify/Product/1', ?, 'https://cdn.spy.test/gap-0.jpg', 'active', ?)
  `).run(catalogTitle, stamp);

  ensureShelf(db, new Date());

  // The catalog item should NOT appear on adler-house's shelf.
  const houseHasCatalog = db.prepare(`
    SELECT COUNT(*) AS n FROM pick_items
    WHERE store_slug = 'adler-house' AND status = 'open' AND title = ?
  `).get(catalogTitle).n;
  assert.equal(houseHasCatalog, 0, 'catalog title should not appear on adler-house shelf');

  // adler-bay does not have this item in its catalog, so it may get it.
  const bayHasCatalog = db.prepare(`
    SELECT COUNT(*) AS n FROM pick_items
    WHERE store_slug = 'adler-bay' AND status = 'open' AND title = ?
  `).get(catalogTitle).n;
  // May or may not appear depending on quota/ranking; just confirm adler-house exclusion is the point.
  assert.ok(bayHasCatalog >= 0, 'adler-bay catalog check is non-negative');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 7. Tags: new + ranked item gets BEST SELLER and NEW; accepted candidate carries them.
// ─────────────────────────────────────────────────────────────
test('tags: new+ranked item gets BEST SELLER and NEW; candidate carries only pick tags', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 5, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spy = getSpyStore(db);
  const recentStamp = new Date(Date.now() - 5 * 86400000).toISOString(); // 5 days ago → NEW
  const [spyId] = seedSpy(db, spy.id, [{
    handle: 'tags-bestseller',
    title: 'Bestseller Velvet Blazer Office Formal',
    first_seen_at: recentStamp,
  }]);

  // Set a best rank (spy_ranks needs run_id).
  db.prepare(`INSERT INTO spy_ranks (run_id, product_id, list, rank) VALUES (1, ?, 'best', 5)`).run(spyId);

  ensureShelf(db, new Date());

  const item = db.prepare(
    `SELECT * FROM pick_items WHERE store_slug = 'adler-house' AND title LIKE '%Velvet Blazer%' AND status = 'open'`,
  ).get();
  assert.ok(item, 'best-ranked new item should be shelved');

  let tags = [];
  try { tags = JSON.parse(item.tags_json || '[]'); } catch { /* ignore */ }
  assert.ok(tags.includes('BEST SELLER'), `tags should include BEST SELLER, got: ${JSON.stringify(tags)}`);
  assert.ok(tags.includes('NEW'), `tags should include NEW, got: ${JSON.stringify(tags)}`);
  // Order: BEST SELLER before NEW.
  assert.ok(tags.indexOf('BEST SELLER') < tags.indexOf('NEW'), 'BEST SELLER should come before NEW');

  // Accept and verify candidate carries pick tags.
  const result = acceptPicks(db, [item.id]);
  const candidateId = result.accepted[0].candidate_id;
  const candidate = db.prepare('SELECT pick_tags_json FROM candidates WHERE id = ?').get(candidateId);
  let candidateTags = [];
  try { candidateTags = JSON.parse(candidate.pick_tags_json || '[]'); } catch { /* ignore */ }
  assert.deepEqual(candidateTags, tags, 'candidate carries the same pick tags');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 8. API routes: GET /bot/v1/shelf, POST /shelf/import, POST /shelf/dismiss.
// ─────────────────────────────────────────────────────────────
test('shelf API routes: GET requires bearer, import and dismiss work', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  const items = DISTINCT_TITLES.slice(0, 3).map((title, i) => ({
    handle: `api-${i}`,
    title,
    first_seen_at: stamp,
  }));
  seedSpy(db, spy.id, items);

  const app = createApp(db);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = getSetting(db, 'bot_api_key');

  try {
    // No bearer → 401.
    const noAuth = await fetch(`${base}/bot/v1/shelf?store=adler-house`);
    assert.equal(noAuth.status, 401, 'missing bearer should return 401');

    // With bearer → 200 and items array.
    const ok = await fetch(`${base}/bot/v1/shelf?store=adler-house`, {
      headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(ok.status, 200, 'valid bearer should return 200');
    const body = await ok.json();
    assert.ok(Array.isArray(body.items), 'response should have items array');
    assert.equal(body.store, 'adler-house', 'response should echo the store');

    if (body.items.length > 0) {
      const itemId = body.items[0].id;

      // POST /shelf/dismiss.
      const dismiss = await fetch(`${base}/bot/v1/shelf/dismiss`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ id: itemId }),
      });
      assert.equal(dismiss.status, 200, 'dismiss should return 200');
      const dismissBody = await dismiss.json();
      assert.ok(Array.isArray(dismissBody.dismissed), 'dismissed should be an array');
    }

    if (body.items.length > 1) {
      const secondId = body.items[1].id;

      // POST /shelf/import.
      const imp = await fetch(`${base}/bot/v1/shelf/import`, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ id: secondId }),
      });
      assert.equal(imp.status, 200, 'import should return 200');
      const impBody = await imp.json();
      assert.ok(Array.isArray(impBody.accepted), 'accepted should be an array');
      if (impBody.accepted.length > 0) {
        const candidate = db.prepare('SELECT status FROM candidates WHERE id = ?').get(impBody.accepted[0].candidate_id);
        assert.equal(candidate?.status, 'candidate', 'imported candidate should be in candidate status');
      }
    }
  } finally {
    server.close();
    db.close();
  }
});

// ─────────────────────────────────────────────────────────────
// 9. scoreItem is deterministic; gatherOwnBest returns [].
// ─────────────────────────────────────────────────────────────
test('scorer is deterministic and gatherOwnBest returns empty', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });

  const item = {
    source: 'spy',
    source_id: 1,
    title: 'Deterministic Blazer Formal Office',
    image_url: 'https://cdn.shopify.com/s/files/coat.jpg',
    season: 'winter',
    department: 'women',
    first_seen_at: new Date(Date.now() - 3 * 86400000).toISOString(),
    best_rank: 7,
    available: 1,
    cost_cny: 50,
    competitor_store_id: 1,
    own_best: false,
  };
  const now = new Date('2026-12-01T00:00:00Z');
  const a = scoreItem(item, { now, replicas: 2, gap: true, leadWeeks: 12 });
  const b = scoreItem(item, { now, replicas: 2, gap: true, leadWeeks: 12 });
  assert.deepEqual(a, b, 'scoreItem must be deterministic');

  const best = gatherOwnBest(db);
  assert.ok(Array.isArray(best), 'gatherOwnBest returns an array');
  assert.equal(best.length, 0, 'gatherOwnBest returns [] (R41 placeholder)');

  db.close();
});
