// R98 — AI Picks upgrades + import fixes. No real network: competitor fetches are faked.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase, updateStore, getStore } from '../server/db.js';
import {
  addMorePicks, autoFillShelf, listShelf, shelfFillStatus, skipPick, undoDismiss, requestMore,
} from '../server/picks/repo.js';
import { productCategory, categoryAllowed, isJunkProduct, normalizeCategories } from '../server/picks/categories.js';
import { importShelfPicks } from '../server/picks/shelfImport.js';
import { listSpyCandidates, addToShelf, shelfStatus, resetSpyPoolCache, listStoresShelfStatus } from '../server/picks/claudeShelf.js';
import { buildSpyScrapedPayload } from '../server/spy/v2Import.js';
import { translatePayloadOptions } from '../server/importv2/locale.js';
import { buildDescriptionBodyHtml, dedupeDescriptionHtml } from '../server/importv2/copyV2.js';
import { filterPayloadToSelectedVariants } from '../server/importv2/selectedVariants.js';
import { collectCandidates, mapColourImages } from '../server/importv2/imagePipeline2.js';
import { planVariantMedia, variantSwatches } from '../server/importv2/colourMatch.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const mkdb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r98-')) });
const spyStore = (db, domain = 'york-fashion.com') => db.prepare('SELECT id FROM spy_stores WHERE domain = ?').get(domain);

function seed(db, rows, { storeId } = {}) {
  const sid = storeId || spyStore(db).id;
  const ins = db.prepare(`INSERT INTO spy_products (store_id, handle, title, product_url, image_url, class_season, class_department, class_version,
    first_seen_at, updated_at, status, available, product_type) VALUES (?, ?, ?, ?, ?, 'evergreen', ?, 1, ?, ?, 'new', 1, ?)`);
  const ids = [];
  rows.forEach((r, i) => {
    const handle = r.handle || `r98-${sid}-${i}-${Math.random().toString(36).slice(2, 7)}`;
    const seen = r.seen || new Date().toISOString();
    const info = ins.run(sid, handle, r.title, `https://${r.domain || 'york-fashion.com'}/products/${handle}`, `https://cdn.test/${handle}.jpg`,
      r.dept || 'misc', seen, seen, r.type || '');
    ids.push(Number(info.lastInsertRowid));
  });
  return ids;
}

function fakeShopifyFetch(products = {}) {
  return (url) => {
    const handle = String(url).split('/').pop().replace(/\.(json|js)$/, '');
    const product = products[handle] || {
      title: `Product ${handle}`, handle, body_html: '<p>Soft.</p>',
      options: [{ name: 'Color' }], images: [{ id: 1, src: `https://cdn.test/${handle}.jpg` }],
      variants: [{ id: 1, option1: 'Black', price: '40.00', image_id: 1 }],
    };
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ product }) });
  };
}

const openIds = (db, slug = 'adler-house') => db.prepare(`SELECT id FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open' ORDER BY id`).all(slug).map((r) => r.id);

// 1 ───────────────────────────────────────────────────────────────────────────
test('R98 A: no api( call in src passes body: JSON.stringify(', () => {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(jsx?|tsx?)$/.test(e.name)) files.push(p);
    }
  };
  walk(path.join(ROOT, 'src'));
  const bad = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/body:\s*JSON\.stringify\(/g)) {
      const before = text.slice(Math.max(0, m.index - 400), m.index);
      const lastApi = before.lastIndexOf('api(');
      const lastFetch = before.lastIndexOf('fetch(');
      if (lastApi > lastFetch) bad.push(`${path.relative(ROOT, file)}@${m.index}`);
    }
  }
  assert.deepEqual(bad, [], 'api() already JSON-encodes the body');
});

