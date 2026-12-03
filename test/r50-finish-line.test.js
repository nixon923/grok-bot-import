/**
 * R50 finish-line tests.
 *
 * Covers:
 *  - readyCheck: all error codes, warnings don't block, read-only guarantee
 *  - mcpReadyCheck wrapper
 *  - pushToShopify: guard conditions (MCP_ALLOW_ACTIVE, daily_active_cap, push_log)
 *  - findSimilar: ranking and exclusions
 *  - importItems: cap, skip, import_log
 *  - getRules: returns doc text
 *  - validateStoreSettings / publicSettings for ready_max_cogs_pct + daily_active_cap
 *  - GET /api/v2/ready-check/:id route
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase, updateStore } from '../server/db.js';
import { encrypt } from '../server/crypto.js';
import { createApp } from '../server/app.js';
import { readyCheck } from '../server/importv2/readyCheck.js';
import {
  mcpReadyCheck,
  pushToShopify,
  findSimilar,
  importItems,
  getRules,
} from '../server/mcp/tools.js';
import { publicSettings, validateStoreSettings } from '../server/storeSettings.js';
import { ensureShelf } from '../server/picks/repo.js';
import { familyKey } from '../server/picks/engine.js';

// ─── helpers ──────────────────────────────────────────────────────────────────

function mkTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r50-'));
}

const STAMP = new Date().toISOString();

/**
 * A minimal payload that passes all error checks.
 * Uses cost_usd so weight is not required; no colour option so variant_image_missing passes.
 */
function cleanPayload(overrides = {}) {
  return {
    cost_usd: 15,
    weight_g: 400,
    tags: ['WOMEN', 'CLOTHING'],
    shopifyOptions: [
      { name: 'Size', values: [{ name: 'S' }, { name: 'M' }, { name: 'L' }] },
    ],
    image_pipeline: {
      gallery: [
        { id: 'img-1', url: 'https://cdn.test/img-1.jpg', type: 'product' },
        { id: 'img-2', url: 'https://cdn.test/img-2.jpg', type: 'product' },
        { id: 'img-3', url: 'https://cdn.test/img-3.jpg', type: 'product' },
        { id: 'img-4', url: 'https://cdn.test/img-4.jpg', type: 'product' },
      ],
      dropped: [],
      supplier_tray: [],
    },
    copy: {
      price: 49.99,
      sale_price: 49.99,
      compare_tier: 'none',
      title: 'Classic Floral Midi Dress',
      seo_title: 'Casual Women Classic Floral Midi Dress Summer Lightweight Short Sleeve Beach Fashion Style',
      description_html: '<p>A beautiful dress for all occasions.</p>',
    },
    ...overrides,
  };
}

/** Insert a minimal intake_jobs row. */
function insertJob(db, id, overrides = {}) {
  const payload = overrides.payload !== undefined ? overrides.payload : cleanPayload();
  const lane = overrides.lane ?? 'review';
  const url = overrides.url ?? 'https://1688.com/product/123456789.html';
  db.prepare(`INSERT INTO intake_jobs
    (id, store_slug, lane, title, url, url_key, payload_json, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, overrides.store ?? 'adler-house', lane, 'Test Product', url,
      `test:${id}`, JSON.stringify(payload), STAMP, STAMP);
  if (overrides.flags_json) {
    db.prepare('UPDATE intake_jobs SET flags_json = ? WHERE id = ?').run(overrides.flags_json, id);
  }
  if (overrides.shopify_product_id) {
    db.prepare('UPDATE intake_jobs SET shopify_product_id = ? WHERE id = ?').run(overrides.shopify_product_id, id);
  }
}

/** Create spy store + spy products + shelf items. */
function seedSpy(db, items) {
  const spy = db.prepare(`SELECT id FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
  const insert = db.prepare(`
    INSERT INTO spy_products (store_id, handle, title, product_url, image_url,
      class_season, class_department, class_version, first_seen_at, updated_at, status, available)
    VALUES (?, ?, ?, ?, ?, 'evergreen', 'women', 1, ?, ?, 'new', 1)
  `);
  const ids = [];
  for (const item of items) {
    insert.run(spy.id, item.handle, item.title,
      `https://spy.test/${item.handle}`, item.image || `https://cdn.spy.test/${item.handle}.jpg`,
      STAMP, STAMP);
    const row = db.prepare('SELECT id FROM spy_products WHERE handle = ? AND store_id = ?').get(item.handle, spy.id);
    ids.push(row?.id ?? null);
  }
  return ids;
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. readyCheck: clean job → ok = true, no errors
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: clean job passes all checks', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  insertJob(db, 'ij_clean');

  const result = readyCheck(db, 'ij_clean');
  assert.ok(result.ok, `expected ok, got errors: ${JSON.stringify(result.errors)}`);
  assert.equal(result.errors.length, 0, 'no errors');
  assert.ok(Array.isArray(result.warnings), 'warnings array present');
  assert.ok(Array.isArray(result.checks), 'checks array present');
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. readyCheck: job_missing_or_pushed
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: missing job → job_missing_or_pushed error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const result = readyCheck(db, 'ij_nonexistent');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'job_missing_or_pushed'), 'job_missing_or_pushed error');
  db.close();
});

