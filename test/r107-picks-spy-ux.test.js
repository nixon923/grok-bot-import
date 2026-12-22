// R107 — AI Picks: import to chosen stores (shared group), per-pick options,
// seasonal ranking (current lists, off-season filtered), fill only a worked
// shelf (should_fill), source check, size-table paste, variant thumbnails.
// Spy: compact landscape (rank history pruning). No real network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase, updateStore } from '../server/db.js';
import { autoFillShelf, listShelf, currentRanks, skipPick } from '../server/picks/repo.js';
import { importShelfPicks } from '../server/picks/shelfImport.js';
import { listSpyCandidates, addToShelf, shelfStatus, resetSpyPoolCache, listStoresShelfStatus } from '../server/picks/claudeShelf.js';
import { scoreItem } from '../server/picks/engine.js';
import { seasonFit, seasonWindow } from '../server/picks/season.js';
import { textToSizeTableHtml } from '../server/importv2/sizeChart.js';
import { scrapedFromShopifyProduct } from '../server/intake/normalize.js';
import { extractSpySizeChart } from '../server/spy/sizeChartExtract.js';
import { shelfSourceCheck } from '../server/picks/sourceCheck.js';
import { pruneRuns, KEEP_RUNS } from '../server/spy/repo.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DEC = new Date('2026-12-15T20:00:00Z');
const mkdb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r107-')) });
const york = (db) => db.prepare(`SELECT id FROM spy_stores WHERE domain = 'york-fashion.com'`).get().id;

function seed(db, rows, { at = DEC } = {}) {
  const sid = york(db);
  const ins = db.prepare(`INSERT INTO spy_products (store_id, handle, title, product_url, image_url, class_season, class_department, class_version,
    first_seen_at, updated_at, status, available, title_signature) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'new', 1, ?)`);
  return rows.map((r, i) => {
    const handle = `r107-${i}-${Math.random().toString(36).slice(2, 7)}`;
    const stamp = (r.seen || at).toISOString();
    return Number(ins.run(sid, handle, r.title, `https://york-fashion.com/products/${handle}`, `https://cdn.test/${handle}.jpg`,
      r.season || 'evergreen', r.dept || 'women', stamp, stamp, r.title.toLowerCase()).lastInsertRowid);
  });
}

function fakeFetch(product) {
  return (url) => {
    const handle = String(url).split('/').pop().replace(/\.(json|js)$/, '');
    const body = product || {
      title: `Product ${handle}`, handle, body_html: '<p>Soft.</p>',
      options: [{ name: 'Color' }, { name: 'Size' }],
      images: [{ id: 1, src: `https://cdn.test/${handle}-black.jpg`, variant_ids: [11] }, { id: 2, src: `https://cdn.test/${handle}-red.jpg`, variant_ids: [12] }],
      variants: [{ id: 11, option1: 'Black', option2: 'S', price: '40.00' }, { id: 12, option1: 'Red', option2: 'M', price: '40.00' }],
    };
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ product: body }) });
  };
}

const openIds = (db, slug = 'adler-house') => db.prepare(`SELECT id FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open' ORDER BY id`).all(slug).map((r) => r.id);

