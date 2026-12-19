/**
 * Claude-fill shelf tools: shelf_status, list_spy_candidates, add_to_shelf,
 * hide_from_shelf, unhide_on_shelf.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase, updateStore } from '../server/db.js';
import {
  shelfStatus, listSpyCandidates, addToShelf, hideFromShelf, unhideOnShelf,
} from '../server/mcp/tools.js';
import { dismissPicks, getShelf } from '../server/mcp/tools.js';

const TITLES = [
  'Mango Blouse Linen Wrap', 'Cherry Jacket Denim Classic', 'Lavender Skirt Floral Mini',
  'Cobalt Trousers Wide Relaxed', 'Amber Cardigan Wool Soft', 'Olive Parka Hooded Urban',
];

function setup({ quota = 3, dailyNew = 30 } = {}) {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-cshelf-')) });
  updateStore(db, 'adler-house', { pick_quota: quota, pick_daily_new: dailyNew });
  const store = db.prepare(`SELECT id FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
  const stamp = new Date().toISOString();
  const ids = TITLES.map((title, i) => {
    db.prepare(`INSERT INTO spy_products (store_id, handle, title, product_url, image_url, class_season, class_department, class_version, first_seen_at, updated_at, status, available)
      VALUES (?, ?, ?, ?, ?, 'evergreen', 'women', 1, ?, ?, 'new', 1)`)
      .run(store.id, `c-${i}`, title, `https://spy.test/p/c-${i}`, `https://cdn.spy.test/c-${i}.jpg`, stamp, stamp);
    return db.prepare('SELECT id FROM spy_products WHERE handle = ?').get(`c-${i}`).id;
  });
  // Mark shelf as freshly filled so lazy auto-fill does not interfere.
  db.prepare(`INSERT INTO pick_shelf_fills (store_slug, filled_at, batch_id, kind, added) VALUES ('adler-house', ?, 'b', 'auto', 0)`).run(stamp);
  return { db, ids, ref: (i) => `spy:${ids[i]}` };
}
const S = 'adler-house';
const pushLog = (db) => db.prepare(`SELECT mode, actor, status FROM push_log WHERE store_slug = ? ORDER BY id`).all(S).map((r) => ({ ...r }));

test('shelf_status reports capacity', () => {
  const { db } = setup({ quota: 3, dailyNew: 30 });
  const st = shelfStatus(db, { store: S });
  assert.equal(st.open, 0);
  assert.equal(st.limit, 3);
  assert.equal(st.daily_new, 30);
  assert.equal(st.added_today, 0);
  assert.equal(st.slots_available, 3);
  assert.deepEqual(st.by_source, { spy: 0, find: 0 });
  db.close();
});

test('add_to_shelf adds, marks source=spy / added_by=claude, never touches price fields', () => {
  const { db, ref } = setup();
  const before = db.prepare(`SELECT COUNT(*) AS n FROM candidates`).get().n;
  const r = addToShelf(db, { store: S, refs: [ref(0), ref(1)] });
  assert.deepEqual(r.added, [ref(0), ref(1)]);
  assert.equal(r.shelf_status.open, 2);
  assert.equal(r.shelf_status.by_source.spy, 2);
  const rows = db.prepare(`SELECT source, added_by, status, cost_cny, candidate_id FROM pick_items WHERE store_slug = ?`).all(S);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.source, 'spy'); assert.equal(row.added_by, 'claude');
    assert.equal(row.status, 'open'); assert.equal(row.cost_cny, null); assert.equal(row.candidate_id, '');
  }
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM candidates`).get().n, before, 'nothing imported');
  db.close();
});

test('add_to_shelf is idempotent', () => {
  const { db, ref } = setup();
  addToShelf(db, { store: S, refs: [ref(0), ref(1)] });
  const again = addToShelf(db, { store: S, refs: [ref(0), ref(1)] });
  assert.deepEqual(again.added, []);
  assert.deepEqual(again.rejected.map((x) => x.reason), ['already_on_shelf', 'already_on_shelf']);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = ?`).get(S).n, 2);
  db.close();
});

test('add_to_shelf on a full shelf rejects shelf_full and adds nothing', () => {
  const { db, ref } = setup({ quota: 2 });
  addToShelf(db, { store: S, refs: [ref(0), ref(1)] });
  const r = addToShelf(db, { store: S, refs: [ref(2), ref(3)] });
  assert.deepEqual(r.added, []);
  assert.deepEqual(r.rejected, [{ ref: ref(2), reason: 'shelf_full' }, { ref: ref(3), reason: 'shelf_full' }]);
  assert.equal(r.shelf_status.open, 2);
  db.close();
});

test('add_to_shelf partial success never exceeds limit', () => {
  const { db, ref } = setup({ quota: 2 });
  const r = addToShelf(db, { store: S, refs: [ref(0), ref(1), ref(2)] });
  assert.equal(r.added.length, 2);
  assert.equal(r.rejected[0].reason, 'shelf_full');
  db.close();
});

test('add_to_shelf enforces daily_new', () => {
  const { db, ref } = setup({ quota: 10, dailyNew: 1 });
  const r = addToShelf(db, { store: S, refs: [ref(0), ref(1)] });
  assert.equal(r.added.length, 1);
  assert.equal(r.rejected[0].reason, 'daily_new_reached');
  assert.equal(r.shelf_status.slots_available, 0);
  db.close();
});

test('dry_run changes nothing', () => {
  const { db, ref } = setup();
  const r = addToShelf(db, { store: S, refs: [ref(0), ref(1)], dry_run: true });
  assert.equal(r.dry_run, true);
  assert.equal(r.added.length, 2);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM pick_items`).get().n, 0);
  assert.equal(r.shelf_status.open, 0);
  db.close();
});

test('add_to_shelf rejects bad refs, >50 refs, and respects dismissed + imported', () => {
  const { db, ref } = setup({ quota: 10 });
  const bad = addToShelf(db, { store: S, refs: ['find:1', 'spy:999999', ref(0), ref(0)] });
  assert.deepEqual(bad.rejected.map((x) => x.reason), ['bad_ref', 'not_found', 'duplicate_in_call']);
  assert.throws(() => addToShelf(db, { store: S, refs: Array.from({ length: 51 }, (_, i) => `spy:${i + 1}`) }), /Max 50/);
  // dismissed: add then dismiss then try again
  const id = db.prepare(`SELECT id FROM pick_items WHERE store_slug = ?`).get(S).id;
  dismissPicks(db, { store: S, ids: [id] });
  assert.equal(addToShelf(db, { store: S, refs: [ref(0)] }).rejected[0].reason, 'dismissed');
  assert.equal(listSpyCandidates(db, { store: S }).items.some((i) => i.ref === ref(0)), false);
  db.close();
});

test('list_spy_candidates excludes shelf/hidden, sorts, pages with total_remaining', () => {
  const { db, ids, ref } = setup({ quota: 10 });
  db.prepare(`INSERT INTO spy_ranks (product_id, list, rank, run_id) VALUES (?, 'best', 1, 0)`).run(ids[3]);
  const all = listSpyCandidates(db, { store: S });
  assert.equal(all.total_remaining, 6);
  assert.equal(all.items[0].ref, ref(3), 'best_rank first');
  for (const k of ['ref', 'title', 'price', 'badges', 'competitor_stores', 'best_rank', 'first_seen', 'competitor_url', 'image_url', 'season']) assert.ok(k in all.items[0], k);
  const page = listSpyCandidates(db, { store: S, limit: 2, offset: 2 });
  assert.equal(page.items.length, 2); assert.equal(page.total_remaining, 6);

  addToShelf(db, { store: S, refs: [ref(0), ref(1)] });
  const after = listSpyCandidates(db, { store: S });
  assert.equal(after.total_remaining, 4);
  assert.ok(!after.items.some((i) => [ref(0), ref(1)].includes(i.ref)));
  const pid = db.prepare(`SELECT id FROM pick_items WHERE source_id = ?`).get(ids[0]).id;
  hideFromShelf(db, { store: S, ids: [pid] });
  assert.ok(!listSpyCandidates(db, { store: S }).items.some((i) => i.ref === ref(0)), 'hidden not offered');
  db.close();
});

test('hide / unhide is reversible, frees a slot, and is not a dismiss', () => {
  const { db, ref } = setup({ quota: 2 });
  addToShelf(db, { store: S, refs: [ref(0), ref(1)] });
  const ids = db.prepare(`SELECT id FROM pick_items WHERE store_slug = ? ORDER BY id`).all(S).map((r) => r.id);
  const h = hideFromShelf(db, { store: S, ids: [ids[0], 99999] });
  assert.deepEqual(h.hidden, [ids[0]]);
  assert.equal(h.rejected[0].reason, 'not_found');
  assert.equal(h.shelf_status.open, 1); assert.equal(h.shelf_status.hidden, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pick_skips').get().n, 0, 'no permanent skip');
  assert.ok(!getShelf(db, { store: S }).items.some((i) => i.id === ids[0]));
  // slot is reusable
  assert.equal(addToShelf(db, { store: S, refs: [ref(2)] }).added.length, 1);
  // shelf full again → unhide rejected
  assert.equal(unhideOnShelf(db, { store: S, ids: [ids[0]] }).rejected[0].reason, 'shelf_full');
  hideFromShelf(db, { store: S, ids: [ids[1]] });
  const u = unhideOnShelf(db, { store: S, ids: [ids[0]] });
  assert.deepEqual(u.restored, [ids[0]]);
  db.close();
});

test('every call is logged to push_log with actor=mcp', () => {
  const { db, ref } = setup();
  shelfStatus(db, { store: S });
  listSpyCandidates(db, { store: S });
  addToShelf(db, { store: S, refs: [ref(0)], dry_run: true });
  addToShelf(db, { store: S, refs: [ref(0)] });
  const id = db.prepare(`SELECT id FROM pick_items`).get().id;
  hideFromShelf(db, { store: S, ids: [id] });
  unhideOnShelf(db, { store: S, ids: [id] });
  const log = pushLog(db);
  assert.deepEqual(log.map((l) => l.mode), ['shelf_status', 'list_spy_candidates', 'add_to_shelf', 'add_to_shelf', 'hide_from_shelf', 'unhide_on_shelf']);
  assert.ok(log.every((l) => l.actor === 'mcp'));
  assert.equal(log[2].status, 'dry_run');
  db.close();
});
