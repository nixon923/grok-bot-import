// R95 — AI Picks shelf refill rule: at most every 3 days; at 3 days only when the
// last batch was cleared; at 7 days only when less than half is still open (R107).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase, updateStore } from '../server/db.js';
import { autoFillShelf, listShelf, listPicks, refillShelf, shelfFillStatus, skipPick, requestMore } from '../server/picks/repo.js';

const DAY = 86400000;
const COLORS = ['Mango', 'Cherry', 'Lavender', 'Cobalt', 'Amber', 'Indigo', 'Peach', 'Sage', 'Coral', 'Olive', 'Crimson', 'Teal', 'Mauve', 'Ivory', 'Russet', 'Plum'];
const THINGS = ['Blouse', 'Jacket', 'Skirt', 'Trousers', 'Cardigan', 'Blazer', 'Dress', 'Shorts', 'Vest', 'Coat', 'Poncho', 'Kimono', 'Tunic', 'Romper', 'Parka', 'Shawl'];

function setup({ quota = 3, items = 16 } = {}) {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r95s-')) });
  updateStore(db, 'adler-house', { pick_quota: quota, pick_daily_new: 2, pick_departments: ['women'] });
  updateStore(db, 'adler-bay', { pick_quota: quota, pick_daily_new: 2, pick_departments: ['men'] });
  const spy = db.prepare(`SELECT id FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
  const ins = db.prepare(`INSERT INTO spy_products (store_id, handle, title, product_url, image_url, class_season, class_department, class_version,
    first_seen_at, updated_at, status, available) VALUES (?, ?, ?, ?, ?, 'evergreen', 'women', 1, ?, ?, 'new', 1)`);
  const stamp = new Date().toISOString();
  for (let i = 0; i < items; i++) {
    ins.run(spy.id, `r95-${i}`, `${COLORS[i]} ${THINGS[i]} Linen Soft`, `https://spy.test/p/r95-${i}`, `https://cdn.spy.test/r95-${i}.jpg`, stamp, stamp);
  }
  return db;
}

const open = (db, slug = 'adler-house') => db.prepare(`SELECT id FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open' ORDER BY id`).all(slug).map((r) => r.id);
const fills = (db, slug = 'adler-house') => db.prepare('SELECT * FROM pick_shelf_fills WHERE store_slug = ? ORDER BY id').all(slug);
const at = (t0, days) => new Date(t0.getTime() + days * DAY);

test('never-filled store fills once right away, up to quota (daily_new does not block a batch)', () => {
  const db = setup();
  const t0 = new Date();
  const res = autoFillShelf(db, t0);
  assert.ok(res.filled.some((f) => f.store === 'adler-house'));
  assert.equal(open(db).length, 3, 'quota 3 filled even though daily_new is 2');
  assert.equal(fills(db).length, 1);
  assert.equal(autoFillShelf(db, at(t0, 0.1)).filled.length, 0, 'no second fill right away');
});

test('2 days after a cleared fill → no refill; 3 days + cleared → refill', () => {
  const db = setup();
  const t0 = new Date();
  autoFillShelf(db, t0, { only: ['adler-house'] });
  for (const id of open(db)) skipPick(db, id);
  assert.equal(open(db).length, 0);
  autoFillShelf(db, at(t0, 2), { only: ['adler-house'] });
  assert.equal(open(db).length, 0, '2 days: no refill');
  assert.equal(shelfFillStatus(db, 'adler-house', at(t0, 2)).reason, 'too_soon');
  autoFillShelf(db, at(t0, 3), { only: ['adler-house'] });
  assert.equal(open(db).length, 3, '3 days + cleared: refill');
  assert.equal(fills(db).length, 2);
});

test('not cleared: no refill at 3, 6 or 7 days while most of the shelf is open (R107)', () => {
  const db = setup();
  const t0 = new Date();
  autoFillShelf(db, t0, { only: ['adler-house'] });
  const first = open(db);
  skipPick(db, first[0]); // one reviewed, two leftovers (2 of 3 open = mostly full)
  autoFillShelf(db, at(t0, 3), { only: ['adler-house'] });
  assert.equal(open(db).length, 2, '3 days, not cleared: no refill');
  assert.equal(shelfFillStatus(db, 'adler-house', at(t0, 3)).reason, 'not_cleared');
  autoFillShelf(db, at(t0, 7), { only: ['adler-house'] });
  assert.equal(open(db).length, 2, '7 days, shelf still mostly full: no top-up');
  assert.equal(shelfFillStatus(db, 'adler-house', at(t0, 7)).next_at, null, 'waits for the person');
});