test('R107: import to both stores shares one import group; mirror row closes it on the other shelf', async () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 5, pick_departments: ['women'] });
  updateStore(db, 'adler-bay', { pick_quota: 5, pick_departments: ['women'] });
  seed(db, [{ title: 'Wool Wrap Coat Women' }, { title: 'Cashmere Scarf Soft' }]);
  autoFillShelf(db, DEC);
  const [id] = openIds(db);
  const fam = db.prepare('SELECT family_key FROM pick_items WHERE id = ?').get(id).family_key;
  assert.ok(db.prepare(`SELECT id FROM pick_items WHERE store_slug = 'adler-bay' AND family_key = ? AND status = 'open'`).get(fam), 'same product is on both shelves');
  const enqueued = [];
  const out = await importShelfPicks(db, [id], {
    fetchImpl: fakeFetch(), enqueue: (_d, jobId) => enqueued.push(jobId), now: DEC,
    stores: ['adler-house', 'adler-bay'],
    options: { [id]: { generate_images: true, size_chart_text: 'Size\tBust\nS\t86\nM\t90', cogs: '9.5' } },
  });
  assert.equal(out.accepted.length, 1);
  assert.deepEqual(out.accepted[0].stores.sort(), ['adler-bay', 'adler-house']);
  assert.equal(enqueued.length, 2);
  const jobs = db.prepare(`SELECT * FROM intake_jobs WHERE id IN (?, ?)`).all(...enqueued);
  assert.equal(new Set(jobs.map((j) => j.group_id)).size, 1, 'one shared group (same source + photo edits)');
  const group = db.prepare('SELECT settings_json FROM import_groups WHERE id = ?').get(jobs[0].group_id);
  assert.equal(JSON.parse(group.settings_json).generate, true, 'photo generation toggle carried');
  const payload = JSON.parse(jobs[0].payload_json);
  assert.match(payload.size_chart_paste, /<table>/, 'pasted text became a table');
  assert.equal(db.prepare('SELECT status FROM pick_items WHERE id = ?').get(id).status, 'accepted');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = 'adler-bay' AND family_key = ? AND status = 'open'`).get(fam).n, 0, 'closed on Adler Bay shelf');
  assert.ok(db.prepare(`SELECT 1 FROM pick_items WHERE store_slug = 'adler-bay' AND family_key = ? AND status = 'accepted'`).get(fam), 'counts on Adler Bay');
  assert.ok(db.prepare(`SELECT 1 FROM pick_skips WHERE store_slug = 'adler-bay' AND family_key = ?`).get(fam));
  db.close();
});

test('R107: import only to another store leaves this store out', async () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women'] });
  updateStore(db, 'adler-bay', { pick_quota: 3, pick_departments: ['men'] });
  seed(db, [{ title: 'Quilted Puffer Jacket Women' }]);
  autoFillShelf(db, DEC);
  const [id] = openIds(db);
  const enqueued = [];
  const out = await importShelfPicks(db, [id], { fetchImpl: fakeFetch(), enqueue: (_d, j) => enqueued.push(j), now: DEC, stores: ['adler-bay'] });
  assert.equal(out.accepted.length, 1);
  const job = db.prepare('SELECT store_slug FROM intake_jobs WHERE id = ?').get(enqueued[0]);
  assert.equal(job.store_slug, 'adler-bay');
  assert.equal(db.prepare('SELECT status FROM pick_items WHERE id = ?').get(id).status, 'skipped', 'handled here, not imported here');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM intake_jobs WHERE store_slug = 'adler-house'`).get().n, 0);
  await assert.rejects(() => importShelfPicks(db, [id], { stores: ['nope'] }), /Unknown store/);
  db.close();
});