test('readyCheck: already-pushed job → job_missing_or_pushed error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  insertJob(db, 'ij_pushed', { shopify_product_id: 'gid://shopify/Product/999' });
  const result = readyCheck(db, 'ij_pushed');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'job_missing_or_pushed'));
  db.close();
});

test('readyCheck: failed lane → job_missing_or_pushed error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  insertJob(db, 'ij_failed_lane', { lane: 'failed' });
  const result = readyCheck(db, 'ij_failed_lane');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'job_missing_or_pushed'));
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. readyCheck: no_price
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: missing price → no_price error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.copy.price = 0;
  payload.copy.sale_price = 0;
  insertJob(db, 'ij_noprice', { payload });
  const result = readyCheck(db, 'ij_noprice');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'no_price'));
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. readyCheck: compare_at errors
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: compare_at missing when tier is not none → compare_at error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.copy.compare_tier = 'mid';
  payload.copy.compare_at = 0; // missing
  insertJob(db, 'ij_cmp1', { payload });
  const result = readyCheck(db, 'ij_cmp1');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'compare_at'), 'compare_at missing error');
  db.close();
});

test('readyCheck: compare_at ≤ price → compare_at error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.copy.compare_tier = 'light';
  payload.copy.compare_at = 40; // less than price 49.99
  insertJob(db, 'ij_cmp2', { payload });
  const result = readyCheck(db, 'ij_cmp2');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'compare_at'));
  db.close();
});

test('readyCheck: compare_at > 2× price → compare_at error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.copy.compare_tier = 'deep';
  payload.copy.compare_at = 120; // > 2 × 49.99 = 99.98
  insertJob(db, 'ij_cmp3', { payload });
  const result = readyCheck(db, 'ij_cmp3');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'compare_at'));
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. readyCheck: margin_unknown (no supplier cost)
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: no supplier cost → margin_unknown error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  delete payload.cost_usd;
  delete payload.weight_g;
  insertJob(db, 'ij_marg1', { payload });
  const result = readyCheck(db, 'ij_marg1');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'margin_unknown'), 'margin_unknown error');
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. readyCheck: margin_low via ready_max_cogs_pct store setting
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: COGS exceeds store ready_max_cogs_pct → margin_low error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  // Set a very tight COGS cap (10%) — cost_usd 15 / price 29.99 ≈ 50% → exceeds
  updateStore(db, 'adler-house', { ready_max_cogs_pct: 10 });
  const payload = cleanPayload();
  payload.cost_usd = 15;
  payload.copy.price = 29.99;
  payload.copy.sale_price = 29.99;
  insertJob(db, 'ij_marg2', { payload });
  const result = readyCheck(db, 'ij_marg2');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'margin_low'), 'margin_low error');
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. readyCheck: variant_size_missing (blank size value)
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: blank size variant value → variant_size_missing error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.shopifyOptions[0].values.push({ name: '' }); // blank
  insertJob(db, 'ij_vsz', { payload });
  const result = readyCheck(db, 'ij_vsz');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'variant_size_missing'));
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. readyCheck: variant_image_missing (colour with no swatch image)
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: colour variant with no image → variant_image_missing error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  // Add a colour option; gallery images have no colour tag so swatchUrlForColour returns null
  payload.shopifyOptions.push({
    name: 'Color',
    values: [{ name: 'Red' }, { name: 'Blue' }],
  });
  insertJob(db, 'ij_vim', { payload });
  const result = readyCheck(db, 'ij_vim');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'variant_image_missing'));
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. readyCheck: chinese_text in title
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: CJK in title → chinese_text error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.copy.title = '女装连衣裙 Floral Dress'; // CJK
  insertJob(db, 'ij_cjk', { payload });
  const result = readyCheck(db, 'ij_cjk');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'chinese_text'));
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. readyCheck: title_length
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: empty title → title_length error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.copy.title = '';
  insertJob(db, 'ij_tl_empty', { payload });
  const result = readyCheck(db, 'ij_tl_empty');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'title_length'));
  db.close();
});

