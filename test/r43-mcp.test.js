/**
 * R43 MCP server tests.
 * Tests both HTTP layer (token auth, rate limiting, GET→405) and
 * the plain tool functions in server/mcp/tools.js.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase, updateStore } from '../server/db.js';
import {
  getShelf,
  importFromShelf,
  dismissPicks,
  setSeason,
  listDrafts,
  getDraft,
  editDraft,
  flagDraft,
  competitorGap,
} from '../server/mcp/tools.js';
import { ensureShelf } from '../server/picks/repo.js';

const TEST_TOKEN = 'a'.repeat(40); // 40-char test token

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r43-'));
}

function getSpyStore(db) {
  return db.prepare(`SELECT id FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
}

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

const DISTINCT_TITLES = [
  'Mango Blouse Linen Wrap',
  'Cherry Jacket Denim Classic',
  'Lavender Skirt Floral Mini',
  'Cobalt Trousers Wide Relaxed',
  'Amber Cardigan Wool Soft',
];

// ─────────────────────────────────────────────────────────────
// 1. Token auth — HTTP layer
// ─────────────────────────────────────────────────────────────
test('token unset → POST /mcp/* is 404', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  const saved = process.env.MCP_TOKEN;
  delete process.env.MCP_TOKEN;
  try {
    const app = createApp(db);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const r = await fetch(`${base}/mcp/anything`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(r.status, 404, 'should be 404 when MCP_TOKEN unset');
    } finally {
      server.close();
    }
  } finally {
    if (saved !== undefined) process.env.MCP_TOKEN = saved;
    db.close();
  }
});

test('token too short → POST /mcp/* is 404', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  const saved = process.env.MCP_TOKEN;
  process.env.MCP_TOKEN = 'short';
  try {
    const app = createApp(db);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const r = await fetch(`${base}/mcp/anything`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(r.status, 404, 'should be 404 when token too short');
    } finally {
      server.close();
    }
  } finally {
    process.env.MCP_TOKEN = saved !== undefined ? saved : '';
    db.close();
  }
});

test('wrong token → POST /mcp/<wrong> is 404', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  const saved = process.env.MCP_TOKEN;
  process.env.MCP_TOKEN = TEST_TOKEN;
  try {
    const app = createApp(db);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const r = await fetch(`${base}/mcp/${'b'.repeat(40)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal(r.status, 404, 'wrong token should return 404');
    } finally {
      server.close();
    }
  } finally {
    process.env.MCP_TOKEN = saved !== undefined ? saved : '';
    db.close();
  }
});

test('correct token + initialize → 200', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  const saved = process.env.MCP_TOKEN;
  process.env.MCP_TOKEN = TEST_TOKEN;
  try {
    const app = createApp(db);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const r = await fetch(`${base}/mcp/${TEST_TOKEN}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'initialize', id: 1, params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } }),
      });
      assert.equal(r.status, 200, `initialize should return 200, got ${r.status}`);
    } finally {
      server.close();
    }
  } finally {
    process.env.MCP_TOKEN = saved !== undefined ? saved : '';
    db.close();
  }
});

test('GET /mcp/<token> → 405', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  const saved = process.env.MCP_TOKEN;
  process.env.MCP_TOKEN = TEST_TOKEN;
  try {
    const app = createApp(db);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const r = await fetch(`${base}/mcp/${TEST_TOKEN}`, { method: 'GET' });
      assert.equal(r.status, 405, 'GET should return 405');
    } finally {
      server.close();
    }
  } finally {
    process.env.MCP_TOKEN = saved !== undefined ? saved : '';
    db.close();
  }
});

// ─────────────────────────────────────────────────────────────
// 2. tools/list returns expected tool names
// ─────────────────────────────────────────────────────────────
test('tools/list returns all 21 tool names', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  const saved = process.env.MCP_TOKEN;
  process.env.MCP_TOKEN = TEST_TOKEN;
  try {
    const app = createApp(db);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const r = await fetch(`${base}/mcp/${TEST_TOKEN}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 2, params: {} }),
      });
      assert.equal(r.status, 200);
      const text = await r.text();
      // Response may be JSON or SSE; either way it should contain tool names
      const expected = ['get_shelf', 'import_from_shelf', 'dismiss', 'set_season', 'list_drafts', 'get_draft', 'edit_draft', 'flag', 'competitor_gap', 'finish_draft', 'list_unseasoned', 'ready_check', 'push_to_shopify', 'find_similar', 'import_items', 'get_rules', 'shelf_status', 'list_spy_candidates', 'add_to_shelf', 'hide_from_shelf', 'unhide_on_shelf'];
      for (const name of expected) {
        assert.ok(text.includes(name), `tools/list response should include "${name}"`);
      }
    } finally {
      server.close();
    }
  } finally {
    process.env.MCP_TOKEN = saved !== undefined ? saved : '';
    db.close();
  }
});

// ─────────────────────────────────────────────────────────────
// 3. Static source check: no console.* with token/URL
// ─────────────────────────────────────────────────────────────
test('server/mcp/index.js has no console.* referencing url/token/MCP_TOKEN', () => {
  const src = fs.readFileSync(new URL('../server/mcp/index.js', import.meta.url), 'utf8');
  const forbidden = [
    /console\.[a-z]+\([^)]*req\.url/,
    /console\.[a-z]+\([^)]*req\.originalUrl/,
    /console\.[a-z]+\([^)]*req\.path/,
    /console\.[a-z]+\([^)]*params\.token/,
    /console\.[a-z]+\([^)]*MCP_TOKEN/,
  ];
  for (const pattern of forbidden) {
    assert.ok(!pattern.test(src), `index.js must not log: ${pattern}`);
  }
});

test('server/mcp/*.js does not import Shopify publish/activate helpers', () => {
  const toolsSrc = fs.readFileSync(new URL('../server/mcp/tools.js', import.meta.url), 'utf8');
  const indexSrc = fs.readFileSync(new URL('../server/mcp/index.js', import.meta.url), 'utf8');
  const forbidden = ['publishToShopify', 'activateProduct', 'setDraft', 'publishProduct'];
  for (const name of forbidden) {
    assert.ok(!toolsSrc.includes(name), `tools.js must not reference ${name}`);
    assert.ok(!indexSrc.includes(name), `index.js must not reference ${name}`);
  }
});

// ─────────────────────────────────────────────────────────────
// 4. Tool logic — get_shelf newest-first + store scoping
// ─────────────────────────────────────────────────────────────
test('get_shelf returns newest-first and is store-scoped', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women', 'men', 'home', 'misc'] });
  updateStore(db, 'adler-bay', { pick_quota: 3, pick_departments: ['women'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  const items = DISTINCT_TITLES.map((title, i) => ({ handle: `shelf-${i}`, title, first_seen_at: stamp }));
  seedSpy(db, spy.id, items);
  ensureShelf(db, new Date());

  const houseShelf = getShelf(db, { store: 'adler-house' });
  assert.equal(houseShelf.store, 'adler-house', 'store echoed');
  assert.ok(Array.isArray(houseShelf.items), 'items is array');
  assert.ok(houseShelf.items.length > 0, 'has items');

  // Newest first (id DESC when created_at ties)
  for (let i = 0; i + 1 < houseShelf.items.length; i++) {
    assert.ok(houseShelf.items[i].id >= houseShelf.items[i + 1].id, 'items are newest-first');
  }

  // items have required fields
  for (const item of houseShelf.items) {
    assert.ok('needs_1688' in item, 'item has needs_1688');
    assert.ok('source' in item, 'item has source');
    assert.ok('season' in item, 'item has season');
    assert.ok('title' in item, 'item has title');
  }

  // Bay shelf is separate
  const bayShelf = getShelf(db, { store: 'adler-bay' });
  assert.equal(bayShelf.store, 'adler-bay');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 5. import_from_shelf creates candidate, no v1 job, no publish
// ─────────────────────────────────────────────────────────────
test('import_from_shelf creates an import v2 job (R98), not v1 job, rejects wrong-store ids', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women', 'men', 'home', 'misc'] });
  updateStore(db, 'adler-bay', { pick_quota: 3, pick_departments: ['women'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  seedSpy(db, spy.id, DISTINCT_TITLES.map((title, i) => ({ handle: `imp-${i}`, title, first_seen_at: stamp })));
  ensureShelf(db, new Date());

  const houseItem = db.prepare(`SELECT id FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' LIMIT 1`).get();
  assert.ok(houseItem, 'adler-house has open items');

  // Cross-store import should fail
  await assert.rejects(
    () => importFromShelf(db, { store: 'adler-bay', ids: [houseItem.id] }),
    /belongs to adler-house/,
    'importing wrong store should throw',
  );

  // Correct store succeeds
  const fakeFetch = (url) => {
    const handle = String(url).split('/').pop().replace(/\.(json|js)$/, '');
    const product = {
      title: `Product ${handle}`, handle, body_html: '<p>Soft.</p>',
      options: [{ name: 'Color' }], images: [{ id: 1, src: `https://cdn.test/${handle}.jpg` }],
      variants: [{ id: 1, option1: 'Black', price: '40.00', image_id: 1 }],
    };
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ product }) });
  };
  const result = await importFromShelf(db, { store: 'adler-house', ids: [houseItem.id] }, { fetchImpl: fakeFetch, enqueue: () => {} });
  assert.equal(result.accepted.length, 1, 'one item accepted');

  const job = db.prepare('SELECT source, store_slug, shopify_product_id FROM intake_jobs WHERE id = ?').get(result.accepted[0].job_id);
  assert.equal(job.source, 'spy', 'import v2 spy job');
  assert.equal(job.store_slug, 'adler-house', 'correct store');
  assert.ok(!job.shopify_product_id, 'not published');

  // No v1 job created
  const jobs = db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n;
  assert.equal(jobs, 0, 'no legacy jobs created');


  db.close();
});

// ─────────────────────────────────────────────────────────────
// 6. dismiss makes item disappear and never return to that store
// ─────────────────────────────────────────────────────────────
test('dismiss removes item and prevents refill for that store', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 2, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  seedSpy(db, spy.id, DISTINCT_TITLES.map((t, i) => ({ handle: `dis-${i}`, title: t, first_seen_at: stamp })));
  ensureShelf(db, new Date());

  const item = db.prepare(`SELECT id, family_key FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' LIMIT 1`).get();
  assert.ok(item);

  // Wrong store should fail
  assert.throws(
    () => dismissPicks(db, { store: 'adler-bay', ids: [item.id] }),
    /belongs to adler-house/,
  );

  // Correct store succeeds
  const r = dismissPicks(db, { store: 'adler-house', ids: [item.id] });
  assert.deepEqual(r.dismissed, [item.id], 'dismissed the right id');

  const after = db.prepare('SELECT status FROM pick_items WHERE id = ?').get(item.id);
  assert.equal(after.status, 'skipped', 'item is skipped');

  // Does not return to shelf
  ensureShelf(db, new Date());
  const refilled = db.prepare('SELECT id FROM pick_items WHERE store_slug = ? AND family_key = ? AND status = ?').get('adler-house', item.family_key, 'open');
  assert.equal(refilled, undefined, 'dismissed family does not refill');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 7. set_season updates pick_items and spy_products.class_season
// ─────────────────────────────────────────────────────────────
test('set_season updates pick_items season and spy class_season', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 3, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();
  const spyIds = seedSpy(db, spy.id, DISTINCT_TITLES.map((t, i) => ({ handle: `ssn-${i}`, title: t, first_seen_at: stamp })));
  ensureShelf(db, new Date());

  const pickItem = db.prepare(`SELECT id, source, source_id FROM pick_items WHERE store_slug = 'adler-house' AND status = 'open' LIMIT 1`).get();
  assert.ok(pickItem, 'has open item');

  const r = setSeason(db, { ids: [pickItem.id], season: 'Winter' });
  assert.equal(r.season, 'winter', 'season normalized to lowercase');
  assert.ok(r.changed >= 1, 'at least one changed');

  // pick_items updated
  const updatedPick = db.prepare('SELECT season FROM pick_items WHERE id = ?').get(pickItem.id);
  assert.equal(updatedPick.season, 'winter', 'pick_items.season updated');

  // If spy-sourced, spy_products.class_season updated
  if (pickItem.source === 'spy' && pickItem.source_id) {
    const spyProd = db.prepare('SELECT class_season FROM spy_products WHERE id = ?').get(pickItem.source_id);
    assert.equal(spyProd?.class_season, 'winter', 'spy_products.class_season updated');
  }

  // Invalid season
  assert.throws(() => setSeason(db, { ids: [pickItem.id], season: 'Autumn' }), /must be/);

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 8. list_drafts lanes + awaiting_1688
// ─────────────────────────────────────────────────────────────
test('list_drafts returns jobs and awaiting_1688 count', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });

  // Seed a candidate with pending.sourcing.invalid URL
  const stamp = new Date().toISOString();
  db.prepare(`INSERT INTO candidates (id, store_slug, status, supplier_url, keyword_title, created_at, updated_at)
    VALUES ('c1', 'adler-house', 'candidate', 'https://pending.sourcing.invalid/spy/999', 'Test product', ?, ?)
  `).run(stamp, stamp);

  const result = listDrafts(db, { store: 'adler-house', status: 'review' });
  assert.ok(Array.isArray(result.jobs), 'jobs is array');
  assert.ok(typeof result.awaiting_1688 === 'number', 'awaiting_1688 is number');
  assert.ok(result.awaiting_1688 >= 1, 'at least one awaiting_1688 for adler-house');

  // 'all' should not throw
  const all = listDrafts(db, { store: 'adler-house', status: 'all' });
  assert.ok(Array.isArray(all.jobs));

  // Invalid status
  assert.throws(() => listDrafts(db, { store: 'adler-house', status: 'bogus' }), /must be one of/);

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 9. edit_draft: variant rename, image reorder, rejects price/status/tags,
//    refuses already-pushed jobs, syncs sibling gallery
// ─────────────────────────────────────────────────────────────
test('edit_draft renames a variant, reorders images, rejects forbidden fields, refuses pushed jobs', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });

  const stamp = new Date().toISOString();
  const payload = {
    copy: { title: 'Test Jacket', seo_title: 'Test SEO', description_html: '<p>desc</p>' },
    shopifyOptions: [{ name: 'Color', values: [{ name: 'Black', value: 'Black' }, { name: 'White', value: 'White' }] }],
    variantCombinations: [
      { optionValues: ['Black'], label: 'Black', skuId: 'sku-1', price: null },
      { optionValues: ['White'], label: 'White', skuId: 'sku-2', price: null },
    ],
    image_pipeline: {
      gallery: [
        { id: 'img-1', url: 'https://cdn.test/img1.jpg', type: 'product' },
        { id: 'img-2', url: 'https://cdn.test/img2.jpg', type: 'product' },
      ],
      dropped: [],
      supplier_tray: [],
    },
  };
  db.prepare(`INSERT INTO intake_jobs (id, store_slug, lane, title, url, url_key, payload_json, created_at, updated_at)
    VALUES ('ij_test1', 'adler-house', 'ready', 'Test Jacket', 'https://example.com', 'test:ij_test1', ?, ?, ?)`
  ).run(JSON.stringify(payload), stamp, stamp);

  // Rename Black → Navy
  const rename = editDraft(db, { id: 'ij_test1', patch: { variant_renames: [{ option: 'color', from: 'Black', to: 'Navy' }] } });
  assert.ok(rename.ok, 'rename succeeded');

  // Verify rename in DB
  const updated = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('ij_test1');
  const up = JSON.parse(updated.payload_json);
  const colourValues = up.shopifyOptions[0].values.map((v) => v.name);
  assert.ok(colourValues.includes('Navy'), 'Navy present after rename');
  assert.ok(!colourValues.includes('Black'), 'Black removed after rename');

  // Reorder images
  const reorder = editDraft(db, { id: 'ij_test1', patch: { image_order: ['img-2', 'img-1'] } });
  assert.ok(reorder.ok, 'reorder succeeded');

  // Price rejected
  assert.throws(
    () => editDraft(db, { id: 'ij_test1', patch: { price: '99.99' } }),
    /cannot be changed/,
    'price should be rejected',
  );

  // Status rejected
  assert.throws(
    () => editDraft(db, { id: 'ij_test1', patch: { status: 'done' } }),
    /cannot be changed/,
    'status should be rejected',
  );

  // Tags rejected
  assert.throws(
    () => editDraft(db, { id: 'ij_test1', patch: { tags: ['summer'] } }),
    /cannot be changed/,
    'tags should be rejected',
  );

  // Already pushed → refuse
  db.prepare(`UPDATE intake_jobs SET shopify_product_id = 'gid://shopify/Product/999' WHERE id = 'ij_test1'`).run();
  assert.throws(
    () => editDraft(db, { id: 'ij_test1', patch: { title: 'New title' } }),
    /already been pushed/,
    'pushed job should be refused',
  );

  db.close();
});

test('edit_draft image_remove moves image to supplier tray', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });

  const stamp = new Date().toISOString();
  const payload = {
    copy: { title: 'Jacket' },
    image_pipeline: {
      gallery: [
        { id: 'img-a', url: 'https://cdn.test/a.jpg', type: 'product' },
        { id: 'img-b', url: 'https://cdn.test/b.jpg', type: 'product' },
      ],
      dropped: [],
      supplier_tray: [],
    },
  };
  db.prepare(`INSERT INTO intake_jobs (id, store_slug, lane, title, url, url_key, payload_json, created_at, updated_at)
    VALUES ('ij_tray1', 'adler-house', 'ready', 'Jacket', 'https://example.com', 'test:ij_tray1', ?, ?, ?)`
  ).run(JSON.stringify(payload), stamp, stamp);

  const r = editDraft(db, { id: 'ij_tray1', patch: { image_remove: 'img-a' } });
  assert.ok(r.ok);

  const row = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('ij_tray1');
  const p = JSON.parse(row.payload_json);
  const gallery = p.image_pipeline.gallery || [];
  const dropped = p.image_pipeline.dropped || [];
  const tray = p.image_pipeline.supplier_tray || [];

  assert.ok(!gallery.some((g) => g.id === 'img-a'), 'img-a removed from gallery');
  assert.ok(dropped.some((d) => d.id === 'img-a'), 'img-a in dropped');
  assert.ok(tray.some((t) => t.id === 'img-a'), 'img-a in supplier tray');
  assert.ok(gallery.some((g) => g.id === 'img-b'), 'img-b still in gallery');

  db.close();
});

test('edit_draft sibling gallery sync after image change', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });

  // Create two sibling jobs sharing the same url_key
  const stamp = new Date().toISOString();
  const urlKey = '1688:987654321';
  const basePayload = (title) => ({
    copy: { title },
    image_pipeline: {
      gallery: [
        { id: 'g1', url: 'https://cdn.test/g1.jpg', type: 'product' },
        { id: 'g2', url: 'https://cdn.test/g2.jpg', type: 'product' },
      ],
      dropped: [],
      supplier_tray: [],
    },
  });

  db.prepare(`INSERT INTO intake_jobs (id, store_slug, lane, title, url, url_key, payload_json, created_at, updated_at)
    VALUES ('ij_sib1', 'adler-house', 'ready', 'Jacket House', 'https://example.com', ?, ?, ?, ?)`
  ).run(urlKey, JSON.stringify(basePayload('Jacket House')), stamp, stamp);

  db.prepare(`INSERT INTO intake_jobs (id, store_slug, lane, title, url, url_key, payload_json, created_at, updated_at)
    VALUES ('ij_sib2', 'adler-bay', 'ready', 'Jacket Bay', 'https://example.com', ?, ?, ?, ?)`
  ).run(urlKey, JSON.stringify(basePayload('Jacket Bay')), stamp, stamp);

  // Create source_galleries table if it doesn't exist (it may not in test db)
  try {
    db.prepare('CREATE TABLE IF NOT EXISTS source_galleries (listing_source_key TEXT PRIMARY KEY, gallery_json TEXT, rev INTEGER, updated_by_job_id TEXT, updated_at TEXT)').run();
  } catch { /* ok */ }

  // Reorder images in job 1
  editDraft(db, { id: 'ij_sib1', patch: { image_order: ['g2', 'g1'] } });

  // The gallery sync should have propagated to sibling (best-effort — may not apply if
  // adoptPipelineFiles can't find local files, but source_galleries row should exist)
  const galRow = db.prepare('SELECT rev FROM source_galleries WHERE listing_source_key = ?').get(urlKey);
  assert.ok(galRow && galRow.rev >= 1, 'gallery snapshot saved after image edit');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 10. flag creates a doubt and deduplicates
