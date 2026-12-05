import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { mintPluginToken } from '../server/intake/run.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function call(url, { method = 'GET', token, adminPass, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (adminPass) headers['x-admin-password'] = adminPass;
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('R45: plugin /spy/finds auth — 401 without token', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r45-auth-'));
  const db = openDatabase({ dataDir: dir });
  const server = await listen(createApp(db));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await call(`${base}/plugin/v1/spy/finds`, { method: 'POST', body: { shop_url: 'https://shop123.1688.com/', finds: [] } });
    assert.equal(r.status, 401);
  } finally {
    server.close();
    db.close();
  }
});

test('R45: plugin /spy/finds — auto-create supplier, insert find; added=1', async () => {
  const prevAdmin = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = 'test-admin';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r45-add-'));
  const db = openDatabase({ dataDir: dir });
  const { token } = mintPluginToken(db, 'test');
  const server = await listen(createApp(db));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await call(`${base}/plugin/v1/spy/finds`, {
      method: 'POST',
      token,
      body: {
        shop_url: 'https://shop999.1688.com/page/offerlist.htm',
        finds: [{
          offer_url: 'https://detail.1688.com/offer/99900000001.html',
          title: 'Blue coat',
          image_url: 'https://cbu01.alicdn.com/coat.jpg',
          price_cny: 55,
          sales_30d: 100,
          sort_source: 'sales',
        }],
      },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.added, 1);
    assert.equal(r.data.updated, 0);
    assert.equal(r.data.finds.length, 1);
    // Supplier auto-created
    const sup = db.prepare('SELECT * FROM spy_suppliers WHERE host = ?').get('shop999.1688.com');
    assert.ok(sup, 'supplier should be auto-created');
  } finally {
    process.env.ADMIN_PASSWORD = prevAdmin;
    server.close();
    db.close();
  }
});