// 2 ───────────────────────────────────────────────────────────────────────────
test('R98 A: dismiss / import / refill / settings PATCH accept object bodies; double-encoded is the old 400', async () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 4 });
  seed(db, ['Linen Wrap Dress Women', 'Silk Blouse Women', 'Knit Cardigan Women', 'Velvet Skirt Women', 'Wool Coat Women'].map((title) => ({ title, dept: 'women' })));
  autoFillShelf(db, new Date(), { only: ['adler-house'] });
  const app = createApp(db, { spyFetch: fakeShopifyFetch(), shelfEnqueue: () => {} });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (method, url, body, raw = false) => fetch(base + url, {
    method, headers: { 'content-type': 'application/json' }, body: raw ? body : JSON.stringify(body),
  });
  try {
    const [a, b] = openIds(db);
    const bad = await send('POST', '/api/shelf/dismiss', JSON.stringify(JSON.stringify({ ids: [a] })), true);
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /not valid JSON/);

    const d = await send('POST', '/api/shelf/dismiss', { ids: [a] });
    assert.equal(d.status, 200);
    assert.deepEqual((await d.json()).dismissed, [a]);

    const i = await send('POST', '/api/shelf/import', { ids: [b] });
    assert.equal(i.status, 200);
    const ib = await i.json();
    assert.equal(ib.results[0].id, b);
    assert.ok(ib.results[0].job_id);

    const r = await send('POST', '/api/shelf/refill', { store: 'adler-house', fill_to_limit: true });
    assert.equal(r.status, 200);

    const s = await send('PATCH', '/api/stores/adler-house/settings', { pick_categories: ['womens_fashion', 'home_kitchen'] });
    assert.equal(s.status, 200);
    assert.deepEqual(getStore(db, 'adler-house').pick_categories, ['womens_fashion', 'home_kitchen']);
    const s2 = await send('PATCH', '/api/stores/adler-house/settings', { pick_categories: ['toys'] });
    assert.equal(s2.status, 400);
  } finally {
    server.close();
    db.close();
  }
});

// 3 ───────────────────────────────────────────────────────────────────────────
test('R98 B: category mapping helper', () => {
  assert.equal(productCategory({ department: 'women', title: 'Leather Ankle Boots' }), 'womens_fashion');
  assert.equal(productCategory({ department: 'men', title: 'Leather Belt' }), 'mens_fashion');
  assert.equal(productCategory({ department: 'home', title: 'Solar Garden Light' }), 'home_kitchen');
  assert.equal(productCategory({ department: 'misc', store_category: 'Home', title: 'Rattan Lamp' }), 'home_kitchen');
  assert.equal(productCategory({ department: 'misc', store_category: 'Women', title: 'Scarf' }), 'womens_fashion');
  // misc from a General / Fashion competitor
  const unisexShoe = { department: 'misc', store_category: 'General', title: 'Canvas Sneakers' };
  const gadget = { department: 'misc', store_category: 'General', title: 'Phone Stand' };
  assert.equal(productCategory(unisexShoe), 'fashion');
  assert.equal(productCategory(gadget), 'misc');
  assert.equal(categoryAllowed(gadget, ['general']), true);
  assert.equal(categoryAllowed(gadget, ['womens_fashion', 'mens_fashion', 'home_kitchen']), false);
  assert.equal(categoryAllowed(unisexShoe, ['womens_fashion']), false);
  assert.equal(categoryAllowed(unisexShoe, ['womens_fashion', 'mens_fashion']), true);
  assert.equal(categoryAllowed({ department: 'men' }, ['womens_fashion', 'general']), true, 'general = all');
  assert.deepEqual(normalizeCategories(["Women's Fashion", 'home', 'x']), ['womens_fashion', 'home_kitchen']);
  assert.equal(isJunkProduct({ title: 'Eco Shipping' }), true);
  assert.equal(isJunkProduct({ title: 'Shipping Protection' }), true);
  assert.equal(isJunkProduct({ title: 'Digital Gift Card' }), true);
  assert.equal(isJunkProduct({ title: 'Linen Dress - Free Shipping' }), false);
});