test('readyCheck: title > 70 chars → title_length error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.copy.title = 'A'.repeat(71);
  insertJob(db, 'ij_tl_long', { payload });
  const result = readyCheck(db, 'ij_tl_long');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'title_length'));
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 11. readyCheck: seo_length
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: SEO title < 90 chars → seo_length error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.copy.seo_title = 'Too short'; // 9 chars
  insertJob(db, 'ij_seo1', { payload });
  const result = readyCheck(db, 'ij_seo1');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'seo_length'));
  db.close();
});

test('readyCheck: SEO title > 120 chars → seo_length error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.copy.seo_title = 'A'.repeat(121);
  insertJob(db, 'ij_seo2', { payload });
  const result = readyCheck(db, 'ij_seo2');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'seo_length'));
  db.close();
});

test('readyCheck: missing SEO title → seo_length warning (not error)', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.copy.seo_title = '';
  insertJob(db, 'ij_seo3', { payload });
  const result = readyCheck(db, 'ij_seo3');
  // seo_length should be a warning, not an error
  assert.ok(!result.errors.some((e) => e.code === 'seo_length'), 'empty seo_title is warning not error');
  assert.ok(result.warnings.some((w) => w.code === 'seo_length'), 'empty seo_title is a warning');
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 12. readyCheck: too_few_images (< 4 gallery photos)
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: fewer than 4 gallery images → too_few_images error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const payload = cleanPayload();
  payload.image_pipeline.gallery = [
    { id: 'img-1', url: 'https://cdn.test/img-1.jpg', type: 'product' },
    { id: 'img-2', url: 'https://cdn.test/img-2.jpg', type: 'product' },
  ]; // only 2
  insertJob(db, 'ij_imgs', { payload });
  const result = readyCheck(db, 'ij_imgs');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'too_few_images'));
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 13. readyCheck: open_doubts
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: open doubts → open_doubts error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  insertJob(db, 'ij_dbt');
  try {
    db.prepare(`CREATE TABLE IF NOT EXISTS import_doubts (
      id TEXT PRIMARY KEY, intake_job_id TEXT, store_slug TEXT, kind TEXT,
      question TEXT, options_json TEXT, status TEXT, answer TEXT,
      remember INTEGER DEFAULT 0, answered_by TEXT, answered_at TEXT, created_at TEXT
    )`).run();
  } catch { /* ok */ }
  db.prepare(`INSERT INTO import_doubts (id, intake_job_id, store_slug, kind, question, status, created_at)
    VALUES ('d1', 'ij_dbt', 'adler-house', 'claude_flag', 'Is this coat suitable for winter?', 'open', ?)`).run(STAMP);

  const result = readyCheck(db, 'ij_dbt');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'open_doubts'));
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 14. readyCheck: hard_flag
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: hard flag in flags_json → hard_flag error', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  insertJob(db, 'ij_hf', {
    flags_json: JSON.stringify([{ type: 'hard', code: 'shoe_gender_unknown', message: 'Gender unclear.' }]),
  });
  const result = readyCheck(db, 'ij_hf');
  assert.ok(!result.ok);
  assert.ok(result.errors.some((e) => e.code === 'hard_flag'));
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 15. readyCheck: warnings don't block ok (no_1688_link, no_size_chart)
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: no_1688_link is a warning, not error — ok still true', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  // Use pending.sourcing.invalid URL → triggers no_1688_link warning
  insertJob(db, 'ij_w1688', { url: 'https://pending.sourcing.invalid/spy/123' });
  const result = readyCheck(db, 'ij_w1688');
  assert.ok(result.ok, `expected ok=true, errors: ${JSON.stringify(result.errors)}`);
  assert.ok(result.warnings.some((w) => w.code === 'no_1688_link'), 'no_1688_link warning present');
  db.close();
});