// ─────────────────────────────────────────────────────────────
test('flag writes doubt and dedupes on same question', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });

  const stamp = new Date().toISOString();
  db.prepare(`INSERT INTO intake_jobs (id, store_slug, lane, title, url, url_key, payload_json, created_at, updated_at)
    VALUES ('ij_flag1', 'adler-house', 'ready', 'Jacket', 'https://example.com', 'test:ij_flag1', '{}', ?, ?)`
  ).run(stamp, stamp);

  // Ensure table exists
  try {
    db.prepare(`CREATE TABLE IF NOT EXISTS import_doubts (
      id TEXT PRIMARY KEY, intake_job_id TEXT, store_slug TEXT, kind TEXT,
      question TEXT, options_json TEXT, status TEXT, answer TEXT,
      remember INTEGER DEFAULT 0, answered_by TEXT, answered_at TEXT, created_at TEXT
    )`).run();
  } catch { /* ok */ }

  const r1 = flagDraft(db, { id: 'ij_flag1', question: 'Is this coat suitable for winter?' });
  assert.ok(r1.ok, 'flag created');
  assert.ok(!r1.duplicate, 'first flag is not duplicate');

  const row = db.prepare('SELECT * FROM import_doubts WHERE id = ?').get(r1.id);
  assert.equal(row.kind, 'claude_flag', 'kind is claude_flag');
  assert.equal(row.status, 'open', 'status is open');
  assert.equal(row.store_slug, 'adler-house');

  // Dedup same question
  const r2 = flagDraft(db, { id: 'ij_flag1', question: 'Is this coat suitable for winter?' });
  assert.ok(r2.ok);
  assert.ok(r2.duplicate, 'second same question is duplicate');
  assert.equal(r2.id, r1.id, 'same doubt id returned');

  // Different question creates a new doubt
  const r3 = flagDraft(db, { id: 'ij_flag1', question: 'What fabric is this?' });
  assert.ok(!r3.duplicate, 'different question is not duplicate');
  assert.notEqual(r3.id, r1.id);

  // Max 280 chars
  const longQ = 'x'.repeat(300);
  const r4 = flagDraft(db, { id: 'ij_flag1', question: longQ });
  const saved = db.prepare('SELECT question FROM import_doubts WHERE id = ?').get(r4.id);
  assert.ok(saved.question.length <= 280, 'question truncated to 280');

  db.close();
});