// 4 ───────────────────────────────────────────────────────────────────────────
test('R98 B: auto fill, manual fills, list_spy_candidates and add_to_shelf follow pick_categories', () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 10, pick_categories: ['home_kitchen'] });
  const [lamp, dress, board, coat] = seed(db, [
    { title: 'Ceramic Table Lamp', dept: 'home' },
    { title: 'Linen Wrap Dress Women', dept: 'women' },
    { title: 'Oak Cutting Board', dept: 'home' },
    { title: 'Wool Overcoat Men', dept: 'men' },
  ]);
  autoFillShelf(db, new Date(), { only: ['adler-house'] });
  const deps = db.prepare(`SELECT department FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open'`).all().map((r) => r.department);
  assert.ok(deps.length >= 1 && deps.every((d) => d === 'home'), `only home: ${deps}`);

  // Refill / ask for more add nothing off-category.
  const more = addMorePicks(db, { store: 'adler-house', max: 24 });
  assert.equal(more.added, 0);
  assert.equal(more.reason, 'No more matching products');
  const rm = requestMore(db, { store: 'adler-house', limit: 5 });
  assert.equal(rm.added, 0);

  resetSpyPoolCache();
  for (const id of openIds(db)) skipPick(db, id);
  const list = listSpyCandidates(db, { store: 'adler-house', mode: 'feed' });
  assert.ok(list.items.every((i) => i.cat === 'home_kitchen'));
  const all = listSpyCandidates(db, { store: 'adler-house', mode: 'feed', all_categories: true });
  assert.ok(all.items.some((i) => i.ref === `spy:${dress}`));

  const res = addToShelf(db, { store: 'adler-house', refs: [`spy:${coat}`, `spy:${dress}`] });
  assert.deepEqual(res.rejected.map((r) => r.reason), ['category_mismatch', 'category_mismatch']);
  const ok = addToShelf(db, { store: 'adler-house', refs: [`spy:${coat}`], allow_off_category: true });
  assert.deepEqual(ok.added, [`spy:${coat}`]);
  assert.deepEqual(shelfStatus(db, { store: 'adler-house' }).categories, ['home_kitchen']);
  void lamp; void board;
  db.close();
});

// 5 ───────────────────────────────────────────────────────────────────────────
test('R98 C: shelf import creates an import v2 spy job like the Spy route, marks accepted, respects cap, reports per-pick errors', async () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 5, daily_import_cap: 2 });
  seed(db, ['Linen Wrap Dress Women', 'Silk Blouse Women', 'Knit Cardigan Women', 'Velvet Skirt Women'].map((title) => ({ title, dept: 'women' })));
  autoFillShelf(db, new Date(), { only: ['adler-house'] });
  const ids = openIds(db);
  const failing = db.prepare('SELECT source_id FROM pick_items WHERE id = ?').get(ids[1]).source_id;
  const handleOf = (sid) => db.prepare('SELECT handle FROM spy_products WHERE id = ?').get(sid).handle;
  const failHandle = handleOf(failing);
  const okFetch = fakeShopifyFetch();
  const fetchImpl = (url) => (String(url).includes(failHandle)
    ? Promise.resolve({ ok: false, status: 404, headers: { get: () => null }, json: async () => ({}) })
    : okFetch(url));
  const enqueued = [];
  const out = await importShelfPicks(db, ids.slice(0, 3), { fetchImpl, enqueue: (_db, id) => enqueued.push(id) });
  assert.equal(out.accepted.length, 1, 'one imported, one failed');
  const byId = Object.fromEntries(out.results.map((r) => [r.id, r]));
  assert.ok(byId[ids[0]].job_id && !byId[ids[0]].error);
  assert.match(byId[ids[1]].error, /404/);
  assert.deepEqual(out.heldBack, [ids[2]], 'third pick held back by the cap of 2');
  assert.match(out.capMessage, /daily cap/);
  assert.equal(out.failed, 1);
  assert.deepEqual(enqueued, [byId[ids[0]].job_id]);

  const job = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(byId[ids[0]].job_id);
  assert.equal(job.source, 'spy');
  const payload = JSON.parse(job.payload_json);
  assert.ok(payload.competitor_url && payload.shopifyOptions?.length, 'same payload shape as Spy import');
  assert.ok(payload.images.every((img) => img.reference_only));
  const pick = db.prepare('SELECT status, job_id FROM pick_items WHERE id = ?').get(ids[0]);
  assert.equal(pick.status, 'accepted');
  assert.equal(pick.job_id, job.id);
  assert.equal(db.prepare('SELECT status FROM pick_items WHERE id = ?').get(ids[1]).status, 'open', 'failed pick stays');

  // The failed pick released its slot: 1/2 used, so one more goes through, then CAP_REACHED.
  const second = await importShelfPicks(db, [ids[1]], { fetchImpl: okFetch, enqueue: () => {} });
  assert.equal(second.accepted.length, 1);
  await assert.rejects(() => importShelfPicks(db, [ids[2]], { fetchImpl: okFetch, enqueue: () => {} }), /Daily cap reached/);
  // Idempotent re-import.
  const again = await importShelfPicks(db, [ids[0]], { fetchImpl: okFetch, enqueue: () => {} });
  assert.equal(again.accepted[0].idempotent, true);
  db.close();
});