test('R107: ranks are the current lists only; off-season sinks and is filtered for Claude', () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 50, pick_departments: ['women'] });
  const [summer, winter, ever] = seed(db, [
    { title: 'Linen Sundress Women', season: 'summer', seen: new Date('2026-06-01T00:00:00Z') },
    { title: 'Wool Coat Women', season: 'winter' },
    { title: 'Leather Tote Bag', season: 'evergreen' },
  ]);
  const sid = york(db);
  const run = (when) => Number(db.prepare(`INSERT INTO spy_runs (store_id, started_at, finished_at, health, best_sellers, request_count, duration_ms, error) VALUES (?, ?, ?, 'ok', 'ok', 1, 1, '')`).run(sid, when, when).lastInsertRowid);
  const rank = db.prepare('INSERT INTO spy_ranks (run_id, product_id, list, rank) VALUES (?, ?, ?, ?)');
  const july = run('2026-07-01T00:00:00Z');
  rank.run(july, summer, 'best', 1); // a summer hit…
  const dec = run('2026-12-10T00:00:00Z');
  rank.run(dec, winter, 'best', 4); // …and today's list
  const best = currentRanks(db, 'best');
  assert.equal(best.get(summer), undefined, 'July best seller is not ranked in December');
  assert.equal(best.get(winter), 4);

  resetSpyPoolCache();
  const mix = listSpyCandidates(db, { store: 'adler-house', mode: 'mix', limit: 50 }, DEC);
  const refs = mix.items.map((i) => i.ref);
  assert.ok(!refs.includes(`spy:${summer}`), 'off-season left out by default');
  assert.ok(refs.includes(`spy:${winter}`) && refs.includes(`spy:${ever}`));
  assert.equal(mix.items.find((i) => i.ref === `spy:${winter}`).sea, 'now');
  assert.equal(mix.season.current, 'winter');
  const all = listSpyCandidates(db, { store: 'adler-house', mode: 'mix', limit: 50, season: 'all' }, DEC);
  assert.ok(all.items.some((i) => i.ref === `spy:${summer}`));

  const w = seasonWindow(DEC, 12);
  assert.equal(seasonFit('summer', w), 'off');
  assert.equal(seasonFit('evergreen', w), 'all');
  const hit = scoreItem({ season: 'summer', best_rank: 1, available: 1 }, { now: DEC });
  const plain = scoreItem({ season: 'evergreen', available: 1 }, { now: DEC });
  assert.ok(hit.score < plain.score, `summer #1 (${hit.score}) ranks under a plain evergreen (${plain.score}) in December`);

  autoFillShelf(db, DEC);
  const shelf = listShelf(db, { store: 'adler-house', now: DEC, season: 'all' });
  const card = shelf.items.find((i) => i.source_id === winter);
  assert.equal(card.season_fit, 'now');
  assert.equal(card.best_now, 4);
  assert.ok(card.tags.includes('BEST SELLER'));
  assert.ok(card.competitor, 'competitor name on the card');
  assert.ok(card.remote_image_url.startsWith('https://'), 'original image for AliPrice / Lens');
  db.close();
});

test('R107: should_fill — a full or unreviewed shelf is not topped up; Claude adds use the same clock', () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 2, pick_daily_new: 0, pick_finds_max: 0, pick_departments: ['women'] });
  const ids = seed(db, ['Wool Coat Women', 'Knit Sweater Women', 'Fleece Vest Women', 'Velvet Blazer Women'].map((title) => ({ title, season: 'winter' })));
  let st = shelfStatus(db, { store: 'adler-house' }, DEC);
  assert.equal(st.should_fill, true, 'never filled');
  const add = addToShelf(db, { store: 'adler-house', refs: ids.slice(0, 1).map((i) => `spy:${i}`) }, DEC);
  assert.equal(add.added.length, 1);
  st = shelfStatus(db, { store: 'adler-house' }, DEC);
  assert.equal(st.should_fill, false);
  assert.equal(st.stop_reason, 'refilled_recently', 'Claude add counts as a fill');
  const later = new Date(DEC.getTime() + 4 * 86400000);
  assert.equal(shelfStatus(db, { store: 'adler-house' }, later).stop_reason, 'not_reviewed_yet');
  for (const id of openIds(db)) skipPick(db, id);
  assert.equal(shelfStatus(db, { store: 'adler-house' }, later).should_fill, true, 'cleared → fill again');
  const all = listStoresShelfStatus(db, later).stores.find((s) => s.store === 'adler-house');
  assert.equal(all.should_fill, true);
  db.close();
});

test('R107: pasted plain-text size table → HTML table; prose is left alone', () => {
  assert.match(textToSizeTableHtml('Size\tBust\tLength\nS\t86\t60\nM\t90\t62'), /<th>Bust<\/th>.*<td>86<\/td>/s);
  assert.match(textToSizeTableHtml('Size | Waist\n--|--\nS | 70\nM | 74'), /<td>74<\/td>/);
  assert.equal(textToSizeTableHtml('Fits true to size'), 'Fits true to size');
  assert.equal(textToSizeTableHtml('<table><tr><td>S</td></tr></table>'), '<table><tr><td>S</td></tr></table>');
});

