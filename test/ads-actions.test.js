import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { mock } from 'node:test';
import { openDatabase } from '../server/db.js';
import { setDraft, setExcluded } from '../server/ads/actions.js';
import { mockFetch } from '../server/ads/mock.js';
import { syncStore } from '../server/ads/sync.js';

process.env.ADS_MOCK = '1';

// Pin the clock like ads-filters.test.js: mock data is seeded per (product:date).
mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-12T12:00:00-05:00').getTime() });

const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-actions-')) });
await syncStore(db, 'adler-house', { backfill: true, fetchImpl: mockFetch });

// A fetch that records every call before delegating to the deterministic mock.
function recorder() {
  const calls = [];
  const doFetch = (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    return mockFetch(url, init);
  };
  return { calls, doFetch };
}

test('setDraft sends exactly status "draft" over REST and updates the local row', async () => {
  const { calls, doFetch } = recorder();
  const results = await setDraft(db, 'adler-house', ['1001', '1002'], { fetchImpl: doFetch });

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.method, 'PUT');
    assert.match(call.url, /\/admin\/api\/[\d-]+\/products\/\d+\.json$/);
    assert.deepEqual(Object.keys(call.body), ['product']);
    assert.equal(call.body.product.status, 'draft', 'status is hard-coded to draft');
  }
  assert.deepEqual(results.map((row) => row.ok), [true, true]);

  const row = db.prepare(`SELECT status FROM ads_products WHERE store_slug = 'adler-house' AND product_id = '1001'`).get();
  assert.equal(row.status, 'DRAFT');
  const log = db.prepare(`SELECT * FROM ads_actions WHERE product_id = '1001' AND action = 'draft'`).all();
  assert.ok(log.length >= 1 && log.every((entry) => entry.ok === 1 && entry.dry_run === 0));
});

test('exclude dry run touches nothing on the network and previews current → next', async () => {
  const { calls, doFetch } = recorder();
  const result = await setExcluded(db, 'adler-house', ['1003', '1005'], { excluded: true, dryRun: true, fetchImpl: doFetch });

  assert.equal(calls.length, 0, 'dry run must not fetch');
  assert.equal(result.dry_run, true);
  assert.equal(result.namespace, 'mm-google-shopping');
  assert.equal(result.key, 'custom_label_4');
  assert.equal(result.value, 'exclude');
  const preview = Object.fromEntries(result.rows.map((row) => [row.product_id, row]));
  assert.equal(preview['1003'].current, '—', '1003 is not excluded yet');
  assert.equal(preview['1005'].current, 'exclude', '1005 is already excluded');
  assert.equal(preview['1003'].next, 'exclude');
  const log = db.prepare(`SELECT * FROM ads_actions WHERE product_id = '1003' AND action = 'exclude' AND dry_run = 1`).all();
  assert.equal(log.length, 1);
});

test('exclude confirm writes the metafield via metafieldsSet and flips the local flag', async () => {
  const { calls, doFetch } = recorder();
  const result = await setExcluded(db, 'adler-house', ['1003'], { excluded: true, dryRun: false, fetchImpl: doFetch });

  assert.equal(result.dry_run, false);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /graphql\.json$/);
  assert.match(calls[0].body.query, /metafieldsSet/);
  const fields = calls[0].body.variables.metafields;
  assert.deepEqual(fields, [{
    ownerId: 'gid://shopify/Product/1003',
    namespace: 'mm-google-shopping',
    key: 'custom_label_4',
    type: 'single_line_text_field',
    value: 'exclude',
  }]);
  assert.deepEqual(result.results, [{ product_id: '1003', ok: true }]);
  const row = db.prepare(`SELECT excluded FROM ads_products WHERE store_slug = 'adler-house' AND product_id = '1003'`).get();
  assert.equal(row.excluded, 1);
});

test('include writes the value "include" — the metafield is never deleted', async () => {
  const { calls, doFetch } = recorder();
  const result = await setExcluded(db, 'adler-house', ['1005'], { excluded: false, dryRun: false, fetchImpl: doFetch });

  assert.equal(calls.length, 1);
  assert.ok(!/[dD]elete/.test(calls[0].body.query), 'no delete mutation anywhere');
  assert.equal(calls[0].body.variables.metafields[0].value, 'include');
  assert.deepEqual(result.results, [{ product_id: '1005', ok: true }]);
  const row = db.prepare(`SELECT excluded FROM ads_products WHERE store_slug = 'adler-house' AND product_id = '1005'`).get();
  assert.equal(row.excluded, 0);
});

test('draft route rejects any body that carries a status, and requires confirm', async () => {
  const { createApp } = await import('../server/app.js');
  const app = createApp(db);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (pathname, body) => {
    const response = await fetch(base + pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    // Top-level status: refused.
    const top = await post('/api/ads/products/draft', { store: 'adler-house', ids: ['1006'], confirm: true, status: 'active' });
    assert.equal(top.status, 400);
    // Nested status: refused too.
    const nested = await post('/api/ads/products/draft', { store: 'adler-house', ids: ['1006'], confirm: true, product: { status: 'active' } });
    assert.equal(nested.status, 400);
    // No confirm: refused.
    const unconfirmed = await post('/api/ads/products/draft', { store: 'adler-house', ids: ['1006'] });
    assert.equal(unconfirmed.status, 400);
    // The honest call works and sets Draft.
    const ok = await post('/api/ads/products/draft', { store: 'adler-house', ids: ['1006'], confirm: true });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.results, [{ product_id: '1006', ok: true }]);
    const row = db.prepare(`SELECT status FROM ads_products WHERE store_slug = 'adler-house' AND product_id = '1006'`).get();
    assert.equal(row.status, 'DRAFT');

    // Exclude route: dry run returns rows, no ids is a 400.
    const dry = await post('/api/ads/products/exclude', { store: 'adler-house', ids: ['1007'], dry_run: true });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.dry_run, true);
    assert.equal(dry.body.rows[0].product_id, '1007');
    assert.equal((await post('/api/ads/products/exclude', { store: 'adler-house', ids: [] })).status, 400);
    // A live exclude without confirm is refused.
    assert.equal((await post('/api/ads/products/exclude', { store: 'adler-house', ids: ['1007'] })).status, 400);
  } finally {
    server.close();
  }
});

test('static guard: ads server code never activates, deletes or strips (spec §12)', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'ads');
  const banned = [
    /status:\s*['"`]active['"`]/, // lowercase only — uppercase 'ACTIVE' filter comparisons are fine
    /status=active/,
    /SET\s+status\s*=\s*'ACTIVE'/i,
    /productDelete/,
    /metafieldDelete/,
    /metafieldsDelete/,
  ];
  for (const name of fs.readdirSync(dir)) {
    const text = fs.readFileSync(path.join(dir, name), 'utf8');
    for (const pattern of banned) {
      assert.ok(!pattern.test(text), `${name} must not match ${pattern}`);
    }
  }
});
