import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase, updateStore } from '../server/db.js';
import { ensureShelf, listShelf, acceptPicks, skipPick, dailyCapInfo } from '../server/picks/repo.js';

// R98: shelf import goes through Import v2 and fetches the competitor product — fake it.
function fakeSpyFetch(url) {
  const handle = String(url).split('/').pop().replace(/\.(json|js)$/, '');
  const product = {
    title: `Product ${handle}`, handle, body_html: '<p>Soft.</p>', product_type: 'Dress',
    options: [{ name: 'Color' }, { name: 'Size' }],
    images: [{ id: 1, src: `https://cdn.test/${handle}-1.jpg` }],
    variants: [{ id: 11, option1: 'Black', option2: 'S', price: '49.00', available: true, image_id: 1 }],
  };
  return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ product }) });
}

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r40-'));
}

function getSpyStore(db) {
  return db.prepare(`SELECT id FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
}

const TITLES = [
  'Orchid Blouse Chiffon Ruffle',
  'Sapphire Jacket Wool Oversized',
  'Fern Skirt Midi Pleated',
  'Topaz Trousers Slim Tailored',
  'Ruby Cardigan Mohair Cozy',
  'Pearl Blazer Linen Relaxed',
  'Lilac Dress Wrap Jersey',
  'Bronze Shorts Denim Frayed',
  'Ivory Vest Silk Slip',
  'Slate Coat Cashmere Belted',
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
      storeId, item.handle, item.title,
      item.product_url || `https://spy.test/p/${item.handle}`,
      item.image_url || `https://cdn.spy.test/${item.handle}.jpg`,
      item.season || 'evergreen', item.department || 'women',
      item.first_seen_at || stamp, stamp,
    );
    const inserted = db.prepare('SELECT id FROM spy_products WHERE handle = ? AND store_id = ?').get(item.handle, storeId);
    ids.push(inserted ? inserted.id : null);
  }
  return ids;
}

function seedFind(db, { title, offer_url }) {
  const stamp = new Date().toISOString();
  // Ensure a supplier row exists.
  db.prepare(`INSERT OR IGNORE INTO spy_suppliers (shop_url, host, created_at) VALUES ('https://1688.com', '1688.com', ?)`).run(stamp);
  const supplier = db.prepare(`SELECT id FROM spy_suppliers WHERE host = '1688.com'`).get();
  db.prepare(`
    INSERT INTO spy_finds (supplier_id, title, offer_url, image_url, price_cny, season, department, created_at)
    VALUES (?, ?, ?, 'https://cdn.test/find.jpg', 50, 'evergreen', 'women', ?)
  `).run(supplier.id, title, offer_url, stamp);
  return db.prepare('SELECT id FROM spy_finds WHERE title = ?').get(title);
}

// ─────────────────────────────────────────────────────────────
// 1. GET /api/shelf returns open items newest-first with cap fields.
// ─────────────────────────────────────────────────────────────
test('GET /api/shelf returns open items, newest-first, with daily cap fields', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 4, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spy = getSpyStore(db);
  seedSpy(db, spy.id, TITLES.slice(0, 4).map((title, i) => ({
    handle: `shelf-get-${i}`, title,
    first_seen_at: new Date(Date.now() - (4 - i) * 86400000).toISOString(),
  })));
  ensureShelf(db, new Date());

  const app = createApp(db, { spyFetch: fakeSpyFetch, shelfEnqueue: () => {} });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const res = await fetch(`${base}/api/shelf?store=adler-house`);
    assert.equal(res.status, 200, 'GET /api/shelf should return 200');
    const body = await res.json();

    assert.ok(Array.isArray(body.items), 'items should be an array');
    assert.ok(body.items.length > 0, 'should have items');
    assert.ok('daily_cap' in body, 'should include daily_cap');
    assert.ok('daily_used' in body, 'should include daily_used');
    assert.ok('daily_remaining' in body, 'should include daily_remaining');
    assert.equal(body.daily_cap, 30, 'default cap is 30');
    assert.equal(body.daily_remaining, 30, 'nothing used yet');

    // Verify newest-first ordering (by id DESC as tie-breaker for same created_at batch).
    for (let i = 0; i + 1 < body.items.length; i++) {
      assert.ok(body.items[i].id >= body.items[i + 1].id,
        `item[${i}].id (${body.items[i].id}) >= item[${i + 1}].id (${body.items[i + 1].id})`);
    }

    // Each item should have tags array.
    for (const item of body.items) {
      assert.ok(Array.isArray(item.tags), `item ${item.id} should have tags array`);
    }
  } finally {
    server.close();
    db.close();
  }
});