// 6 ───────────────────────────────────────────────────────────────────────────
test('R98 C: spy colour → image mapping works whatever the colour option position', () => {
  const product = (options) => ({
    title: 'Robe', handle: 'robe', body_html: '<p>x</p>', options: options.map((name) => ({ name })),
    images: [{ id: 1, src: 'https://cdn.test/noir.jpg' }, { id: 2, src: 'https://cdn.test/blanc.jpg' }],
    variants: options[0] === 'Taille'
      ? [{ option1: 'S', option2: 'Noir', image_id: 1, price: '30' }, { option1: 'S', option2: 'Blanc', image_id: 2, price: '30' }]
      : [{ option1: 'Noir', option2: 'S', image_id: 1, price: '30' }, { option1: 'Blanc', option2: 'S', image_id: 2, price: '30' }],
  });
  const store = { slug: 'adler-house', currency: 'USD', price_ending: 'none' };
  for (const order of [['Taille', 'Couleur'], ['Couleur', 'Taille']]) {
    const out = buildSpyScrapedPayload({ product_url: 'https://x.test/products/robe', domain: 'x.test', class_department: 'women' }, product(order), store, 'EUR');
    const colour = out.scraped.shopifyOptions.find((o) => o.name === 'Color');
    assert.deepEqual(colour.values.map((v) => [v.name, v.imageUrl]), [['Noir', 'https://cdn.test/noir.jpg'], ['Blanc', 'https://cdn.test/blanc.jpg']], order.join(','));
  }
});

// 7 ───────────────────────────────────────────────────────────────────────────
test('R98 C: AI Picks import for a non-English store gets translated option labels/values; phone models kept', async () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 2 });
  const [sid] = seed(db, [{ title: 'Coque Telephone Cuir', dept: 'misc' }]);
  autoFillShelf(db, new Date(), { only: ['adler-house'] });
  const handle = db.prepare('SELECT handle FROM spy_products WHERE id = ?').get(sid).handle;
  const fetchImpl = fakeShopifyFetch({
    [handle]: {
      title: 'Coque', handle, body_html: '<p>Cuir.</p>',
      options: [{ name: 'Couleur' }, { name: 'Modèle' }],
      images: [{ id: 1, src: 'https://cdn.test/noir.jpg' }],
      variants: [
        { option1: 'Noir', option2: 'iPhone 15 Pro', image_id: 1, price: '20' },
        { option1: 'Blanc', option2: 'Galaxy S24', price: '20' },
      ],
    },
  });
  const [pickId] = openIds(db);
  const out = await importShelfPicks(db, [pickId], { fetchImpl, enqueue: () => {} });
  const payload = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(out.results[0].job_id).payload_json);
  // The shared pipeline runs this for the destination store language (R93).
  translatePayloadOptions(payload, { lang: 'de' });
  const names = payload.shopifyOptions.map((o) => o.name);
  assert.ok(names.includes('Farbe'), names.join(','));
  const colour = payload.shopifyOptions.find((o) => o.name === 'Farbe');
  assert.deepEqual(colour.values.map((v) => v.name), ['Schwarz', 'Weiß']);
  assert.equal(colour.values[0].imageUrl, 'https://cdn.test/noir.jpg');
  const model = payload.shopifyOptions.find((o) => o.name !== 'Farbe');
  assert.deepEqual(model.values.map((v) => v.name), ['iPhone 15 Pro', 'Galaxy S24']);
  db.close();
});

