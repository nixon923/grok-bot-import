import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { mintPluginToken, revokePluginToken } from '../server/intake/run.js';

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

test('BRANDR plugin routes: token auth, stores, scenes, multi-store import', async () => {
  const prevMock = process.env.IMPORT_V2_MOCK;
  const prevAdmin = process.env.ADMIN_PASSWORD;
  process.env.IMPORT_V2_MOCK = '1';
  process.env.ADMIN_PASSWORD = 'admin-test-pass';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-plugin-'));
  const db = openDatabase({ dataDir: dir });
  const minted = mintPluginToken(db, 'test plugin');
  const server = await listen(createApp(db));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // No token / bad token → 401 (no admin password needed on plugin routes)
    assert.equal((await call(`${base}/plugin/v1/ping`)).status, 401);
    assert.equal((await call(`${base}/plugin/v1/stores`, { token: 'nope' })).status, 401);
    assert.equal((await call(`${base}/plugin/v1/import`, { method: 'POST', body: {} })).status, 401);
    // Desk route still wants the admin password, even with a plugin token
    assert.equal((await call(`${base}/api/v2/import`, { method: 'POST', token: minted.token, body: {} })).status, 401);

    const ping = await call(`${base}/plugin/v1/ping`, { token: minted.token });
    assert.equal(ping.status, 200);
    assert.equal(ping.data.actor, 'plugin');

    const stores = await call(`${base}/plugin/v1/stores`, { token: minted.token });
    assert.equal(stores.status, 200);
    assert.ok(Array.isArray(stores.data.stores));
    assert.ok(stores.data.stores.length > 0);
    const slug = stores.data.stores[0].slug;
    assert.ok(slug);
    // Never leak store secrets to the plugin
    assert.equal(JSON.stringify(stores.data).includes('access_token'), false);

    const scenes = await call(`${base}/plugin/v1/prompts/scenes?path=WOMEN`, { token: minted.token });
    assert.equal(scenes.status, 200);
    assert.ok(Array.isArray(scenes.data.scenes));

    assert.equal((await call(`${base}/plugin/v1/import`, { method: 'POST', token: minted.token, body: { stores: [] } })).status, 400);
    const unknown = await call(`${base}/plugin/v1/import`, { method: 'POST', token: minted.token, body: { stores: ['no-such-store'] } });
    assert.equal(unknown.status, 400);
    assert.match(unknown.data.error, /Unknown store/);

    const ok = await call(`${base}/plugin/v1/import`, {
      method: 'POST',
      token: minted.token,
      body: {
        url: 'https://detail.1688.com/offer/7001234567.html',
        offer_id: '7001234567',
        source: 'desk-spoof',
        stores: [slug],
        settings: { generate: false },
        scraped: { title: 'Wool coat', images: ['https://example.com/a.jpg'] },
      },
    });
    assert.equal(ok.status, 200);
    assert.match(ok.data.group_id, /^ig_/);
    assert.equal(ok.data.jobs.length, 1);
    const group = db.prepare('SELECT source FROM import_groups WHERE id = ?').get(ok.data.group_id);
    assert.equal(group.source, 'plugin');

    // import-check: the imported product should be found (exists in a non-failed lane)
    const check = await call(`${base}/plugin/v1/import-check?storeId=${slug}&offerId=7001234567`, { token: minted.token });
    assert.equal(check.status, 200);
    assert.equal(check.data.imported, true); // exists in a non-failed lane
    assert.ok('status' in check.data);

    // import-check: unknown offer → not imported
    const checkNone = await call(`${base}/plugin/v1/import-check?storeId=${slug}&offerId=9999999999`, { token: minted.token });
    assert.equal(checkNone.status, 200);
    assert.equal(checkNone.data.imported, false);

    // import-check: no auth → 401
    assert.equal((await call(`${base}/plugin/v1/import-check?storeId=${slug}&offerId=7001234567`)).status, 401);

    revokePluginToken(db, minted.id);
    assert.equal((await call(`${base}/plugin/v1/ping`, { token: minted.token })).status, 401);
    await new Promise((r) => setTimeout(r, 50));
  } finally {
    server.close();
    if (prevMock === undefined) delete process.env.IMPORT_V2_MOCK; else process.env.IMPORT_V2_MOCK = prevMock;
    if (prevAdmin === undefined) delete process.env.ADMIN_PASSWORD; else process.env.ADMIN_PASSWORD = prevAdmin;
  }
});

test('BRANDR extension targets the hub by default and keeps the original local path', () => {
  const ext = path.join(root, 'extension-brandr');
  const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  assert.ok(manifest.host_permissions.includes('https://moarbrands.com/*'));
  assert.ok(manifest.host_permissions.includes('http://localhost:3002/*'));
  const scripts = manifest.content_scripts[1].js;
  assert.ok(scripts.includes('shoe-eu-parse.js'), 'shoe EU parser script loaded');
  assert.ok(scripts.indexOf('brandr-api.js') < scripts.indexOf('import-dock-tags.js'));
  assert.ok(scripts.indexOf('brandr-api.js') < scripts.indexOf('content.js'));

  const config = fs.readFileSync(path.join(ext, 'brandr-config.js'), 'utf8');
  assert.match(config, /importMode: 'hub'/);
  assert.match(config, /hubBaseUrl: 'https:\/\/moarbrands\.com'/);
  assert.match(config, /localBaseUrl: 'http:\/\/localhost:3002'/);

  const bg = fs.readFileSync(path.join(ext, 'background.js'), 'utf8');
  // Same endpoint as the original local plugin
  assert.match(bg, /'\/api\/pipeline\/listings\/from-extension-product'/);
  assert.match(bg, /'\/plugin\/v1\/import'/);
  assert.match(bg, /Local app not reachable at/);

  for (const file of fs.readdirSync(ext).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(ext, file), 'utf8');
    assert.equal(/npm run (dev|server)/.test(src), false, `${file} still tells the user to run npm`);
    if (!['brandr-config.js'].includes(file)) {
      assert.equal(/fetch\(\s*['`]http:\/\/localhost/.test(src), false, `${file} hard-codes a localhost fetch`);
    }
  }
});