test('R45: plugin /spy/finds — same offer twice in one payload dedupes; added=1 updated=1', async () => {
  const prevAdmin = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = 'test-admin';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r45-dedup-'));
  const db = openDatabase({ dataDir: dir });
  const { token } = mintPluginToken(db, 'test');
  const server = await listen(createApp(db));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Two URLs that canonicalize to the same offer
    const r = await call(`${base}/plugin/v1/spy/finds`, {
      method: 'POST',
      token,
      body: {
        shop_url: 'https://shop888.1688.com/page/offerlist.htm',
        finds: [
          { offer_url: 'https://detail.1688.com/offer/88800000001.html?spm=a.b', title: 'Red coat', price_cny: 40, sort_source: 'sales' },
          { offer_url: 'https://detail.1688.com/offer/88800000001.html', title: 'Red coat', price_cny: 40, sort_source: 'sales' },
        ],
      },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.added, 1);
    assert.equal(r.data.updated, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM spy_finds').get().n, 1);
  } finally {
    process.env.ADMIN_PASSWORD = prevAdmin;
    server.close();
    db.close();
  }
});

test('R45: plugin /spy/finds — second POST of same offer; added=0 updated=1', async () => {
  const prevAdmin = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = 'test-admin';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r45-2nd-'));
  const db = openDatabase({ dataDir: dir });
  const { token } = mintPluginToken(db, 'test');
  const server = await listen(createApp(db));
  const base = `http://127.0.0.1:${server.address().port}`;
  const offer = {
    offer_url: 'https://detail.1688.com/offer/77700000001.html',
    title: 'Green coat',
    price_cny: 35,
    sort_source: 'newest',
  };
  try {
    await call(`${base}/plugin/v1/spy/finds`, { method: 'POST', token, body: { shop_url: 'https://shop777.1688.com/', finds: [offer] } });
    const r2 = await call(`${base}/plugin/v1/spy/finds`, { method: 'POST', token, body: { shop_url: 'https://shop777.1688.com/', finds: [offer] } });
    assert.equal(r2.status, 201);
    assert.equal(r2.data.added, 0);
    assert.equal(r2.data.updated, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM spy_finds').get().n, 1);
  } finally {
    process.env.ADMIN_PASSWORD = prevAdmin;
    server.close();
    db.close();
  }
});

test('R45 (r55 update): bot /spy/finds auto-creates supplier — 201', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r45-bot-'));
  const db = openDatabase({ dataDir: dir });
  const app = createApp(db);
  const server = await listen(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  const { getSetting } = await import('../server/db.js');
  const key = getSetting(db, 'bot_api_key');
  try {
    // r55: supplier is auto-created from supplier_ref hostname
    const r = await call(`${base}/bot/v1/spy/finds`, {
      method: 'POST',
      token: key,
      body: { offer_url: 'https://detail.1688.com/offer/55500000001.html', supplier_ref: 'unknownshop.1688.com', title: 'Coat' },
    });
    assert.equal(r.status, 201);
    assert.ok(r.data.finds?.length > 0, 'find created');
  } finally {
    server.close();
    db.close();
  }
});

test('R45: GET /api/spy/finds hides imported and dismissed by default', async () => {
  const prevAdmin = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = 'test-admin';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r45-list-'));
  const db = openDatabase({ dataDir: dir });
  const { token } = mintPluginToken(db, 'test');
  const server = await listen(createApp(db));
  const base = `http://127.0.0.1:${server.address().port}`;
  const adminAuth = { adminPass: 'test-admin' };

  try {
    // Insert 3 finds via plugin
    const shopBody = {
      shop_url: 'https://shop444.1688.com/page/offerlist.htm',
      finds: [
        { offer_url: 'https://detail.1688.com/offer/44400000001.html', title: 'A', price_cny: 30, sort_source: 'newest' },
        { offer_url: 'https://detail.1688.com/offer/44400000002.html', title: 'B', price_cny: 32, sort_source: 'sales' },
        { offer_url: 'https://detail.1688.com/offer/44400000003.html', title: 'C', price_cny: 28, sort_source: 'comprehensive' },
      ],
    };
    const addR = await call(`${base}/plugin/v1/spy/finds`, { method: 'POST', token, body: shopBody });
    assert.equal(addR.status, 201);
    assert.equal(addR.data.added, 3);

    const findIdA = db.prepare("SELECT id FROM spy_finds WHERE title = 'A'").get().id;
    const findIdB = db.prepare("SELECT id FROM spy_finds WHERE title = 'B'").get().id;

    // Default list: all 3 visible (status=new)
    const list1 = await call(`${base}/api/spy/finds?store=adler-bay`, adminAuth);
    assert.equal(list1.status, 200);
    assert.equal(list1.data.finds.length, 3);

    // Import find A
    const importR = await call(`${base}/api/spy/finds/import`, { method: 'POST', ...adminAuth, body: { ids: [findIdA], store: 'adler-bay' } });
    assert.equal(importR.status, 201);
    assert.equal(importR.data.imported.length, 1);
    // A is gone from default list
    const list2 = await call(`${base}/api/spy/finds?store=adler-bay`, adminAuth);
    assert.equal(list2.data.finds.length, 2);
    // intake_jobs row exists
    const job = db.prepare('SELECT * FROM intake_jobs WHERE url_key LIKE ?').get('%44400000001%');
    assert.ok(job, 'intake_jobs row should exist for imported find');

    // Dismiss find B
    const dismissR = await call(`${base}/api/spy/finds/dismiss`, { method: 'POST', ...adminAuth, body: { ids: [findIdB] } });
    assert.equal(dismissR.status, 200);
    assert.equal(dismissR.data.dismissed.length, 1);
    // B is gone too
    const list3 = await call(`${base}/api/spy/finds?store=adler-bay`, adminAuth);
    assert.equal(list3.data.finds.length, 1);
    // No new intake job for B
    const jobB = db.prepare('SELECT * FROM intake_jobs WHERE url_key LIKE ?').get('%44400000002%');
    assert.ok(!jobB, 'dismissed find must not create an intake job');

    // ?status=all shows all 3
    const listAll = await call(`${base}/api/spy/finds?store=adler-bay&status=all`, adminAuth);
    assert.equal(listAll.data.finds.length, 3);

    // sort_source filter
    const listNewest = await call(`${base}/api/spy/finds?store=adler-bay&status=all&sort_source=newest`, adminAuth);
    assert.ok(listNewest.data.finds.every((f) => f.sort_source === 'newest'));
    const listSales = await call(`${base}/api/spy/finds?store=adler-bay&status=all&sort_source=sales`, adminAuth);
    assert.ok(listSales.data.finds.every((f) => f.sort_source === 'sales'));
  } finally {
    process.env.ADMIN_PASSWORD = prevAdmin;
    server.close();
    db.close();
  }
});

test('R45: plugin /spy/finds — 400 if over 200 finds', async () => {
  const prevAdmin = process.env.ADMIN_PASSWORD;
  process.env.ADMIN_PASSWORD = 'test-admin';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r45-limit-'));
  const db = openDatabase({ dataDir: dir });
  const { token } = mintPluginToken(db, 'test');
  const server = await listen(createApp(db));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const finds = Array.from({ length: 201 }, (_, i) => ({
      offer_url: `https://detail.1688.com/offer/${33300000000 + i}.html`,
      title: `Item ${i}`,
      price_cny: 20,
      sort_source: 'comprehensive',
    }));
    const r = await call(`${base}/plugin/v1/spy/finds`, { method: 'POST', token, body: { shop_url: 'https://shop333.1688.com/', finds } });
    assert.equal(r.status, 400);
  } finally {
    process.env.ADMIN_PASSWORD = prevAdmin;
    server.close();
    db.close();
  }
});

test('R45: static — manifest 1.8.1, shop-scan.js listed, FindsPage has Import N / Dismiss N / Select all, no old import path', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension-brandr/manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.8.1');
  assert.ok(
    manifest.content_scripts.some((cs) => cs.js && cs.js.includes('shop-scan.js')),
    'shop-scan.js must be in content_scripts',
  );

  const findsPageSrc = fs.readFileSync(path.join(root, 'src/FindsPage.jsx'), 'utf8');
  assert.match(findsPageSrc, /Import \{selected\.size\}|Import N|importSelected/, 'FindsPage must have Import N button');
  assert.match(findsPageSrc, /Dismiss \{selected\.size\}|Dismiss N|dismissSelected/, 'FindsPage must have Dismiss N button');
  assert.match(findsPageSrc, /Select all|toggleAll/, 'FindsPage must have Select all');
  assert.doesNotMatch(findsPageSrc, /\/api\/spy\/finds\/\$\{.*id.*\}\/import/, 'FindsPage must not use old per-find import path');
});