// 8 ───────────────────────────────────────────────────────────────────────────
test('R98 E: Ask for more / Refresh to full keep open items, add only into free slots, count open only, leave the R95 clock', () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 4, pick_daily_new: 1 });
  seed(db, Array.from({ length: 12 }, (_, i) => ({ title: `${['Mango', 'Cherry', 'Lavender', 'Cobalt', 'Amber', 'Indigo', 'Peach', 'Sage', 'Coral', 'Olive', 'Teal', 'Plum'][i]} Linen Blouse Women`, dept: 'women' })));
  const t0 = new Date();
  autoFillShelf(db, t0, { only: ['adler-house'] });
  const fillsBefore = db.prepare('SELECT COUNT(*) AS n FROM pick_shelf_fills').get().n;
  const statusBefore = shelfFillStatus(db, 'adler-house', t0);
  const first = openIds(db);
  assert.equal(first.length, 4);
  // Import one (accepted rows must not eat room) and dismiss one.
  db.prepare(`UPDATE pick_items SET status = 'accepted', accepted_at = ? WHERE id = ?`).run(t0.toISOString(), first[0]);
  skipPick(db, first[1]);
  const full = addMorePicks(db, { store: 'adler-house', max: null, now: new Date(t0.getTime() + 1000) });
  assert.equal(full.added, 2, 'two free slots, daily_new ignored');
  assert.equal(full.open, 4);
  const after = openIds(db);
  assert.ok(first.slice(2).every((id) => after.includes(id)), 'uncleared picks kept');
  const none = addMorePicks(db, { store: 'adler-house', max: 24 });
  assert.equal(none.added, 0);
  assert.equal(none.reason, 'Shelf is full');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pick_shelf_fills').get().n, fillsBefore, 'R95 fills untouched');
  assert.equal(shelfFillStatus(db, 'adler-house', t0).next_at, statusBefore.next_at);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM pick_shelf_more WHERE kind = 'full'`).get().n, 1);
  db.close();
});

// 9 ───────────────────────────────────────────────────────────────────────────
test('R98 D: bulk dismiss up to 500 ids; undo restores', async () => {
  const db = mkdb();
  updateStore(db, 'adler-house', { pick_quota: 6 });
  seed(db, ['Linen Wrap Dress Women', 'Silk Blouse Women', 'Knit Cardigan Women'].map((title) => ({ title, dept: 'women' })));
  autoFillShelf(db, new Date(), { only: ['adler-house'] });
  const ids = openIds(db);
  const app = createApp(db, { shelfEnqueue: () => {} });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const tooMany = await post('/api/shelf/dismiss', { ids: Array.from({ length: 501 }, (_, i) => i + 1) });
    assert.equal(tooMany.status, 400);
    const res = await post('/api/shelf/dismiss', { ids });
    assert.deepEqual((await res.json()).dismissed, ids);
    assert.equal(openIds(db).length, 0);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM pick_skips WHERE store_slug = 'adler-house'`).get().n, 3);
    const undo = await post('/api/shelf/undo-dismiss', { ids: ids.slice(0, 2) });
    assert.deepEqual((await undo.json()).restored, ids.slice(0, 2));
    assert.deepEqual(openIds(db), ids.slice(0, 2));
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM pick_skips WHERE store_slug = 'adler-house'`).get().n, 1);
    assert.deepEqual(undoDismiss(db, ids.slice(0, 2)).restored, [], 'only skipped rows come back');
  } finally {
    server.close();
    db.close();
  }
});

// 10 ──────────────────────────────────────────────────────────────────────────
test('R98 F: list_spy_candidates mixes best and new, falls back to feed, filters junk, compact payload', () => {
  const db = mkdb();
  resetSpyPoolCache();
  const york = spyStore(db).id;
  const other = db.prepare(`SELECT id FROM spy_stores WHERE id != ? AND cohort != 'own' LIMIT 1`).get(york).id;
  const day = (n) => new Date(Date.UTC(2026, 10, n)).toISOString();
  const best = seed(db, ['Amber', 'Cobalt', 'Coral', 'Olive'].map((c, i) => ({ title: `${c} Knit Sweater Women`, dept: 'women', seen: day(1 + i) })), { storeId: york });
  const fresh = seed(db, ['Mango', 'Peach'].map((c, i) => ({ title: `${c} Linen Shirt Women`, dept: 'women', seen: day(10 + i) })), { storeId: york });
  const feedOnly = seed(db, ['Sage', 'Teal'].map((c, i) => ({ title: `${c} Wool Scarf Women`, dept: 'women', seen: day(20 + i) })), { storeId: other });
  const [junk] = seed(db, [{ title: 'Eco Shipping', dept: 'misc', seen: day(25) }], { storeId: york });
  const run = Number(db.prepare(`INSERT INTO spy_runs (store_id, started_at, finished_at, health, best_sellers, request_count, duration_ms, error) VALUES (?, ?, ?, 'ok', 'ok', 1, 1, '')`).run(york, day(26), day(26)).lastInsertRowid);
  const rank = db.prepare('INSERT INTO spy_ranks (run_id, product_id, list, rank) VALUES (?, ?, ?, ?)');
  best.forEach((id, i) => rank.run(run, id, 'best', i + 1));
  fresh.forEach((id, i) => rank.run(run, id, 'new', i + 1));

  const out = listSpyCandidates(db, { store: 'adler-house', mode: 'mix', compact: true });
  const refs = out.items.map((i) => i.ref);
  assert.ok(!refs.includes(`spy:${junk}`), 'junk filtered');
  assert.deepEqual(out.items.slice(0, 4).map((i) => i.src), ['best', 'best', 'new', 'feed']);
  assert.equal(out.items[0].ref, `spy:${best[0]}`);
  assert.equal(out.items[2].ref, `spy:${fresh[0]}`);
  assert.ok(feedOnly.every((id) => refs.includes(`spy:${id}`)), 'rankless competitor shows up via feed');
  assert.equal(new Set(refs).size, refs.length, 'no duplicates');
  const item = out.items[0];
  for (const k of ['ref', 'title', 'price', 'cur', 'cat', 'dept', 'best', 'new', 'stores', 'src', 'seen']) assert.ok(k in item, k);
  assert.ok(!('img' in item) && !('url' in item) && !('competitor_url' in item), 'no URLs by default');
  assert.equal(item.seen.length, 10);
  const withImg = listSpyCandidates(db, { store: 'adler-house', mode: 'mix', include_image: true, limit: 1 });
  assert.ok(withImg.items[0].img && withImg.items[0].url);
  const withJunk = listSpyCandidates(db, { store: 'adler-house', mode: 'feed', include_junk: true });
  assert.ok(withJunk.items.some((i) => i.ref === `spy:${junk}`));
  const onlyOther = listSpyCandidates(db, { store: 'adler-house', mode: 'mix', competitor_store_ids: [other] });
  assert.deepEqual(onlyOther.items.map((i) => i.src), ['feed', 'feed']);

  updateStore(db, 'adler-house', { pick_categories: ['home_kitchen'] });
  assert.equal(listSpyCandidates(db, { store: 'adler-house', mode: 'mix' }).items.length, 0, 'category filter');
  const all = listStoresShelfStatus(db);
  assert.ok(all.stores.find((s) => s.store === 'adler-house').categories.includes('home_kitchen'));
  db.close();
});

// 11 ──────────────────────────────────────────────────────────────────────────
test('R98 G: description builder never shows bullets twice', () => {
  const bullets = ['Soft linen blend', 'Two side pockets', 'Machine washable'];
  const count = (html, re) => (html.match(re) || []).length;
  const cases = [
    'Made for warm days.\n\nA relaxed linen dress.\n\nSoft linen blend\nTwo side pockets\nMachine washable',
    'Made for warm days.\n\nA relaxed linen dress.\n\n- Soft linen blend\n- Two side pockets.\n- Machine washable',
    'Made for warm days.\n\nA relaxed linen dress.\n\n• Soft linen blend\n• Two side pockets\n• Machine washable',
    'Made for warm days.\n\nA relaxed linen dress.<ul><li>Soft linen blend</li><li>Two side pockets</li></ul>',
  ];
  for (const desc of cases) {
    const html = buildDescriptionBodyHtml(desc, bullets, 'Maren');
    assert.equal(count(html, /<ul/g), 1, desc);
    assert.equal(count(html, /Soft linen blend/g), 1, desc);
    assert.equal(count(html, /<li>/g), 3, desc);
    assert.ok(!/<p>[-•]/.test(html));
    assert.match(html, /^<p>Made for warm days\.<\/p><p>A relaxed linen dress\.<\/p><div style="text-align: left;"><ul/);
  }
  // Bullets only inside the description.
  const only = buildDescriptionBodyHtml('Hook.\n\nFacts.\n\n- Soft linen blend\n- Soft linen blend\n- Two side pockets', [], '');
  assert.equal(count(only, /<ul/g), 1);
  assert.equal(count(only, /<li>/g), 2, 'de-duplicated');
  // Model-written description_html with a list plus repeated paragraphs.
  const fixed = dedupeDescriptionHtml('<p>Hook.</p><p>Soft linen blend</p><ul><li>Soft linen blend</li></ul><ul><li>Two side pockets</li></ul>', bullets);
  assert.equal(count(fixed, /<ul/g), 1);
  assert.equal(count(fixed, /Soft linen blend/g), 1);
  assert.match(fixed, /Two side pockets/);
});

// 12 ──────────────────────────────────────────────────────────────────────────
test('R98 H: deselected colours never repeat or shift variant thumbnails', () => {
  const url = (c) => `https://cbu01.alicdn.com/img/ibank/O1CN01${c}ABCDEF_!!1.jpg`;
  const colours = ['Black', 'White', 'Red', 'Blue'];
  for (const excluded of [['Red'], ['Black']]) {
    const payload = {
      // The plugin already removed the excluded colour from options; its photo stays in the gallery.
      images: colours.map((c) => ({ url: url(c), type: 'gallery' })),
      shopifyOptions: [{ name: 'Color', values: colours.filter((c) => !excluded.includes(c)).map((c) => ({ name: c, value: c, imageUrl: url(c) })) }],
      excluded_colours: excluded,
      excluded_colour_images: excluded.map((c) => ({ name: c, imageUrl: url(c) })),
      image_pipeline: { variantImages: Object.fromEntries(colours.map((c) => [c, url(c)])), gallery: colours.map((c) => ({ url: url(c), source_url: url(c), colour: c })) },
    };
    filterPayloadToSelectedVariants(payload);
    const kept = colours.filter((c) => !excluded.includes(c));
    assert.deepEqual(Object.keys(payload.image_pipeline.variantImages), kept, 'no stale key for a removed colour');
    assert.ok(payload.image_pipeline.gallery.every((g) => !excluded.includes(g.colour)));

    // Image pipeline (vision scan off): each kept colour gets its own SKU photo; excluded photo flagged.
    const candidates = collectCandidates(payload);
    const excludedCand = candidates.find((c) => c.url.includes(`O1CN01${excluded[0]}`));
    assert.equal(excludedCand.excludedColour, true);
    const keptImgs = candidates.map((c) => ({ id: c.id, colour: c.colourKey || '', hero_score: 4 }));
    const skuMap = Object.fromEntries(candidates.filter((c) => c.colourKey).map((c) => [c.colourKey, c.id]));
    const { variantImages } = mapColourImages(keptImgs, kept, skuMap, { fallbackFirst: true, excludedIds: new Set([excludedCand.id]) });
    const assigned = kept.map((c) => variantImages.get(c));
    assert.equal(new Set(assigned).size, kept.length, 'no repeats');
    for (const c of kept) assert.equal(candidates.find((x) => x.id === variantImages.get(c)).url.includes(`O1CN01${c}`), true, `${c} keeps its own photo`);

    // Review swatches + push media plan keyed by colour identity.
    const swatches = variantSwatches(payload);
    assert.deepEqual(Object.keys(swatches).sort(), [...kept].sort());
    for (const c of kept) assert.ok(swatches[c].includes(`O1CN01${c}`));
    const plan = planVariantMedia(payload, []);
    assert.deepEqual(plan.map((p) => p.colour), kept);
    for (const p of plan) assert.equal(p.sourceKey, `O1CN01${p.colour}ABCDEF`);
  }
  // Several colours without their own photo: none gets a repeated first image.
  const imgs = [{ id: 'a', colour: '', hero_score: 4 }, { id: 'b', colour: '', hero_score: 4 }];
  const multi = mapColourImages(imgs, ['Black', 'White'], {}, { fallbackFirst: true });
  assert.equal(multi.variantImages.size, 0);
  assert.ok(multi.flags.includes('variant_no_image:Black'));
  const single = mapColourImages(imgs, ['Black'], {}, { fallbackFirst: true });
  assert.equal(single.variantImages.get('Black'), 'a', 'single colour still falls back');
  // Two colours that truly share one supplier photo both keep it.
  const shared = collectCandidates({ shopifyOptions: [{ name: 'Color', values: [{ name: 'Navy', imageUrl: url('Navy') }, { name: 'Ink', imageUrl: url('Navy') }] }] });
  assert.deepEqual(shared[0].colourKeys, ['Navy', 'Ink']);
});

// 13 (smoke) ──────────────────────────────────────────────────────────────────
test('R98: listShelf reports the store categories', () => {
  const db = mkdb();
  updateStore(db, 'adler-bay', { pick_categories: ['mens_fashion'] });
  assert.deepEqual(listShelf(db, { store: 'adler-bay' }).settings.categories, ['mens_fashion']);
  db.close();
});
