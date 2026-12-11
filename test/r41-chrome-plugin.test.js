/**
 * R41 chrome plugin: server import-check + static source assertions.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { mintPluginToken } from '../server/intake/run.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function call(url, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function cleanup(server, db, dir) {
  try { server?.close(); } catch (_) {}
  try { db?.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
}

// ── Server tests ──────────────────────────────────────────────────────────────

test('import-check: 401 without plugin token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r41-'));
  const db = openDatabase({ dataDir: dir });
  let server;
  try {
    server = await listen(createApp(db));
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await call(`${base}/plugin/v1/import-check?offerId=12345678901`);
    assert.equal(r.status, 401);
  } finally {
    cleanup(server, db, dir);
  }
});

test('import-check: offer only in intake_jobs returns imported: true for that store', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r41-'));
  const db = openDatabase({ dataDir: dir });
  let server;
  try {
    const minted = mintPluginToken(db, 'r41 test');
    const offerId = '99887766554433';
    const urlKey = `offer:${offerId}`;
    const stamp = new Date().toISOString();
    db.prepare(`INSERT INTO intake_jobs
      (id, store_slug, url, url_key, lane, payload_json, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      'job-r41-1', 'adler-house',
      `https://detail.1688.com/offer/${offerId}.html`,
      urlKey, 'done', '{}', stamp, stamp
    );
    db.prepare(`UPDATE intake_jobs SET shopify_product_id = ? WHERE id = ?`)
      .run('gid://shopify/Product/111', 'job-r41-1');
    server = await listen(createApp(db));
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await call(
      `${base}/plugin/v1/import-check?offerId=${offerId}&storeId=adler-house`,
      { token: minted.token }
    );
    assert.equal(r.status, 200);
    assert.equal(r.data.imported, true);
    const stores = r.data.stores;
    assert.ok(Array.isArray(stores));
    const house = stores.find((s) => s.storeId === 'adler-house');
    assert.ok(house, 'adler-house entry must be present');
    assert.equal(house.imported, true);
  } finally {
    cleanup(server, db, dir);
  }
});

test('import-check: offer only in product_link_index → House imported, Bay not', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r41-'));
  const db = openDatabase({ dataDir: dir });
  let server;
  try {
    const minted = mintPluginToken(db, 'r41 test');
    const offerId = '88776655443322';
    db.prepare(`INSERT OR IGNORE INTO product_link_index
      (store_slug, shopify_product_id, handle, title, status, offer_id, supplier_url, indexed_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      'adler-house', 'gid://shopify/Product/222', 'test-handle-r41',
      'Test Product R41', 'DRAFT', offerId,
      `https://detail.1688.com/offer/${offerId}.html`,
      new Date().toISOString()
    );
    server = await listen(createApp(db));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Querying with storeId=adler-house
    const r1 = await call(
      `${base}/plugin/v1/import-check?offerId=${offerId}&storeId=adler-house`,
      { token: minted.token }
    );
    assert.equal(r1.status, 200);
    assert.equal(r1.data.imported, true);
    const house = r1.data.stores.find((s) => s.storeId === 'adler-house');
    assert.ok(house?.imported, 'adler-house should be imported via lookup');
    assert.equal(house.source, 'lookup');

    // adler-bay should be present but not imported
    const bay = r1.data.stores.find((s) => s.storeId === 'adler-bay');
    assert.ok(bay, 'adler-bay must be present in stores list');
    assert.equal(bay.imported, false);

    // top-level imported follows storeId
    const r2 = await call(
      `${base}/plugin/v1/import-check?offerId=${offerId}&storeId=adler-bay`,
      { token: minted.token }
    );
    assert.equal(r2.data.imported, false);
  } finally {
    cleanup(server, db, dir);
  }
});

test('import-check: offer only in candidates.supplier_url → hit for that store', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r41-'));
  const db = openDatabase({ dataDir: dir });
  let server;
  try {
    const minted = mintPluginToken(db, 'r41 test');
    const offerId = '77665544332211';
    const stamp = new Date().toISOString();
    db.prepare(`INSERT OR IGNORE INTO candidates
      (id, store_slug, supplier_url, supplier_image_url, cost_cny, keyword_title, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(
      'cand-r41-1', 'adler-house',
      `https://detail.1688.com/offer/${offerId}.html`,
      '', 50, '', 'candidate', stamp, stamp
    );
    server = await listen(createApp(db));
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await call(
      `${base}/plugin/v1/import-check?offerId=${offerId}&storeId=adler-house`,
      { token: minted.token }
    );
    assert.equal(r.status, 200);
    const house = r.data.stores.find((s) => s.storeId === 'adler-house');
    assert.ok(house, 'adler-house must be present');
    assert.equal(house.imported, true);
    assert.equal(house.source, 'candidate');
  } finally {
    cleanup(server, db, dir);
  }
});

test('import-check: unknown offer → every store listed, all imported: false', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r41-'));
  const db = openDatabase({ dataDir: dir });
  let server;
  try {
    const minted = mintPluginToken(db, 'r41 test');
    const offerId = '11223344556677';
    server = await listen(createApp(db));
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await call(`${base}/plugin/v1/import-check?offerId=${offerId}`, { token: minted.token });
    assert.equal(r.status, 200);
    assert.equal(r.data.imported, false);
    const stores = r.data.stores;
    assert.ok(Array.isArray(stores));
    assert.ok(stores.length >= 2, `expected >=2 stores, got ${stores.length}`);
    assert.ok(stores.every((s) => s.imported === false), 'all stores should be not imported');
  } finally {
    cleanup(server, db, dir);
  }
});

test('import-check: batch offerIds query returns results per id', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r41-'));
  const db = openDatabase({ dataDir: dir });
  let server;
  try {
    const minted = mintPluginToken(db, 'r41 test');
    const offerId1 = '55443322119988';
    const offerId2 = '44332211998877';
    const stamp = new Date().toISOString();
    db.prepare(`INSERT INTO intake_jobs
      (id, store_slug, url, url_key, lane, payload_json, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      'job-batch-1', 'adler-house',
      `https://detail.1688.com/offer/${offerId1}.html`,
      `offer:${offerId1}`, 'done', '{}', stamp, stamp
    );
    server = await listen(createApp(db));
    const base = `http://127.0.0.1:${server.address().port}`;
    const r = await call(
      `${base}/plugin/v1/import-check?offerIds=${offerId1},${offerId2}`,
      { token: minted.token }
    );
    assert.equal(r.status, 200);
    assert.ok(r.data.results, 'results key must be present');
    assert.equal(r.data.results[offerId1].imported, true);
    assert.equal(r.data.results[offerId2].imported, false);
  } finally {
    cleanup(server, db, dir);
  }
});

// ── Static source file assertions ─────────────────────────────────────────────

describe('static: manifest 1.9.2, no side panel', () => {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(root, 'extension-brandr/manifest.json'), 'utf8')
  );

  test('version is 1.9.2', () => {
    assert.equal(manifest.version, '1.9.2');
  });

  test('no side_panel key', () => {
    assert.ok(!manifest.side_panel, 'side_panel key must be absent');
  });

  test('no sidePanel permission', () => {
    assert.ok(
      !(manifest.permissions || []).includes('sidePanel'),
      'sidePanel permission must be absent'
    );
  });

  test('loads 1688-variant-normalize.js and import-dock-variants.js', () => {
    const cs = manifest.content_scripts[1].js;
    assert.ok(cs.includes('1688-variant-normalize.js'));
    assert.ok(cs.includes('import-dock-variants.js'));
  });

  test('sidepanel.html and sidepanel.js are gone', () => {
    assert.ok(!fs.existsSync(path.join(root, 'extension-brandr/sidepanel.html')));
    assert.ok(!fs.existsSync(path.join(root, 'extension-brandr/sidepanel.js')));
  });
});

describe('static: import-dock.js layouts are only minimized + sticky card', () => {
  const dockJs = fs.readFileSync(
    path.join(root, 'extension-brandr/import-dock.js'), 'utf8'
  );

  test('no OPEN_SIDE_PANEL in import-dock.js', () => {
    assert.doesNotMatch(dockJs, /OPEN_SIDE_PANEL/);
  });

  test("no 'side-panel' layout string", () => {
    assert.doesNotMatch(dockJs, /'side-panel'/);
  });

  test('no is-floating class manipulation', () => {
    assert.doesNotMatch(dockJs, /is-floating/);
  });
});

describe('static: content.js uses await res.json() for hub import-check', () => {
  const contentJs = fs.readFileSync(
    path.join(root, 'extension-brandr/content.js'), 'utf8'
  );

  test('no res.data || res pattern for hub check', () => {
    assert.doesNotMatch(contentJs, /res\.data \|\| res/);
  });

  test('uses await res.json() for hub check', () => {
    assert.match(contentJs, /data = await res\.json\(\)/);
  });

  test('no SIDEPANEL_STATE message', () => {
    assert.doesNotMatch(contentJs, /SIDEPANEL_STATE/);
  });
});

describe('static: SIZE_MAP includes 7XL and 8XL', () => {
  const normalizeJs = fs.readFileSync(
    path.join(root, 'extension-brandr/1688-variant-normalize.js'), 'utf8'
  );

  test('SIZE_MAP has 7XL', () => {
    assert.match(normalizeJs, /'7XL'/);
  });

  test('SIZE_MAP has 8XL', () => {
    assert.match(normalizeJs, /'8XL'/);
  });
});