// ─────────────────────────────────────────────────────────────
// 2. POST /api/shelf/import creates an Import v2 job (R98), no legacy job, does not publish.
// ─────────────────────────────────────────────────────────────
test('POST /api/shelf/import creates an import v2 job, no legacy job, not published', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spy = getSpyStore(db);
  seedSpy(db, spy.id, TITLES.slice(0, 3).map((title, i) => ({
    handle: `import-${i}`, title,
  })));
  ensureShelf(db, new Date());

  const app = createApp(db, { spyFetch: fakeSpyFetch, shelfEnqueue: () => {} });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const item = db.prepare(`SELECT id FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' LIMIT 1`).get();
    assert.ok(item, 'should have open item');

    const res = await fetch(`${base}/api/shelf/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [item.id] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.accepted), 'accepted should be array');
    assert.equal(body.accepted.length, 1);

    const jobId = body.accepted[0].job_id;
    const job = db.prepare('SELECT source, store_slug, shopify_product_id FROM intake_jobs WHERE id = ?').get(jobId);
    assert.equal(job.source, 'spy', 'import v2 spy job');
    assert.equal(job.store_slug, 'adler-house');
    assert.ok(!job.shopify_product_id, 'not pushed');
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM candidates WHERE supplier_url LIKE 'https://pending.sourcing.invalid/%'`).get().n, 0, 'no legacy candidate');

    const jobs = db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n;
    assert.equal(jobs, 0, 'no jobs should be created');

    // The item should no longer appear in the shelf (accepted).
    const shelfAfter = listShelf(db, { store: 'adler-house' });
    const stillOpen = shelfAfter.items.some((i) => i.id === item.id);
    assert.equal(stillOpen, false, 'imported item should not appear in shelf (open) after import');
  } finally {
    server.close();
    db.close();
  }
});

// ─────────────────────────────────────────────────────────────
// 3. POST /api/shelf/dismiss removes item from shelf without consuming cap.
// ─────────────────────────────────────────────────────────────
test('POST /api/shelf/dismiss removes item from shelf and does not consume cap', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spy = getSpyStore(db);
  seedSpy(db, spy.id, TITLES.slice(0, 3).map((title, i) => ({
    handle: `dismiss-${i}`, title,
  })));
  ensureShelf(db, new Date());

  const app = createApp(db, { spyFetch: fakeSpyFetch, shelfEnqueue: () => {} });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const item = db.prepare(`SELECT id FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' LIMIT 1`).get();
    assert.ok(item);

    const res = await fetch(`${base}/api/shelf/dismiss`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [item.id] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(Array.isArray(body.dismissed));
    assert.ok(body.dismissed.includes(item.id));

    // Item no longer in shelf.
    const shelfAfter = listShelf(db, { store: 'adler-house' });
    const stillOpen = shelfAfter.items.some((i) => i.id === item.id);
    assert.equal(stillOpen, false, 'dismissed item should not appear in shelf');

    // Cap not consumed.
    const capInfo = dailyCapInfo(db, 'adler-house', new Date());
    assert.equal(capInfo.daily_used, 0, 'dismiss should not consume daily cap');
  } finally {
    server.close();
    db.close();
  }
});