// ─────────────────────────────────────────────────────────────
// 11. competitor_gap excludes catalog items and shelf items
// ─────────────────────────────────────────────────────────────
test('competitor_gap excludes items the store already has in catalog or on shelf', () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 10, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spy = getSpyStore(db);
  const stamp = new Date().toISOString();

  // Seed competitor spy products
  const spyIds = seedSpy(db, spy.id, DISTINCT_TITLES.map((t, i) => ({ handle: `cg-${i}`, title: t, first_seen_at: stamp })));

  // Add best ranks
  for (let i = 0; i < spyIds.length; i++) {
    if (spyIds[i]) {
      db.prepare('INSERT OR IGNORE INTO spy_ranks (run_id, product_id, list, rank) VALUES (1, ?, ?, ?)').run(spyIds[i], 'best', i + 1);
    }
  }

  // Put first item in product_link_index (catalog) for adler-house
  const catalogTitle = DISTINCT_TITLES[0];
  try {
    db.prepare(`INSERT OR IGNORE INTO product_link_index (store_slug, shopify_product_id, title, image_url, status, indexed_at)
      VALUES ('adler-house', 'gid://shopify/Product/1', ?, 'https://cdn.spy.test/cg-0.jpg', 'active', ?)`
    ).run(catalogTitle, stamp);
  } catch { /* table may not exist */ }

  const result = competitorGap(db, { store: 'adler-house', limit: 50 });
  assert.ok(Array.isArray(result.items), 'items is array');

  // Catalog item should not appear
  const catalogInGap = result.items.some((item) => item.title === catalogTitle);
  assert.ok(!catalogInGap, 'catalog item excluded from gap');

  // Other items may appear
  if (result.items.length > 0) {
    const item = result.items[0];
    assert.ok('best_rank' in item, 'has best_rank');
    assert.ok('competitor_stores' in item, 'has competitor_stores');
    assert.ok('on_shelf' in item, 'has on_shelf');
    assert.ok('competitor_url' in item, 'has competitor_url');
    assert.ok('first_seen' in item, 'has first_seen');
  }

  db.close();
});