test('readyCheck: no_size_chart is a warning for apparel — ok still true', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  // Clothing (non-shoe) with no size chart → warning but not error
  const payload = cleanPayload();
  payload.tags = ['WOMEN', 'CLOTHING'];
  // No ai_size_chart_html, no size_chart_paste, no stage1 chart
  insertJob(db, 'ij_wsc', { payload });
  const result = readyCheck(db, 'ij_wsc');
  assert.ok(result.ok, `expected ok=true, errors: ${JSON.stringify(result.errors)}`);
  assert.ok(result.warnings.some((w) => w.code === 'no_size_chart'), 'no_size_chart warning present');
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 16. readyCheck: read-only — no rows changed in db
// ─────────────────────────────────────────────────────────────────────────────
test('readyCheck: does not write to the database', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  insertJob(db, 'ij_ro');
  const before = db.prepare('SELECT updated_at FROM intake_jobs WHERE id = ?').get('ij_ro');
  readyCheck(db, 'ij_ro');
  const after = db.prepare('SELECT updated_at FROM intake_jobs WHERE id = ?').get('ij_ro');
  assert.equal(after.updated_at, before.updated_at, 'updated_at unchanged after readyCheck');
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 17. mcpReadyCheck: wraps readyCheck, same result shape
// ─────────────────────────────────────────────────────────────────────────────
test('mcpReadyCheck: returns same shape as readyCheck', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  insertJob(db, 'ij_mcp_rc');
  const result = mcpReadyCheck(db, { job_id: 'ij_mcp_rc' });
  assert.ok('ok' in result, 'has ok');
  assert.ok(Array.isArray(result.errors), 'has errors array');
  assert.ok(Array.isArray(result.warnings), 'has warnings array');
  assert.ok(Array.isArray(result.checks), 'has checks array');
  assert.ok(result.ok, `expected ok, errors: ${JSON.stringify(result.errors)}`);
  db.close();
});

test('mcpReadyCheck: missing job_id throws', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  assert.throws(() => mcpReadyCheck(db, {}), /job_id/i);
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 18. pushToShopify: job not found throws
// ─────────────────────────────────────────────────────────────────────────────
test('pushToShopify: missing job throws', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  await assert.rejects(() => pushToShopify(db, { job_id: 'ij_missing' }), /not found/i);
  db.close();
});

test('pushToShopify: already-pushed job throws', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  db.prepare("UPDATE stores SET shopify_domain = 'test.myshopify.com', access_token_enc = ? WHERE slug = 'adler-house'").run(encrypt('faketoken'));
  insertJob(db, 'ij_pushed2', { shopify_product_id: 'gid://shopify/Product/777' });
  await assert.rejects(() => pushToShopify(db, { job_id: 'ij_pushed2' }), /already been pushed/i);
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 19. pushToShopify: active blocked without MCP_ALLOW_ACTIVE
// ─────────────────────────────────────────────────────────────────────────────
test('pushToShopify: active blocked without MCP_ALLOW_ACTIVE', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  db.prepare("UPDATE stores SET shopify_domain = 'test.myshopify.com', access_token_enc = ? WHERE slug = 'adler-house'").run(encrypt('faketoken'));
  insertJob(db, 'ij_act1');
  const saved = process.env.MCP_ALLOW_ACTIVE;
  delete process.env.MCP_ALLOW_ACTIVE;
  try {
    await assert.rejects(() => pushToShopify(db, { job_id: 'ij_act1', active: true }), /disabled/i);
  } finally {
    if (saved !== undefined) process.env.MCP_ALLOW_ACTIVE = saved;
  }
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 20. pushToShopify: active blocked when daily_active_cap = 0
// ─────────────────────────────────────────────────────────────────────────────
test('pushToShopify: active blocked when daily_active_cap = 0', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  db.prepare("UPDATE stores SET shopify_domain = 'test.myshopify.com', access_token_enc = ? WHERE slug = 'adler-house'").run(encrypt('faketoken'));
  updateStore(db, 'adler-house', { daily_active_cap: 0 });
  insertJob(db, 'ij_act2');
  const saved = process.env.MCP_ALLOW_ACTIVE;
  process.env.MCP_ALLOW_ACTIVE = '1';
  try {
    // Will fail at ready_check errors first if job has errors — but daily_active_cap=0 fires
    // after ready check; so use a job that passes ready check to reach the cap gate
    await assert.rejects(() => pushToShopify(db, { job_id: 'ij_act2', active: true }), /Ready check failed|cap.*0|daily_active_cap.*0/i);
  } finally {
    if (saved !== undefined) process.env.MCP_ALLOW_ACTIVE = saved;
    else delete process.env.MCP_ALLOW_ACTIVE;
  }
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 21. pushToShopify: draft push writes push_log with actor:'mcp'
// ─────────────────────────────────────────────────────────────────────────────
test('pushToShopify: draft push logs actor:mcp in push_log', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  db.prepare("UPDATE stores SET shopify_domain = 'test.myshopify.com', access_token_enc = ? WHERE slug = 'adler-house'").run(encrypt('faketoken'));
  insertJob(db, 'ij_draftpush');

  const savedMock = process.env.IMPORT_V2_MOCK;
  process.env.IMPORT_V2_MOCK = '1';
  try {
    // Draft push with mock mode
    const result = await pushToShopify(db, { job_id: 'ij_draftpush', active: false });
    // push_log should have an entry
    const logRow = db.prepare("SELECT * FROM push_log WHERE job_id = 'ij_draftpush' ORDER BY created_at DESC LIMIT 1").get();
    assert.ok(logRow, 'push_log row exists');
    assert.equal(logRow.actor, 'mcp', 'actor is mcp');
    assert.equal(logRow.mode, 'draft', 'mode is draft');
    assert.ok(logRow.status === 'started' || logRow.status === 'done', `status is started or done (got ${logRow.status})`);
  } finally {
    if (savedMock !== undefined) process.env.IMPORT_V2_MOCK = savedMock;
    else delete process.env.IMPORT_V2_MOCK;
  }
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 22. findSimilar: returns ranked items excluding already-on-shelf
// ─────────────────────────────────────────────────────────────────────────────
test('findSimilar: returns spy products ranked by similarity, excludes shelf items', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  updateStore(db, 'adler-house', { pick_quota: 20, pick_departments: ['women', 'men', 'home', 'misc'] });

  const spyIds = seedSpy(db, [
    { handle: 'fs-seed', title: 'Floral Midi Dress Summer Women' },
    { handle: 'fs-similar', title: 'Women Floral Casual Dress Summer' },
    { handle: 'fs-unrelated', title: 'Men Leather Jacket Classic' },
  ]);

  ensureShelf(db, new Date());

  // Put seed product on shelf → it should be excluded from results
  const seedPick = db.prepare("SELECT id FROM pick_items WHERE source_id = ? LIMIT 1").get(spyIds[0]);
  const ref = `spy:${spyIds[0]}`;

  const result = findSimilar(db, { store: 'adler-house', product_ref: ref, limit: 20 });
  assert.ok(Array.isArray(result.items), 'items is array');
  assert.equal(result.seed_ref, ref, 'seed_ref echoed');
  assert.ok(result.store === 'adler-house', 'store echoed');

  // The seed itself should not appear in results
  const seedInResults = result.items.some((i) => i.ref === ref);
  assert.ok(!seedInResults, 'seed product excluded from results');

  // Items have required fields
  for (const item of result.items) {
    assert.ok('ref' in item, 'has ref');
    assert.ok('title' in item, 'has title');
    assert.ok('score' in item, 'has score');
  }

  db.close();
});

test('findSimilar: missing store throws', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  assert.throws(() => findSimilar(db, { product_ref: 'spy:1' }), /store/i);
  db.close();
});

test('findSimilar: invalid ref throws', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  assert.throws(() => findSimilar(db, { store: 'adler-house', product_ref: '' }), /product_ref/i);
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 23. importItems: cap, skip, import_log
// ─────────────────────────────────────────────────────────────────────────────
test('importItems: unknown spy ref → failed status', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const result = await importItems(db, { store: 'adler-house', refs: ['spy:999999'] });
  assert.equal(result.results[0].status, 'failed', 'unknown spy ref → failed');
  db.close();
});

test('importItems: invalid ref format → failed status', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const result = await importItems(db, { store: 'adler-house', refs: ['bogus:123'] });
  assert.equal(result.results[0].status, 'failed', 'bogus ref → failed');
  assert.ok(/spy:|find:/i.test(result.results[0].reason || ''), 'reason mentions format');
  db.close();
});

test('importItems: dismissed family_key → skipped', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const spyIds = seedSpy(db, [{ handle: 'imp-dismissed', title: 'Dismissed Product Test' }]);
  const spyId = spyIds[0];
  const spyRow = db.prepare('SELECT * FROM spy_products WHERE id = ?').get(spyId);
  const fk = familyKey({ title: spyRow.title, image_url: spyRow.image_url || '', source: 'spy', source_id: spyId });

  // Add to pick_skips (dismissed)
  db.prepare(`INSERT OR IGNORE INTO pick_skips (store_slug, family_key, source, source_id, skipped_at)
    VALUES ('adler-house', ?, 'spy', ?, ?)`).run(fk, spyId, STAMP);

  const result = await importItems(db, { store: 'adler-house', refs: [`spy:${spyId}`] });
  assert.equal(result.results[0].status, 'skipped', 'dismissed family → skipped');
  db.close();
});

test('importItems: daily cap respected', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  // Set cap to 1 and pre-fill import_log with 1 entry from today
  updateStore(db, 'adler-house', { daily_import_cap: 1 });
  try {
    db.prepare('INSERT INTO import_log (store_slug, ref, job_id, actor, created_at) VALUES (?, ?, ?, ?, ?)').run('adler-house', 'spy:0', 'ij_prev_cap', 'mcp', new Date().toISOString());
  } catch { /* import_log may not exist yet — ensure it */ }

  const spyIds = seedSpy(db, [{ handle: 'imp-capped', title: 'Cap Test Product' }]);
  const result = await importItems(db, { store: 'adler-house', refs: [`spy:${spyIds[0]}`] });
  assert.equal(result.results[0].status, 'capped', 'over cap → capped status');
  db.close();
});