// ─────────────────────────────────────────────────────────────
// 4. Daily cap enforcement: third import in same Vancouver day is rejected/partial.
// ─────────────────────────────────────────────────────────────
test('daily cap: third import rejected when cap is 2; other store unaffected', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 5, pick_departments: ['women', 'men', 'home', 'misc'], daily_import_cap: 2 });
  updateStore(db, 'adler-bay', { pick_quota: 5, pick_departments: ['women'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  seedSpy(db, spy.id, TITLES.slice(0, 5).map((title, i) => ({
    handle: `cap-${i}`, title, first_seen_at: stamp,
  })));
  ensureShelf(db, new Date());

  const houseItems = db.prepare(
    `SELECT id FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' ORDER BY id ASC LIMIT 3`,
  ).all();
  assert.ok(houseItems.length >= 3, `need 3 open house items, got ${houseItems.length}`);

  const now = new Date();

  // Accept first two — should succeed.
  const r1 = acceptPicks(db, [houseItems[0].id], now);
  assert.equal(r1.accepted.length, 1, 'first import succeeds');
  const r2 = acceptPicks(db, [houseItems[1].id], now);
  assert.equal(r2.accepted.length, 1, 'second import succeeds');

  // Third import should throw CAP_REACHED.
  let capErr = null;
  try {
    acceptPicks(db, [houseItems[2].id], now);
  } catch (err) {
    capErr = err;
  }
  assert.ok(capErr, 'third import should throw');
  assert.equal(capErr.code, 'CAP_REACHED', 'error code should be CAP_REACHED');
  assert.ok(/cap/i.test(capErr.message), 'error message should mention cap');
  assert.ok(/Adler House/i.test(capErr.message), 'error message should name the store');

  // The third item should still be open.
  const thirdRow = db.prepare('SELECT status FROM pick_items WHERE id = ?').get(houseItems[2].id);
  assert.equal(thirdRow.status, 'open', 'third item should remain open');

  // adler-bay cap is unaffected.
  const bayItems = db.prepare(
    `SELECT id FROM pick_items WHERE store_slug = 'adler-bay' AND status = 'open' LIMIT 1`,
  ).all();
  if (bayItems.length > 0) {
    const bayResult = acceptPicks(db, [bayItems[0].id], now);
    assert.equal(bayResult.accepted.length, 1, 'adler-bay import succeeds independently');
  }

  // Cap info.
  const capInfo = dailyCapInfo(db, 'adler-house', now);
  assert.equal(capInfo.daily_cap, 2);
  assert.equal(capInfo.daily_used, 2);
  assert.equal(capInfo.daily_remaining, 0);

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 5. Daily cap: partial acceptance when only some ids fit in remaining.
// ─────────────────────────────────────────────────────────────
test('daily cap: partial batch — accept up to remaining, hold back rest', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 5, pick_departments: ['women', 'men', 'home', 'misc'], daily_import_cap: 2 });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  seedSpy(db, spy.id, TITLES.slice(0, 5).map((title, i) => ({
    handle: `partial-${i}`, title, first_seen_at: stamp,
  })));
  ensureShelf(db, new Date());

  const houseItems = db.prepare(
    `SELECT id FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' ORDER BY id ASC LIMIT 4`,
  ).all();
  assert.ok(houseItems.length >= 3, `need at least 3 open house items, got ${houseItems.length}`);

  const now = new Date();
  // Accept first one to use 1 of 2.
  acceptPicks(db, [houseItems[0].id], now);

  // Now try to accept 3 more (only 1 slot left).
  const remaining3 = houseItems.slice(1, 4).map((r) => r.id);
  const result = acceptPicks(db, remaining3, now);

  assert.equal(result.accepted.length, 1, 'only 1 should be accepted (1 slot remaining)');
  assert.ok(result.heldBack && result.heldBack.length === 2, `2 should be held back, got ${result.heldBack?.length}`);
  assert.ok(result.capMessage && /held back/i.test(result.capMessage), 'capMessage should mention held back');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 6. needs_1688: spy item = true, find with real URL = false.
// ─────────────────────────────────────────────────────────────
test('needs_1688: spy source is true, find with real URL is false', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 5, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();

  // Seed a spy product.
  seedSpy(db, spy.id, [{ handle: 'spy-needs', title: 'Basalt Trench Coat Belted Long', first_seen_at: stamp }]);

  // Seed a find with a real 1688 offer URL.
  const findTitle = 'Sienna Kimono Robe Satin Wrap';
  seedFind(db, { title: findTitle, offer_url: 'https://detail.1688.com/offer/123456.html' });

  ensureShelf(db, new Date());

  const shelf = listShelf(db, { store: 'adler-house' });

  const spyItem = shelf.items.find((item) => item.source === 'spy' && item.title.includes('Basalt Trench'));
  const findItem = shelf.items.find((item) => item.source === 'find' && item.title === findTitle);

  if (spyItem) {
    assert.equal(spyItem.needs_1688, true, 'spy item should have needs_1688 = true');
  }
  if (findItem) {
    assert.equal(findItem.needs_1688, false, 'find with real offer URL should have needs_1688 = false');
  }

  // At least one of them should appear.
  assert.ok(spyItem || findItem, 'at least one test item should appear on shelf');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 7. Daily cap resets on next Vancouver day (inject future now).
// ─────────────────────────────────────────────────────────────
test('daily cap resets the next Vancouver day', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 5, pick_departments: ['women', 'men', 'home', 'misc'], daily_import_cap: 1 });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  seedSpy(db, spy.id, TITLES.slice(0, 3).map((title, i) => ({
    handle: `reset-${i}`, title, first_seen_at: stamp,
  })));
  ensureShelf(db, new Date());

  const houseItems = db.prepare(
    `SELECT id FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' ORDER BY id ASC LIMIT 2`,
  ).all();
  assert.ok(houseItems.length >= 2, 'need at least 2 open items');

  const today = new Date();
  // Use up the cap.
  acceptPicks(db, [houseItems[0].id], today);
  const capToday = dailyCapInfo(db, 'adler-house', today);
  assert.equal(capToday.daily_remaining, 0, 'cap should be 0 after using it');

  // Advance to tomorrow (UTC+25h to safely cross Vancouver midnight).
  const tomorrow = new Date(today.getTime() + 25 * 3600000);
  ensureShelf(db, tomorrow);
  const capTomorrow = dailyCapInfo(db, 'adler-house', tomorrow);
  assert.equal(capTomorrow.daily_remaining, 1, 'cap should reset to 1 on the next day');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 8. HTTP cap route: POST /api/shelf/import returns 409 when cap is 0.
// ─────────────────────────────────────────────────────────────
test('HTTP: POST /api/shelf/import returns 409 when daily cap is 0', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women', 'men', 'home', 'misc'], daily_import_cap: 1 });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  seedSpy(db, spy.id, TITLES.slice(0, 3).map((title, i) => ({
    handle: `http-cap-${i}`, title, first_seen_at: stamp,
  })));
  ensureShelf(db, new Date());

  const app = createApp(db, { spyFetch: fakeSpyFetch, shelfEnqueue: () => {} });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const items = db.prepare(
      `SELECT id FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' ORDER BY id ASC LIMIT 2`,
    ).all();
    assert.ok(items.length >= 2, 'need 2 open items');

    // First import — OK.
    const r1 = await fetch(`${base}/api/shelf/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [items[0].id] }),
    });
    assert.equal(r1.status, 200, 'first import should succeed');

    // Second import — cap exceeded.
    const r2 = await fetch(`${base}/api/shelf/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [items[1].id] }),
    });
    assert.equal(r2.status, 409, 'second import should return 409 when cap is 1');
    const body2 = await r2.json();
    assert.ok(body2.error && /cap/i.test(body2.error), 'error message should mention cap');
  } finally {
    server.close();
    db.close();
  }
});

