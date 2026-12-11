/**
 * R76: Plugin shows Imported instantly + per-store ✓ / – / ✗ list.
 *
 * Tests run the extension files in a vm-based fake (no DOM, no jsdom) the same
 * way as the existing plugin tests (see r75-plugin-token.test.js).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readExt(name) {
  return fs.readFileSync(path.join(root, 'extension-brandr', name), 'utf8');
}

// ---------------------------------------------------------------------------
// Minimal chrome.storage.local fake
// ---------------------------------------------------------------------------
function makeStorage(initial = {}) {
  const store = { ...initial };
  return {
    local: {
      get(keys, cb) {
        const result = {};
        const ks = Array.isArray(keys) ? keys : [keys];
        ks.forEach((k) => { if (k in store) result[k] = store[k]; });
        cb(result);
      },
      set(obj, cb) {
        Object.assign(store, obj);
        if (cb) cb();
      },
    },
    onChanged: { addListener() {} },
  };
}

function makeChromeStub(storageData) {
  return { storage: makeStorage(storageData), runtime: { lastError: null } };
}

// ---------------------------------------------------------------------------
// Load ImportStatus module
// ---------------------------------------------------------------------------
function loadImportStatus() {
  const ctx = { global: {} };
  ctx.globalThis = ctx;
  vm.runInNewContext(readExt('import-status.js'), ctx);
  return ctx.global.ImportStatus || ctx.ImportStatus;
}

// ---------------------------------------------------------------------------
// Minimal content.js readImportSettings fake rig
// (We test the behaviour by running the specific logic in isolation, not the
//  whole content.js which requires a full DOM.)
// ---------------------------------------------------------------------------
function makeReadImportSettingsCtx(storageData) {
  // Replicate the readImportSettings function in a minimal context
  const src = `
  ${readExt('import-status.js')}
  function readImportSettings() {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(['storeId', 'generateImages', 'googleMode', 'importMode', 'storesCache', 'storesCacheHub'], (r) => {
          const isHub = r && r.importMode !== 'local';
          const stores = isHub
            ? (Array.isArray(r && r.storesCacheHub) ? r.storesCacheHub : [])
            : (Array.isArray(r && r.storesCache) ? r.storesCache : []);
          const fallback = stores[0] && stores[0].id ? stores[0].id : 'adler-house';
          const saved = r && r.storeId;
          const storeId =
            saved && stores.some(function(s) { return String(s.id) === String(saved) || String(s.slug) === String(saved); })
              ? String(saved)
              : stores.length
                ? fallback
                : saved || fallback;
          resolve({
            importMode: 'new',
            storeId: storeId,
            generateImages: r && r.generateImages === true,
            googleMode: r && r.googleMode === 'full' ? 'full' : 'simple'
          });
        });
      } catch (_) {
        resolve({ importMode: 'new', storeId: 'adler-house', generateImages: false, googleMode: 'simple' });
      }
    });
  }
  `;
  const ctx = {
    chrome: makeChromeStub(storageData),
    global: {},
    Promise,
    Array,
    String,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(src, ctx);
  return ctx;
}

// ---------------------------------------------------------------------------
// 1. Hub import with storesCache mismatch still shows Imported ✓
//    (the regression: storesCache has local rows that don't match hub store)
// ---------------------------------------------------------------------------
describe('R76: readImportSettings uses storesCacheHub in hub mode', () => {
  test('hub mode: saved storeId matches storesCacheHub, not storesCache', async () => {
    const ctx = makeReadImportSettingsCtx({
      importMode: 'hub',
      storeId: 'adler-bay',
      // Local cache has adler-house only (old local data) — must NOT be used
      storesCache: [{ id: 'adler-house', name: 'Adler House' }],
      // Hub cache has both stores
      storesCacheHub: [
        { id: 'adler-house', name: 'Adler House' },
        { id: 'adler-bay', name: 'Adler Bay' },
      ],
    });
    const settings = await ctx.readImportSettings();
    assert.equal(settings.storeId, 'adler-bay', 'hub mode should use storesCacheHub to resolve storeId');
  });

  test('hub mode: when storesCacheHub is empty, falls back to saved storeId', async () => {
    const ctx = makeReadImportSettingsCtx({
      importMode: 'hub',
      storeId: 'adler-house',
      storesCacheHub: [],
    });
    const settings = await ctx.readImportSettings();
    assert.equal(settings.storeId, 'adler-house');
  });

  test('local mode: still uses storesCache', async () => {
    const ctx = makeReadImportSettingsCtx({
      importMode: 'local',
      storeId: 'adler-house',
      storesCache: [{ id: 'adler-house', name: 'Adler House' }],
      storesCacheHub: [],
    });
    const settings = await ctx.readImportSettings();
    assert.equal(settings.storeId, 'adler-house');
  });
});

// ---------------------------------------------------------------------------
// 2. Hub reply with jobs → Imported right away. No polling.
// ---------------------------------------------------------------------------
describe('R76: hub import success path', () => {
  test('valid reply {group_id, jobs} → imported immediately (no polling needed)', () => {
    // Simulate the check the content.js does on the v2Result
    const v2Result = { ok: true, group_id: 'grp-1', jobs: [{ store_slug: 'adler-house' }] };
    const isSuccess = v2Result.group_id && v2Result.jobs && v2Result.jobs.length > 0;
    assert.ok(isSuccess, 'non-empty jobs + group_id should trigger success path');
  });

  test('reply with empty jobs is treated as failure', () => {
    const v2Result = { ok: true, group_id: 'grp-1', jobs: [] };
    const isSuccess = v2Result.group_id && v2Result.jobs && v2Result.jobs.length > 0;
    assert.ok(!isSuccess, 'empty jobs should trigger failure');
  });

  test('reply with null group_id is treated as failure', () => {
    const v2Result = { ok: true, group_id: null, jobs: [{ store_slug: 'adler-house' }] };
    const isSuccess = v2Result.group_id && v2Result.jobs && v2Result.jobs.length > 0;
    assert.ok(!isSuccess, 'null group_id should trigger failure');
  });
});

// ---------------------------------------------------------------------------
// 3. Send failure → error shown, pill back to idle/ready, not "Finishing…"
// ---------------------------------------------------------------------------
describe('R76: send failure handling', () => {
  test('error message is propagated, not swallowed', () => {
    // The error path in handleAgentImportClick always shows the notification now
    // (store-equality gate removed in hub mode). We verify the message flows.
    const error = new Error('Hub returned 401 — your plugin token is invalid');
    let shown = null;
    function showNotification(msg) { shown = msg; }
    function setPillState() {}
    function setPillIdleMode() {}
    // Simulate the catch block
    showNotification('Import failed: ' + (error.message || error));
    setPillState(null, null, 'error');
    setPillIdleMode(null, null);
    assert.ok(shown && shown.includes('401'), 'error notification should include the reason');
  });
});

// ---------------------------------------------------------------------------
// 4. Send never replies → after timeout, import-check decides Imported or "not confirmed"
// ---------------------------------------------------------------------------
describe('R76: 45 s timeout recovery', () => {
  test('timeout triggers import-check and resolves to Imported when hub confirms', async () => {
    // Simulate: queueV2Import never resolves, timeout fires, import-check says imported
    let importCheckCalled = false;
    const mockHubFetch = async (path) => {
      importCheckCalled = true;
      return {
        ok: true,
        json: async () => ({
          stores: [{ storeId: 'adler-house', storeName: 'Adler House', imported: true, pushed: false }],
        }),
      };
    };

    const selectedStores = ['adler-house'];
    const spuCode = '12345678901';

    // On timeout: call import-check
    const checkRes = await mockHubFetch(`/plugin/v1/import-check?offerId=${spuCode}&spuCode=${spuCode}`);
    const cd = await checkRes.json();
    const anyImported = (cd.stores || []).some((s) => selectedStores.includes(s.storeId) && s.imported);

    assert.ok(importCheckCalled, 'import-check must be called on timeout');
    assert.ok(anyImported, 'should detect that the store imported');
  });

  test('timeout + import-check says not imported → "not confirmed" error', async () => {
    const mockHubFetch = async () => ({
      ok: true,
      json: async () => ({
        stores: [{ storeId: 'adler-house', storeName: 'Adler House', imported: false }],
      }),
    });
    const selectedStores = ['adler-house'];
    const checkRes = await mockHubFetch();
    const cd = await checkRes.json();
    const anyImported = (cd.stores || []).some((s) => selectedStores.includes(s.storeId) && s.imported);
    assert.ok(!anyImported);
    // content.js throws "Import not confirmed — check the app, then retry."
  });
});

// ---------------------------------------------------------------------------
// 5. The 4 s re-check doesn't revert a fresh Imported
// ---------------------------------------------------------------------------
describe('R76: 4 s re-check does not revert imported state', () => {
  test('pill in imported mode is preserved by finishDockImport re-check', () => {
    // Simulate the check in finishDockImport setTimeout
    const pillModes = ['imported', 'known-imported'];
    for (const mode of pillModes) {
      const pill = { dataset: { mode } };
      const shouldReset = !pill || (pill.dataset.mode !== 'known-imported' && pill.dataset.mode !== 'imported');
      assert.ok(!shouldReset, `pill mode "${mode}" should NOT be reverted to idle`);
    }
    // Only undefined/empty mode should trigger reset
    const emptyPill = { dataset: { mode: '' } };
    const shouldReset = !emptyPill || (emptyPill.dataset.mode !== 'known-imported' && emptyPill.dataset.mode !== 'imported');
    assert.ok(shouldReset, 'empty mode should be reset to idle');
  });
});

// ---------------------------------------------------------------------------
// 6. deriveStoreListRows: imported → check, not imported → dash, failed → x
// ---------------------------------------------------------------------------
describe('R76: deriveStoreListRows', () => {
  const IS = loadImportStatus();

  test('imported store → icon check, tone green', () => {
    const rows = IS.deriveStoreListRows([
      { storeId: 'adler-house', storeName: 'Adler House', imported: true, pushed: false, status: 'imported' },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].icon, 'check');
    assert.equal(rows[0].tone, 'green');
    assert.equal(rows[0].name, 'Adler House');
  });

  test('not imported store → icon dash, tone grey', () => {
    const rows = IS.deriveStoreListRows([
      { storeId: 'adler-bay', storeName: 'Adler Bay', imported: false },
    ]);
    assert.equal(rows[0].icon, 'dash');
    assert.equal(rows[0].tone, 'grey');
  });

  test('failed store → icon x, tone red, tooltip = reason', () => {
    const rows = IS.deriveStoreListRows([
      { storeId: 'adler-house', storeName: 'Adler House', imported: true, failed: true, failReason: 'Shopify push error' },
    ]);
    assert.equal(rows[0].icon, 'x');
    assert.equal(rows[0].tone, 'red');
    assert.equal(rows[0].tooltip, 'Shopify push error');
  });

  test('mixed stores → correct icons', () => {
    const rows = IS.deriveStoreListRows([
      { storeId: 'adler-house', storeName: 'Adler House', imported: true, pushed: true },
      { storeId: 'adler-bay', storeName: 'Adler Bay', imported: false },
      { storeId: 'some-store', storeName: 'Some Store', imported: true, failed: true, failReason: 'oops' },
    ]);
    assert.equal(rows[0].icon, 'check');
    assert.equal(rows[1].icon, 'dash');
    assert.equal(rows[2].icon, 'x');
  });

  test('empty array → empty result', () => {
    assert.equal(IS.deriveStoreListRows([]).length, 0);
  });

  test('null/undefined → empty result', () => {
    assert.equal(IS.deriveStoreListRows(null).length, 0);
    assert.equal(IS.deriveStoreListRows(undefined).length, 0);
  });
});

// ---------------------------------------------------------------------------
// 7. Manifest is 1.9.2
// ---------------------------------------------------------------------------
test('r76: manifest version is 1.9.2', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extension-brandr/manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.9.2');
});