test('mostly cleared: at 7 days refill keeps leftovers, fills only to quota (R107)', () => {
  const db = setup();
  const t0 = new Date();
  autoFillShelf(db, t0, { only: ['adler-house'] });
  const first = open(db);
  skipPick(db, first[0]);
  skipPick(db, first[1]); // one leftover of 3 (< half open)
  autoFillShelf(db, at(t0, 6), { only: ['adler-house'] });
  assert.equal(open(db).length, 1, '6 days, not cleared: no refill');
  autoFillShelf(db, at(t0, 7), { only: ['adler-house'] });
  const now = open(db);
  assert.equal(now.length, 3, 'filled up to quota');
  assert.ok(now.includes(first[2]), 'leftover kept');
  // Leftovers join the new batch: shelf is not "cleared" until they are reviewed too.
  assert.equal(shelfFillStatus(db, 'adler-house', at(t0, 10)).cleared, false);
});

test('emptying the shelf does not trigger the lazy fill before 3 days', () => {
  const db = setup();
  const t0 = new Date();
  listShelf(db, { store: 'adler-house', now: t0 }); // lazy first fill
  assert.equal(open(db).length, 3);
  for (const id of open(db)) skipPick(db, id);
  const s = listShelf(db, { store: 'adler-house', now: at(t0, 1) });
  assert.equal(s.items.length, 0);
  assert.ok(s.next_refill_at, 'tells when the next refill happens');
  listPicks(db, { store: 'adler-house', now: at(t0, 2) });
  assert.equal(open(db).length, 0);
  requestMore(db, { store: 'adler-house', limit: 0, now: at(t0, 2.5) });
  assert.equal(fills(db).length, 1, 'request more is not an automatic fill');
  listShelf(db, { store: 'adler-house', now: at(t0, 3) });
  assert.equal(open(db).length, 3);
});

test('request-more items do not block "cleared"', () => {
  const db = setup({ quota: 3 });
  const t0 = new Date();
  autoFillShelf(db, t0, { only: ['adler-house'] });
  for (const id of open(db)) skipPick(db, id);
  db.prepare(`INSERT INTO pick_weeks (week, store_slug, overflow, scorer_version, created_at) VALUES ('shelf', 'adler-house', 2, 1, ?)
    ON CONFLICT(week, store_slug) DO UPDATE SET overflow = 2`).run(t0.toISOString());
  requestMore(db, { store: 'adler-house', limit: 2, now: at(t0, 1) });
  assert.ok(open(db).length > 0);
  assert.equal(shelfFillStatus(db, 'adler-house', at(t0, 3)).due, true);
});

test('manual Fill works immediately and resets the clock', () => {
  const db = setup();
  const t0 = new Date();
  autoFillShelf(db, t0, { only: ['adler-house'] });
  for (const id of open(db)) skipPick(db, id);
  const r = refillShelf(db, { store: 'adler-house', fillToLimit: true, now: at(t0, 1) });
  assert.equal(open(db).length, 3);
  assert.ok(r.added >= 1);
  assert.equal(fills(db).at(-1).kind, 'manual');
  for (const id of open(db)) skipPick(db, id);
  autoFillShelf(db, at(t0, 3.5), { only: ['adler-house'] }); // 2.5 days after the manual fill
  assert.equal(open(db).length, 0, 'clock was reset by the manual fill');
  autoFillShelf(db, at(t0, 4), { only: ['adler-house'] });
  assert.equal(open(db).length, 3);
});

test('scheduler and post-Spy paths use the gated fill', () => {
  for (const f of ['server/picks/schedule.js', 'server/spy/schedule.js']) {
    const src = fs.readFileSync(f, 'utf8');
    assert.ok(src.includes('autoFillShelf(d)'), f);
    assert.ok(!/ensureShelf\(d\)/.test(src), f);
  }
});