// ─────────────────────────────────────────────────────────────
// 9. Static: App.jsx renders ShelfPage for 'picks', AiPicksPage for 'catalog'.
// ─────────────────────────────────────────────────────────────
test('static: App.jsx imports ShelfPage for picks and AiPicksPage for catalog', () => {
  const src = fs.readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
  assert.ok(src.includes("import { ShelfPage }"), 'App.jsx should import ShelfPage');
  assert.ok(src.includes("import { AiPicksPage }"), 'App.jsx should import AiPicksPage');
  assert.ok(src.includes("section === 'picks'") && src.includes('<ShelfPage'), 'picks section should render ShelfPage');
  assert.ok(src.includes("section === 'catalog'") && src.includes('<AiPicksPage'), 'catalog section should render AiPicksPage');
  assert.ok(src.includes("'catalog'"), 'catalog should be in SECTIONS');
});

// ─────────────────────────────────────────────────────────────
// 10. Static: Shell.jsx includes catalog in nav.
// ─────────────────────────────────────────────────────────────
test('static: Shell.jsx includes catalog nav item', () => {
  const src = fs.readFileSync(new URL('../src/Shell.jsx', import.meta.url), 'utf8');
  assert.ok(src.includes("'catalog'"), 'Shell.jsx should include catalog section');
  assert.ok(src.includes('1688 Catalog') || src.includes('catalog'), 'Shell.jsx should reference catalog label');
});