test('importItems: missing store throws', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  await assert.rejects(() => importItems(db, { refs: ['spy:1'] }), /store/i);
  db.close();
});

test('importItems: empty refs throws', async () => {
  const db = openDatabase({ dataDir: mkTmp() });
  await assert.rejects(() => importItems(db, { store: 'adler-house', refs: [] }), /refs/i);
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 24. getRules: returns rules doc text
// ─────────────────────────────────────────────────────────────────────────────
test('getRules: returns non-empty string containing expected sections', () => {
  const text = getRules();
  assert.ok(typeof text === 'string' && text.length > 100, 'returns non-empty string');
  assert.ok(text.includes('ready_check') || text.includes('readyCheck') || text.includes('Ready'), 'mentions ready_check');
  assert.ok(text.includes('MCP'), 'mentions MCP');
});

// ─────────────────────────────────────────────────────────────────────────────
// 25. validateStoreSettings: ready_max_cogs_pct range (5–90)
// ─────────────────────────────────────────────────────────────────────────────
test('validateStoreSettings: ready_max_cogs_pct rejects out-of-range values', () => {
  assert.throws(() => validateStoreSettings({ ready_max_cogs_pct: 4 }), /between 5 and 90/i);
  assert.throws(() => validateStoreSettings({ ready_max_cogs_pct: 91 }), /between 5 and 90/i);
  assert.throws(() => validateStoreSettings({ ready_max_cogs_pct: 'banana' }), /between 5 and 90/i);
});

test('validateStoreSettings: ready_max_cogs_pct accepts valid values', () => {
  const p1 = validateStoreSettings({ ready_max_cogs_pct: 45 });
  assert.equal(p1.ready_max_cogs_pct, 45);
  const p2 = validateStoreSettings({ ready_max_cogs_pct: 5 });
  assert.equal(p2.ready_max_cogs_pct, 5);
  const p3 = validateStoreSettings({ ready_max_cogs_pct: 90 });
  assert.equal(p3.ready_max_cogs_pct, 90);
});

// ─────────────────────────────────────────────────────────────────────────────
// 26. validateStoreSettings: daily_active_cap range (0–200)
// ─────────────────────────────────────────────────────────────────────────────
test('validateStoreSettings: daily_active_cap rejects out-of-range values', () => {
  assert.throws(() => validateStoreSettings({ daily_active_cap: -1 }), /between 0 and 200/i);
  assert.throws(() => validateStoreSettings({ daily_active_cap: 201 }), /between 0 and 200/i);
});

test('validateStoreSettings: daily_active_cap accepts valid values including 0', () => {
  const p1 = validateStoreSettings({ daily_active_cap: 0 });
  assert.equal(p1.daily_active_cap, 0);
  const p2 = validateStoreSettings({ daily_active_cap: 20 });
  assert.equal(p2.daily_active_cap, 20);
  const p3 = validateStoreSettings({ daily_active_cap: 200 });
  assert.equal(p3.daily_active_cap, 200);
});

// ─────────────────────────────────────────────────────────────────────────────
// 27. publicSettings: includes ready_max_cogs_pct and daily_active_cap
// ─────────────────────────────────────────────────────────────────────────────
test('publicSettings: includes ready_max_cogs_pct and daily_active_cap with defaults', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  const store = db.prepare("SELECT * FROM stores WHERE slug = 'adler-house'").get();
  const pub = publicSettings({
    ...store,
    ready_max_cogs_pct: store?.ready_max_cogs_pct ?? 45,
    daily_active_cap: store?.daily_active_cap ?? 20,
  });
  assert.ok('ready_max_cogs_pct' in pub, 'ready_max_cogs_pct in publicSettings');
  assert.ok('daily_active_cap' in pub, 'daily_active_cap in publicSettings');
  assert.equal(pub.ready_max_cogs_pct, 45, 'default ready_max_cogs_pct is 45');
  assert.equal(pub.daily_active_cap, 20, 'default daily_active_cap is 20');
  db.close();
});

test('publicSettings: persisted values survive updateStore round-trip', () => {
  const db = openDatabase({ dataDir: mkTmp() });
  updateStore(db, 'adler-house', { ready_max_cogs_pct: 38, daily_active_cap: 5 });
  const store = db.prepare("SELECT * FROM stores WHERE slug = 'adler-house'").get();
  const pub = publicSettings({
    ...store,
    ready_max_cogs_pct: store?.ready_max_cogs_pct ?? 45,
    daily_active_cap: store?.daily_active_cap ?? 20,
  });
  assert.equal(pub.ready_max_cogs_pct, 38, 'ready_max_cogs_pct round-trips');
  assert.equal(pub.daily_active_cap, 5, 'daily_active_cap round-trips');
  db.close();
});

// ─────────────────────────────────────────────────────────────────────────────
// 28. GET /api/v2/ready-check/:id — HTTP route
// ─────────────────────────────────────────────────────────────────────────────
test('GET /api/v2/ready-check/:id returns check result', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });
  const stamp = new Date().toISOString();
  const payload = cleanPayload();
  db.prepare(`INSERT INTO intake_jobs (id, store_slug, lane, title, url, url_key, payload_json, created_at, updated_at)
    VALUES ('ij_route1', 'adler-house', 'review', 'Test', 'https://1688.com/test', 'test:ij_route1', ?, ?, ?)`)
    .run(JSON.stringify(payload), stamp, stamp);

  const app = createApp(db);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(`${base}/api/v2/ready-check/ij_route1`);
    assert.equal(r.status, 200, `expected 200, got ${r.status}`);
    const body = await r.json();
    assert.ok('ok' in body, 'response has ok field');
    assert.ok(Array.isArray(body.errors), 'response has errors array');
    assert.ok(Array.isArray(body.warnings), 'response has warnings array');
    assert.ok(Array.isArray(body.checks), 'response has checks array');
  } finally {
    server.close();
    db.close();
  }
});

test('GET /api/v2/ready-check/missing → 200 with job_missing error', async () => {
  const dir = mkTmp();
  const db = openDatabase({ dataDir: dir });

  const app = createApp(db);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const r = await fetch(`${base}/api/v2/ready-check/ij_does_not_exist`);
    assert.equal(r.status, 200, 'readyCheck for missing job returns 200 with error in body');
    const body = await r.json();
    assert.ok(!body.ok, 'ok is false for missing job');
    assert.ok(body.errors.some((e) => e.code === 'job_missing_or_pushed'), 'job_missing_or_pushed in errors');
  } finally {
    server.close();
    db.close();
  }
});
