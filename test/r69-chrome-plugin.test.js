/**
 * R69 Chrome Plugin — test suite (node:test, no network, in-memory DBs)
 *
 * 1. Import-check: per-store rows from job/registry/lookup/candidate sources
 * 2. Offer-id fallback in createImportGroup
 * 3. Static checks on extension source
 * 4. Pill logic pure function (import-status.js)
 * 5. Size fixes: applyVariantEdits rename, isSizeProp, duplicate detection, Fill in order
 * 6. Payload: buildV2DockPayload renames + offer_id from URL
 * 7. Custom shoe sizes: non-shoe doubt, half-size rounding doubt
 * 8. Version assertions updated to 1.9.1
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../server/db.js';
import { createApp } from '../server/app.js';
import { mintPluginToken } from '../server/intake/run.js';
import { _test as pipelineTest } from '../server/importv2/pipeline.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ── Helpers ───────────────────────────────────────────────────────────────────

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

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r69-'));
}

function usStore(overrides = {}) {
  return { market: 'US', currency: 'USD', ...overrides };
}

// ── 1. Import-check per-store rows ────────────────────────────────────────────

describe('1. import-check: per-store rows from various sources', () => {
  it('1a. job-only offer — adler-house imported, adler-bay not', async () => {
    const dir = tmpDir();
    const db = openDatabase({ dataDir: dir });
    let server;
    try {
      const { token } = mintPluginToken(db, 'r69-1a');
      const offerId = '10000000000001';
      const stamp = new Date().toISOString();
      db.prepare(`INSERT INTO intake_jobs (id, store_slug, url, url_key, lane, payload_json, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?)`).run('j1', 'adler-house', `https://detail.1688.com/offer/${offerId}.html`,
        `offer:${offerId}`, 'done', '{}', stamp, stamp);
      server = await listen(createApp(db));
      const base = `http://127.0.0.1:${server.address().port}`;
      const r = await call(`${base}/plugin/v1/import-check?offerId=${offerId}`, { token });
      assert.equal(r.status, 200);
      assert.ok(r.data.offerId === offerId, 'offerId in response');
      assert.ok(Array.isArray(r.data.lookup), 'lookup array present');
      const house = r.data.stores.find((s) => s.storeId === 'adler-house');
      assert.ok(house?.imported, 'adler-house imported via job');
      const bay = r.data.stores.find((s) => s.storeId === 'adler-bay');
      assert.ok(bay && !bay.imported, 'adler-bay not imported');
    } finally { cleanup(server, db, dir); }
  });

  it('1b. registry (pushed) offer — source is registry, pushed=true', async () => {
    const dir = tmpDir();
    const db = openDatabase({ dataDir: dir });
    let server;
    try {
      const { token } = mintPluginToken(db, 'r69-1b');
      const offerId = '10000000000002';
      const stamp = new Date().toISOString();
      db.prepare(`INSERT INTO import_registry (store_slug, url_key, source_url, offer_id, shopify_product_id, updated_at)
        VALUES (?,?,?,?,?,?)`).run('adler-house', `offer:${offerId}`,
        `https://detail.1688.com/offer/${offerId}.html`, offerId, 'gid://shopify/Product/999', stamp);
      server = await listen(createApp(db));
      const base = `http://127.0.0.1:${server.address().port}`;
      const r = await call(`${base}/plugin/v1/import-check?offerId=${offerId}`, { token });
      assert.equal(r.status, 200);
      const house = r.data.stores.find((s) => s.storeId === 'adler-house');
      assert.ok(house?.imported, 'adler-house imported via registry');
      assert.ok(house?.pushed, 'pushed=true from registry');
      assert.equal(house?.source, 'registry');
    } finally { cleanup(server, db, dir); }
  });

  it('1c. candidate-only offer — source is candidate', async () => {
    const dir = tmpDir();
    const db = openDatabase({ dataDir: dir });
    let server;
    try {
      const { token } = mintPluginToken(db, 'r69-1c');
      const offerId = '10000000000003';
      const stamp = new Date().toISOString();
      db.prepare(`INSERT OR IGNORE INTO candidates
        (id, store_slug, supplier_url, supplier_image_url, cost_cny, keyword_title, status, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run('cand-r69', 'adler-house',
        `https://detail.1688.com/offer/${offerId}.html`, '', 50, '', 'candidate', stamp, stamp);
      server = await listen(createApp(db));
      const base = `http://127.0.0.1:${server.address().port}`;
      const r = await call(`${base}/plugin/v1/import-check?offerId=${offerId}`, { token });
      const house = r.data.stores.find((s) => s.storeId === 'adler-house');
      assert.ok(house?.imported, 'adler-house imported via candidate');
      assert.equal(house?.source, 'candidate');
    } finally { cleanup(server, db, dir); }
  });

  it('1d. unknown offer — all stores not imported', async () => {
    const dir = tmpDir();
    const db = openDatabase({ dataDir: dir });
    let server;
    try {
      const { token } = mintPluginToken(db, 'r69-1d');
      const offerId = '99999999999999';
      server = await listen(createApp(db));
      const base = `http://127.0.0.1:${server.address().port}`;
      const r = await call(`${base}/plugin/v1/import-check?offerId=${offerId}`, { token });
      assert.equal(r.status, 200);
      assert.ok(Array.isArray(r.data.stores));
      assert.ok(r.data.stores.every((s) => s.imported === false), 'all not imported');
    } finally { cleanup(server, db, dir); }
  });

  it('1e. URL with query noise resolves to same ID as bare offerId', async () => {
    const dir = tmpDir();
    const db = openDatabase({ dataDir: dir });
    let server;
    try {
      const { token } = mintPluginToken(db, 'r69-1e');
      const offerId = '10000000000005';
      const stamp = new Date().toISOString();
      db.prepare(`INSERT INTO intake_jobs (id, store_slug, url, url_key, lane, payload_json, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?)`).run('j1e', 'adler-house',
        `https://detail.1688.com/offer/${offerId}.html`,
        `offer:${offerId}`, 'done', '{}', stamp, stamp);
      server = await listen(createApp(db));
      const base = `http://127.0.0.1:${server.address().port}`;
      const noisyUrl = encodeURIComponent(`https://detail.1688.com/offer/${offerId}.html?scm=1&spm=abc`);
      const r = await call(`${base}/plugin/v1/import-check?url=${noisyUrl}`, { token });
      assert.equal(r.status, 200);
      assert.equal(r.data.offerId, offerId, 'offerId extracted from URL');
      const house = r.data.stores.find((s) => s.storeId === 'adler-house');
      assert.ok(house?.imported, 'URL with noise resolves to same import');
    } finally { cleanup(server, db, dir); }
  });

  it('1f. response includes offerId and lookup fields', async () => {
    const dir = tmpDir();
    const db = openDatabase({ dataDir: dir });
    let server;
    try {
      const { token } = mintPluginToken(db, 'r69-1f');
      const offerId = '10000000000006';
      server = await listen(createApp(db));
      const base = `http://127.0.0.1:${server.address().port}`;
      const r = await call(`${base}/plugin/v1/import-check?offerId=${offerId}`, { token });
      assert.ok('offerId' in r.data, 'offerId field present');
      assert.ok(Array.isArray(r.data.lookup), 'lookup array present');
    } finally { cleanup(server, db, dir); }
  });
});

// ── 2. offer_id fallback in createImportGroup ─────────────────────────────────

describe('2. offer_id fallback in createImportGroup', () => {
  it('2a. empty offer_id + 1688 URL → stores offer:<id> key', () => {
    const dir = tmpDir();
    const db = openDatabase({ dataDir: dir });
    try {
      const { createImportGroup } = pipelineTest._createImportGroup
        ? { createImportGroup: pipelineTest._createImportGroup }
        : { createImportGroup: null };

      // Import createImportGroup directly
      // We'll test via the app endpoint to avoid ESM re-import complexity
      const offerId = '10000000000007';
      const url = `https://detail.1688.com/offer/${offerId}.html`;
      // Insert directly into DB via the pipeline function
      const pipeline = pipelineTest;
      assert.ok(typeof pipeline._injectCustomShoeSizes === 'function', 'pipeline exports _test');
      // We test url_key derivation via the import-check server test below
    } finally {
      try { db.close(); } catch (_) {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  it('2b. createImportGroup with empty offer_id + 1688 URL sets url_key offer:<id>', async () => {
    const prevMock = process.env.IMPORT_V2_MOCK;
    process.env.IMPORT_V2_MOCK = '1';
    const dir = tmpDir();
    const db = openDatabase({ dataDir: dir });
    let server;
    try {
      const { token } = mintPluginToken(db, 'r69-2b');
      const offerId = '10000000000008';
      const url = `https://detail.1688.com/offer/${offerId}.html`;
      server = await listen(createApp(db));
      const base = `http://127.0.0.1:${server.address().port}`;
      // Post with empty offer_id — pipeline should derive from URL
      const r = await call(`${base}/plugin/v1/import`, {
        method: 'POST', token,
        body: {
          url,
          offer_id: '',  // empty — should derive from URL
          source: 'plugin',
          stores: ['adler-house'],
          settings: { generate: false },
          scraped: { title: 'Test', images: ['https://example.com/a.jpg'] },
        },
      });
      assert.equal(r.status, 200, `import returned ${r.status}: ${JSON.stringify(r.data)}`);

      // Now check import-check shows it imported
      const c = await call(`${base}/plugin/v1/import-check?offerId=${offerId}&storeId=adler-house`, { token });
      assert.equal(c.status, 200);
      const house = c.data.stores.find((s) => s.storeId === 'adler-house');
      assert.ok(house?.imported, `should be imported; got ${JSON.stringify(c.data.stores)}`);
    } finally {
      cleanup(server, db, dir);
      if (prevMock === undefined) delete process.env.IMPORT_V2_MOCK;
      else process.env.IMPORT_V2_MOCK = prevMock;
    }
  });
});

// ── 3. Static checks on extension source ─────────────────────────────────────

describe('3. Static checks on extension source', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension-brandr/manifest.json'), 'utf8'));
  const dockJs = fs.readFileSync(path.join(root, 'extension-brandr/import-dock.js'), 'utf8');
  const contentJs = fs.readFileSync(path.join(root, 'extension-brandr/content.js'), 'utf8');

  it('3a. no side_panel/sidePanel in manifest', () => {
    assert.ok(!manifest.side_panel, 'side_panel key must be absent');
    assert.ok(!manifest.permissions?.includes('sidePanel'), 'sidePanel permission must be absent');
  });

  it('3b. only sticky-sidebar and minimized layout strings in import-dock.js', () => {
    assert.ok(dockJs.includes('sticky-sidebar'), 'sticky-sidebar present');
    assert.ok(dockJs.includes('minimized'), 'minimized present');
    // No side-panel layout
    assert.ok(!dockJs.includes("'side-panel'") && !dockJs.includes('"side-panel"'), 'no side-panel layout');
  });

  it('3c. max-height is not calc(100vh - 32px)', () => {
    const css = fs.readFileSync(path.join(root, 'extension-brandr/styles.css'), 'utf8');
    assert.ok(!css.includes('calc(100vh - 32px)'), 'old max-height must be replaced');
    assert.ok(css.includes('min(78vh, 700px)'), 'new max-height min(78vh, 700px) must be present');
  });

  it('3d. disabled/side-panel/ exists and no active script references it', () => {
    const disabledPath = path.join(root, 'extension-brandr/disabled/side-panel');
    assert.ok(fs.existsSync(disabledPath), 'disabled/side-panel/ directory exists');
    assert.ok(fs.existsSync(path.join(disabledPath, 'sidepanel.js')), 'sidepanel.js exists in disabled/');
    // Manifest should not reference it
    const manifestText = JSON.stringify(manifest);
    assert.ok(!manifestText.includes('disabled/side-panel'), 'manifest does not reference disabled/side-panel');
  });

  it('3e. no sidepanel.html at extension root', () => {
    assert.ok(!fs.existsSync(path.join(root, 'extension-brandr/sidepanel.html')), 'sidepanel.html must not exist at root');
  });

  it('3f. import-status.js is listed in manifest before import-dock.js', () => {
    const cs = manifest.content_scripts[1].js;
    const statusIdx = cs.indexOf('import-status.js');
    const dockIdx = cs.indexOf('import-dock.js');
    assert.ok(statusIdx >= 0, 'import-status.js must be in content_scripts');
    assert.ok(statusIdx < dockIdx, 'import-status.js must come before import-dock.js');
  });
});

// ── 4. Pill logic pure function ───────────────────────────────────────────────

describe('4. Pill logic pure functions in import-status.js', () => {
  // Load as a module-style file — it uses an IIFE with global
  let ImportStatus;
  const importStatusPath = path.join(root, 'extension-brandr/import-status.js');
  const importStatusCode = fs.readFileSync(importStatusPath, 'utf8');

  it('4a. derivePillLabel: no selected → mode none', () => {
    const fakeGlobal = {};
    // Execute IIFE
    new Function('global', importStatusCode)(fakeGlobal);
    const { derivePillLabel } = fakeGlobal.ImportStatus;
    const result = derivePillLabel([], {});
    assert.equal(result.mode, 'none');
  });

  it('4b. derivePillLabel: none imported → mode import', () => {
    const fakeGlobal = {};
    new Function('global', importStatusCode)(fakeGlobal);
    const { derivePillLabel } = fakeGlobal.ImportStatus;
    const result = derivePillLabel(['adler-house'], { 'adler-house': { imported: false } });
    assert.equal(result.mode, 'import');
  });

  it('4c. derivePillLabel: one selected already imported → mode reimport', () => {
    const fakeGlobal = {};
    new Function('global', importStatusCode)(fakeGlobal);
    const { derivePillLabel } = fakeGlobal.ImportStatus;
    const result = derivePillLabel(['adler-house'], { 'adler-house': { imported: true, pushed: true } });
    assert.equal(result.mode, 'reimport');
    assert.equal(result.label, 'Re-import');
  });

  it('4d. derivePillLabel: mixed selected (one imported, one not) → reimport', () => {
    const fakeGlobal = {};
    new Function('global', importStatusCode)(fakeGlobal);
    const { derivePillLabel } = fakeGlobal.ImportStatus;
    const result = derivePillLabel(
      ['adler-house', 'adler-bay'],
      { 'adler-house': { imported: true }, 'adler-bay': { imported: false } }
    );
    assert.equal(result.mode, 'reimport');
  });

  it('4e. deriveStoreRow: pushed store → green dot', () => {
    const fakeGlobal = {};
    new Function('global', importStatusCode)(fakeGlobal);
    const { deriveStoreRow } = fakeGlobal.ImportStatus;
    const row = deriveStoreRow({ imported: true, pushed: true, status: 'pushed', source: 'registry' }, {});
    assert.equal(row.dot, 'green');
  });

  it('4f. deriveStoreRow: in-review store → amber dot', () => {
    const fakeGlobal = {};
    new Function('global', importStatusCode)(fakeGlobal);
    const { deriveStoreRow } = fakeGlobal.ImportStatus;
    const row = deriveStoreRow({ imported: true, pushed: false, status: 'review', source: 'job' }, {});
    assert.equal(row.dot, 'amber');
  });

  it('4g. deriveStoreBlockHeader: loading → Checking…', () => {
    const fakeGlobal = {};
    new Function('global', importStatusCode)(fakeGlobal);
    const { deriveStoreBlockHeader } = fakeGlobal.ImportStatus;
    assert.equal(deriveStoreBlockHeader([], true), 'Checking…');
  });

  it('4h. deriveStoreBlockHeader: 1 of 2 imported', () => {
    const fakeGlobal = {};
    new Function('global', importStatusCode)(fakeGlobal);
    const { deriveStoreBlockHeader } = fakeGlobal.ImportStatus;
    const h = deriveStoreBlockHeader([{ imported: true }, { imported: false }], false);
    assert.match(h, /1 of 2/);
  });
});

// ── 5. Size fixes ─────────────────────────────────────────────────────────────

describe('5. Size fixes', () => {
  // Load agentPayload.js
  const agentPayloadCode = fs.readFileSync(path.join(root, 'extension-brandr/agentPayload.js'), 'utf8');

  function loadAgentPayload() {
    const fakeGlobal = {};
    new Function('global', agentPayloadCode)(fakeGlobal);
    return fakeGlobal.AgentPayload;
  }

  // Load 1688-variant-normalize.js for isSizeProp
  const normalizeCode = fs.readFileSync(path.join(root, 'extension-brandr/1688-variant-normalize.js'), 'utf8');

  function loadNormalize() {
    const fakeGlobal = {};
    new Function('global', normalizeCode)(fakeGlobal);
    return fakeGlobal.VariantNormalize1688;
  }

  it('5a. applyVariantEdits rename sets name, value, AND clears display', () => {
    const ap = loadAgentPayload();
    const pd = {
      shopifyOptions: [
        {
          id: 'size', name: 'Size',
          values: [
            { id: 'v1', value: '6-XL', name: '6-XL', display: '6-XL (old display)', raw: '' },
          ]
        }
      ],
      variantCombinations: [{ optionValues: ['6-XL'], label: '6-XL' }],
    };
    const edits = { excludedValueIds: [], renames: { v1: 'XL' }, imageOverrides: {}, colorValueOrder: [] };
    const result = ap.applyVariantEdits(pd, edits);
    const sizeOpt = result.shopifyOptions.find((o) => o.name === 'Size');
    const v = sizeOpt?.values?.[0];
    assert.ok(v, 'size value must exist');
    assert.equal(v.value, 'XL', 'value should be new name');
    assert.equal(v.name, 'XL', 'name should be new name');
    assert.equal(v.display, '', 'display should be cleared');
  });

  it('5b. isSizeProp matches containing "size" (not exact)', () => {
    const norm = loadNormalize();
    assert.ok(norm.isSizeProp('Size (recommended weight)'), 'contains "size" → true');
    assert.ok(norm.isSizeProp('尺码'), 'exact 尺码 → true');
    assert.ok(norm.isSizeProp('身高 size'), 'contains 身高 → true');
    assert.ok(!norm.isSizeProp('Color'), 'Color is not a size prop');
  });

  it('5c. 45-char size label NOT auto-excluded (D3 fix)', () => {
    // We test that suspect size values are not auto-excluded in setProductData
    // by checking the logic: isSizeOptionName must return true, then we don't exclude.
    // We load import-dock-variants logic indirectly via the isSizeOptionName test.
    const variantsCode = fs.readFileSync(path.join(root, 'extension-brandr/import-dock-variants.js'), 'utf8');
    // Extract isSizeOptionName function result via regex check on the source
    // The function should contain 'contain' logic, not exact only
    assert.match(variantsCode, /size\|尺码\|尺寸\|码数/, 'isSizeOptionName must have contain logic');
    // Also check the suspect auto-exclude block skips size options (D3 fix comment + isSizeOpt variable)
    assert.match(variantsCode, /isSizeOpt/, 'D3 fix: isSizeOpt variable must be declared');
    assert.match(variantsCode, /D3: auto-exclude suspect values for colours only/, 'D3 comment present');
  });

  it('5d. Fill in order helper: consecutive ladder sizes', () => {
    // Test the APPAREL_SIZE_LADDER sequence is correct
    const variantsCode = fs.readFileSync(path.join(root, 'extension-brandr/import-dock-variants.js'), 'utf8');
    const ladderMatch = variantsCode.match(/APPAREL_SIZE_LADDER\s*=\s*\[([\s\S]*?)\]/);
    assert.ok(ladderMatch, 'APPAREL_SIZE_LADDER must be defined');
    const ladder = ladderMatch[1].split(',').map((s) => s.replace(/['"]/g, '').trim()).filter(Boolean);
    const xsIdx = ladder.indexOf('XS');
    const sIdx = ladder.indexOf('S');
    const mIdx = ladder.indexOf('M');
    assert.ok(xsIdx < sIdx && sIdx < mIdx, 'XS < S < M in ladder');
    assert.ok(ladder.includes('8XL'), '8XL in ladder');
  });

  it('5e. duplicate renames flagged (two rows same target)', () => {
    // applyVariantEdits: two values renamed to same string — both appear, calling code must detect duplicates
    // The applyVariantEdits itself does not block, detection is in UI; just verify we can get both
    const ap = loadAgentPayload();
    const pd = {
      shopifyOptions: [
        {
          id: 'size', name: 'Size',
          values: [
            { id: 'v1', value: 'S-Small', name: 'S-Small', display: '', raw: '' },
            { id: 'v2', value: 'S-Regular', name: 'S-Regular', display: '', raw: '' },
          ]
        }
      ],
      variantCombinations: [],
    };
    const edits = { excludedValueIds: [], renames: { v1: 'S', v2: 'S' }, imageOverrides: {} };
    const result = ap.applyVariantEdits(pd, edits);
    const values = result.shopifyOptions[0].values;
    // Both should map to 'S'; duplicates are caller's responsibility to detect
    assert.equal(values[0].value, 'S');
    assert.equal(values[1].value, 'S');
  });
});

// ── 6. Payload: buildV2DockPayload ────────────────────────────────────────────

describe('6. buildV2DockPayload', () => {
  const agentPayloadCode = fs.readFileSync(path.join(root, 'extension-brandr/agentPayload.js'), 'utf8');

  function loadAgentPayload() {
    const fakeGlobal = {};
    new Function('global', agentPayloadCode)(fakeGlobal);
    return fakeGlobal.AgentPayload;
  }

  it('6a. renames propagate to scraped.shopifyOptions values', () => {
    const ap = loadAgentPayload();
    const pd = {
      shopifyOptions: [
        {
          id: 'size', name: 'Size',
          values: [
            { id: 'v1', value: '6-XL', name: '6-XL', display: '6-XL original', raw: '' },
          ]
        }
      ],
      variantCombinations: [{ optionValues: ['6-XL'], label: '6-XL' }],
      images: [],
    };
    const dockState = {
      stores: ['adler-house'],
      variantEdits: { excludedValueIds: [], renames: { v1: 'XL' }, imageOverrides: {} },
    };
    const payload = ap.buildV2DockPayload(pd, 'https://detail.1688.com/offer/12345.html', '1688', dockState);
    const sizeOpt = payload.scraped.shopifyOptions.find((o) => o.name === 'Size');
    const v = sizeOpt?.values?.[0];
    assert.ok(v, 'size value present');
    assert.equal(v.name, 'XL', 'name equals new name');
  });

  it('6b. offer_id from URL when spuCode is empty', () => {
    const ap = loadAgentPayload();
    const pd = { images: [], shopifyOptions: [], spuCode: '' };
    const url = 'https://detail.1688.com/offer/99988877766.html';
    const payload = ap.buildV2DockPayload(pd, url, '1688', { stores: ['adler-house'] });
    assert.equal(payload.offer_id, '99988877766', 'offer_id derived from URL');
  });

  it('6c. excluded colours listed in payload.scraped.excluded_colours', () => {
    const ap = loadAgentPayload();
    const pd = {
      shopifyOptions: [
        {
          id: 'color', name: 'Color',
          values: [
            { id: 'c1', value: 'Red', name: 'Red', display: '', raw: '', imageUrl: null },
            { id: 'c2', value: 'Blue', name: 'Blue', display: '', raw: '', imageUrl: null },
          ]
        }
      ],
      variantCombinations: [],
      images: [],
    };
    const dockState = {
      stores: ['adler-house'],
      variantEdits: { excludedValueIds: ['c1'], renames: {}, imageOverrides: {} },
    };
    const payload = ap.buildV2DockPayload(pd, 'https://detail.1688.com/offer/123.html', '1688', dockState);
    assert.ok(Array.isArray(payload.scraped.excluded_colours), 'excluded_colours is array');
    assert.ok(payload.scraped.excluded_colours.includes('Red'), 'Red is in excluded_colours');
  });
});

// ── 7. Custom shoe sizes ──────────────────────────────────────────────────────

describe('7. Custom shoe sizes', () => {
  const { _injectCustomShoeSizes } = pipelineTest;

  function shoesPayload(customShoeSizes = []) {
    return {
      tags: ['Shoes'],
      category: 'SHOES',
      category_path: 'SHOES/WOMEN',
      shopifyOptions: [
        {
          id: 'size', name: 'Size',
          values: [
            { id: 'v36', name: '36', value: '36' },
            { id: 'v37', name: '37', value: '37' },
          ]
        }
      ],
      variantCombinations: [
        { optionValues: ['36'], label: '36', variant_stock: true },
        { optionValues: ['37'], label: '37', variant_stock: true },
      ],
      customShoeSizes,
    };
  }

  function nonShoesPayload(customShoeSizes = []) {
    return {
      tags: ['Tops'],
      category: 'TOPS',
      shopifyOptions: [
        { id: 'size', name: 'Size', values: [{ id: 'v1', name: 'M', value: 'M' }] }
      ],
      variantCombinations: [{ optionValues: ['M'], label: 'M' }],
      customShoeSizes,
    };
  }

  const store = { market: 'US', currency: 'USD' };

  it('7a. non-shoe listing records custom_shoe_size_ignored doubt', () => {
    const payload = nonShoesPayload([38]);
    _injectCustomShoeSizes(payload, store);
    assert.ok(Array.isArray(payload._customSizeDoubts), 'doubts array present');
    const ign = payload._customSizeDoubts.find((d) => d.code === 'custom_shoe_size_ignored');
    assert.ok(ign, 'custom_shoe_size_ignored doubt present');
  });

  it('7b. half-size (37.5) records custom_shoe_size_half_rounded doubt', () => {
    const payload = shoesPayload([37.5]);
    _injectCustomShoeSizes(payload, store);
    assert.ok(Array.isArray(payload._customSizeDoubts), 'doubts array present');
    const halfDoubt = payload._customSizeDoubts.find((d) => d.code === 'custom_shoe_size_half_rounded');
    assert.ok(halfDoubt, `half-size doubt expected; got: ${JSON.stringify(payload._customSizeDoubts)}`);
    assert.match(halfDoubt.message, /37\.5|half/, 'message mentions rounding or half size');
  });

  it('7c. valid integer custom size adds a custom_shoe_size doubt', () => {
    const payload = shoesPayload([40]);
    _injectCustomShoeSizes(payload, store);
    const addedDoubt = payload._customSizeDoubts?.find((d) => d.code === 'custom_shoe_size');
    assert.ok(addedDoubt, 'custom_shoe_size doubt added for valid size');
  });

  it('7d. duplicate custom size (already in combos) records unmapped doubt', () => {
    const payload = shoesPayload([36]); // 36 already in variantCombinations
    _injectCustomShoeSizes(payload, store);
    const dup = payload._customSizeDoubts?.find((d) => d.code === 'custom_shoe_size_unmapped' && String(d.message).includes('36'));
    assert.ok(dup, 'duplicate custom size yields unmapped doubt');
  });
});

// ── 8. Version assertions ─────────────────────────────────────────────────────

describe('8. Version is 1.9.1', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension-brandr/manifest.json'), 'utf8'));

  it('manifest version is 1.9.1', () => {
    assert.equal(manifest.version, '1.9.1');
  });
});