test('R107: variant thumbnails from images[].variant_ids; size chart found in the gallery', () => {
  const product = {
    title: 'Dress', options: [{ name: 'Color' }, { name: 'Size' }],
    images: [{ id: 1, src: 'https://cdn.test/a.jpg', variant_ids: [7] }, { id: 2, src: 'https://cdn.test/b.jpg', variant_ids: [8] }, { id: 3, src: 'https://cdn.test/size-chart.jpg' }],
    variants: [{ id: 7, option1: 'Navy', option2: 'S', price: '30' }, { id: 8, option1: 'Rose', option2: 'S', price: '30' }],
  };
  const scraped = scrapedFromShopifyProduct(product);
  assert.equal(scraped.variant_images.Navy, 'https://cdn.test/a.jpg');
  assert.equal(scraped.variant_images.Rose, 'https://cdn.test/b.jpg');
  const chart = extractSpySizeChart(product);
  assert.equal(chart.found, true);
  assert.equal(chart.source, 'gallery');
});

test('R107: source check reports variants, colour thumbnails and a missing size chart', async () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women'] });
  seed(db, [{ title: 'Ribbed Knit Dress Women', season: 'winter' }]);
  autoFillShelf(db, DEC);
  const [id] = openIds(db);
  const out = await shelfSourceCheck(db, id, { fetchImpl: fakeFetch() });
  assert.equal(out.checked, true);
  assert.equal(out.variants, 2);
  assert.equal(out.colors, 2);
  assert.equal(out.color_thumbs, 2);
  assert.deepEqual(out.size_chart, { found: false, source: null, needed: true });
  db.close();
});

test('R107: Spy keeps a small rank history per store', () => {
  const db = mkdb();
  const sid = york(db);
  const [pid] = seed(db, [{ title: 'Wool Coat Women' }]);
  for (let i = 0; i < KEEP_RUNS + 4; i++) {
    const run = Number(db.prepare(`INSERT INTO spy_runs (store_id, started_at, finished_at, health, best_sellers, request_count, duration_ms, error) VALUES (?, ?, ?, 'ok', 'ok', 1, 1, '')`).run(sid, DEC.toISOString(), DEC.toISOString()).lastInsertRowid);
    db.prepare('INSERT INTO spy_ranks (run_id, product_id, list, rank) VALUES (?, ?, ?, ?)').run(run, pid, 'best', 1);
  }
  db.prepare(`INSERT INTO spy_signals (product_id, store_id, run_id, kind, score, detail, detected_at) VALUES (?, ?, NULL, 'new', 1, '', '2025-01-01T00:00:00Z')`).run(pid, sid);
  pruneRuns(db, sid, DEC);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM spy_runs WHERE store_id = ?').get(sid).n, KEEP_RUNS);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM spy_ranks WHERE product_id = ?').get(pid).n, KEEP_RUNS);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM spy_signals WHERE store_id = ?').get(sid).n, 0, 'old signals pruned');
  db.close();
});

test('R107 static: AI Picks photo is not a click target (AliPrice), no Needs 1688, stores chooser; Spy home is a table', () => {
  const shelf = fs.readFileSync(path.join(ROOT, 'src/ShelfPage.jsx'), 'utf8');
  assert.ok(!/Needs 1688/.test(shelf));
  assert.ok(!/className="pk-frame"[^>]*onClick/.test(shelf), 'frame has no click handler');
  assert.match(shelf, /stores: dest/);
  assert.match(shelf, /generate_images/);
  assert.match(shelf, /\/api\/shelf\/\$\{item\.id\}\/source/);
  const home = fs.readFileSync(path.join(ROOT, 'src/SpyHome.jsx'), 'utf8');
  assert.match(home, /role="table"/);
  assert.match(home, /PAGE = \d+/);
});
