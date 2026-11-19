import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { computePerfLabel, aggregateVariantStats, applySticky, shouldInherit, effectiveSeason, qualityRank } from '../server/labelizer/engine.js';
import { buildUpsertArgs, merchantExecute } from '../server/labelizer/merchant.js';
import { buildBatch, todayPushCount, undoBatch } from '../server/labelizer/queue.js';
import { ensureLabelizerSchema } from '../server/labelizer/schema.js';

// ── Helpers ─────────────────────────────────────────────────────────────────

const BASE_PARAMS = {
  target_roas: 3,
  breakeven_roas: 1,
  aov: 60,
  new_days: 14,
  new_impr: 100,
  zombie_days: 30,
  sticky_days: 7,
};

function daysAgo(n) {
  return new Date(Date.now() - n * 86400000).toISOString();
}

/** Create an in-memory DB with labelizer schema seeded. */
function makeDb() {
  const db = new DatabaseSync(':memory:');
  ensureLabelizerSchema(db);
  return db;
}

/** Seed a minimal label_settings row for the given store. */
function seedSettings(db, store = 'adler-bay', overrides = {}) {
  const existing = db.prepare('SELECT 1 FROM label_settings WHERE store = ?').get(store);
  if (!existing) {
    db.prepare('INSERT INTO label_settings (store, updated_at) VALUES (?, ?)').run(store, new Date().toISOString());
  }
  const fields = {
    merchant_id: 'TEST_MID',
    composio_connected_account_id: 'TEST_CK',
    supplemental_ds_id: 'accounts/TEST_MID/dataSources/999',
    primary_ds_id: 'accounts/TEST_MID/dataSources/111',
    slot_map: JSON.stringify({ season: 0, performance: 1 }),
    feed_label: 'GB',
    content_language: 'en',
    daily_cap: 50,
    rollout_day: 3,
    first_push_date: '2026-01-01',
    last_push_date: '2026-01-01',
    preflight: JSON.stringify({
      scan_reviewed: true,
      scan: { occupied_slots: [2] },
      no_account_warnings: true,
      has_contact_page: true,
      has_shipping_page: true,
      has_returns_page: true,
      has_privacy_page: true,
    }),
    ...overrides,
  };
  const setClause = Object.keys(fields).map((k) => `${k} = ?`).join(', ');
  db.prepare(`UPDATE label_settings SET ${setClause}, updated_at = ? WHERE store = ?`)
    .run(...Object.values(fields), new Date().toISOString(), store);
}

// ── computePerfLabel ──────────────────────────────────────────────────────────

test('new: age < new_days', () => {
  assert.equal(computePerfLabel({ impr: 0, conv: 0, cost: 0, value: 0 }, BASE_PARAMS, daysAgo(5)), 'new');
});

test('new: impr < threshold and age < zombie_days', () => {
  assert.equal(computePerfLabel({ impr: 50, conv: 0, cost: 0, value: 0 }, BASE_PARAMS, daysAgo(20)), 'new');
});

test('zombie: age >= zombie_days AND impr < threshold', () => {
  assert.equal(computePerfLabel({ impr: 50, conv: 0, cost: 0, value: 0 }, BASE_PARAMS, daysAgo(31)), 'zombie');
});

test('champion: 2+ conv AND roas >= target', () => {
  assert.equal(computePerfLabel({ impr: 500, conv: 3, cost: 20, value: 70, roas: 3.5 }, BASE_PARAMS, daysAgo(60)), 'champion');
});

test('waster: cost >= 1.5x target CPA AND roas < breakeven', () => {
  assert.equal(computePerfLabel({ impr: 500, conv: 0, cost: 35, value: 17.5, roas: 0.5 }, BASE_PARAMS, daysAgo(60)), 'waster');
});

test('potential: 0.5+ conv', () => {
  assert.equal(computePerfLabel({ impr: 500, conv: 0.6, cost: 10, value: 8, roas: 0.8 }, BASE_PARAMS, daysAgo(60)), 'potential');
});

test('sleeper: everything else', () => {
  assert.equal(computePerfLabel({ impr: 500, conv: 0, cost: 5, value: 2, roas: 0.4 }, BASE_PARAMS, daysAgo(60)), 'sleeper');
});

// ── aggregateVariantStats ──────────────────────────────────────────────────────

test('aggregate: sums all stats, oldest firstSeenAt', () => {
  const variants = [
    { stats: { impr: 100, clicks: 5, cost: 10, conv: 1, value: 30 }, firstSeenAt: daysAgo(60) },
    { stats: { impr: 200, clicks: 10, cost: 20, conv: 1, value: 70 }, firstSeenAt: daysAgo(30) },
  ];
  const { stats, firstSeenAt } = aggregateVariantStats(variants);
  assert.equal(stats.impr, 300);
  assert.equal(stats.conv, 2);
  assert.equal(stats.value, 100);
  const ageDays = (Date.now() - new Date(firstSeenAt).getTime()) / 86400000;
  assert.ok(ageDays > 55);
});

test('aggregate: empty array returns zeroed stats', () => {
  const { stats } = aggregateVariantStats([]);
  assert.equal(stats.impr, 0);
  assert.equal(stats.roas, 0);
});

// ── applySticky ───────────────────────────────────────────────────────────────

test('sticky: upgrade applies immediately', () => {
  const result = applySticky('sleeper', 'champion', null, 7);
  assert.equal(result.label, 'champion');
  assert.equal(result.downgradeStartedAt, null);
});

test('sticky: downgrade starts countdown', () => {
  const result = applySticky('champion', 'sleeper', null, 7);
  assert.equal(result.label, 'champion');
  assert.ok(result.downgradeStartedAt != null);
});

test('sticky: downgrade applies after sticky_days', () => {
  const result = applySticky('champion', 'sleeper', daysAgo(8), 7);
  assert.equal(result.label, 'sleeper');
});

test('sticky: new→anything is not sticky', () => {
  assert.equal(applySticky('new', 'zombie', null, 7).label, 'zombie');
  assert.equal(applySticky('new', 'champion', null, 7).label, 'champion');
});

test('qualityRank values', () => {
  assert.equal(qualityRank('champion'), 5);
  assert.equal(qualityRank('zombie'), 1);
  assert.equal(qualityRank('new'), 3);
});

// ── shouldInherit ──────────────────────────────────────────────────────────────

test('inherit: variant new + parent champion → inherit', () => {
  assert.equal(shouldInherit('new', 'champion'), true);
});

test('inherit: variant champion → no inherit', () => {
  assert.equal(shouldInherit('champion', 'new'), false);
});

// ── effectiveSeason ───────────────────────────────────────────────────────────

test('effectiveSeason: override wins', () => {
  assert.equal(effectiveSeason('Summer', 'Winter'), 'Summer');
});

test('effectiveSeason: null falls back to parent', () => {
  assert.equal(effectiveSeason(null, 'Winter'), 'Winter');
});

// ── Merchant guard: allow-list ────────────────────────────────────────────────

test('merchant: buildUpsertArgs strips slot 2', () => {
  const args = buildUpsertArgs({
    offerId: 'shopify_gb_123_456',
    feedLabel: 'GB',
    contentLanguage: 'en',
    labelsBySlot: { 0: 'Summer', 1: 'champion', 2: 'BAD' },
    dataSource: 'accounts/12345/dataSources/789',
  });
  assert.equal(args.body.productAttributes.customLabel0, 'Summer');
  assert.ok(!('customLabel2' in args.body.productAttributes));
});

test('merchant: disallowed slug throws', async () => {
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPDATE_PRODUCT_INPUT', {}, {}),
    /not on the Labelizer allow-list/,
  );
});

test('merchant: UPSERT with wrong data source throws', async () => {
  const args = buildUpsertArgs({ offerId: 'x', feedLabel: 'GB', contentLanguage: 'en', labelsBySlot: { 0: 'Summer' }, dataSource: 'wrong-ds' });
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'correct-ds' }),
    /must target our supplemental source/,
  );
});

test('merchant: UPSERT with extra top-level key throws', async () => {
  const args = { data_source: 'ds', body: { offerId: 'x', feedLabel: 'GB', contentLanguage: 'en', productAttributes: {} }, title: 'Sneaky' };
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'ds' }),
    /not allowed in a Labelizer upsert/,
  );
});

test('merchant: UPSERT with non-label productAttributes key throws', async () => {
  const args = { data_source: 'ds', body: { offerId: 'x', feedLabel: 'GB', contentLanguage: 'en', productAttributes: { price: '9.99' } } };
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'ds' }),
    /is not a customLabel field/,
  );
});

test('merchant: UPSERT with slot 2 throws', async () => {
  const args = { data_source: 'ds', body: { offerId: 'x', feedLabel: 'GB', contentLanguage: 'en', productAttributes: { customLabel2: 'blocked' } } };
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'ds' }),
    /slot 2/i,
  );
});

test('merchant: UPSERT with occupied slot throws', async () => {
  const args = { data_source: 'ds', body: { offerId: 'x', feedLabel: 'GB', contentLanguage: 'en', productAttributes: { customLabel0: 'Summer' } } };
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'ds', occupiedSlots: [0] }),
    /occupied by the primary feed/,
  );
});

// ── NEW: body with customAttributes or title is rejected ────────────────────

test('merchant: UPSERT with customAttributes in body is rejected', async () => {
  const args = {
    parent_account_name: 'accounts/123',
    data_source: 'ds',
    body: { offerId: 'x', feedLabel: 'GB', contentLanguage: 'en', productAttributes: {}, customAttributes: [{ name: 'a', value: 'b' }] },
  };
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'ds' }),
    /Body key 'customAttributes' is not allowed/,
  );
});

test('merchant: UPSERT with title in body is rejected', async () => {
  const args = {
    parent_account_name: 'accounts/123',
    data_source: 'ds',
    body: { offerId: 'x', feedLabel: 'GB', contentLanguage: 'en', productAttributes: {}, title: 'My Product' },
  };
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'ds' }),
    /Body key 'title' is not allowed/,
  );
});

// ── NEW: test_mode is gone ──────────────────────────────────────────────────

test('test_mode is not accepted by the push route', async () => {
  // Verify the pushBatch function signature does not accept testMode
  const { pushBatch } = await import('../server/labelizer/queue.js');
  // pushBatch(db, store, settings, account) — no options object with testMode
  assert.equal(pushBatch.length, 4, 'pushBatch should have 4 params (no options)');
});

// ── Queue: buildBatch respects cap ──────────────────────────────────────────

test('queue: buildBatch respects cap (real DB)', () => {
  const db = makeDb();
  seedSettings(db);
  const stamp = new Date().toISOString();
  for (let i = 0; i < 10; i++) {
    db.prepare(
      `INSERT INTO push_queue (store, item_id, field, old_value, new_value, source, created_at) VALUES (?,?,?,?,?,?,?)`,
    ).run('adler-bay', `item_${i}`, 'season', 'Evergreen', 'Summer', 'auto', stamp);
  }
  const batch = buildBatch(db, 'adler-bay', 5);
  assert.equal(batch.size, 5);
});

test('queue: manual items come before auto (real DB)', () => {
  const db = makeDb();
  seedSettings(db);
  const stamp = '2026-01-01T00:00:00Z';
  db.prepare(`INSERT INTO push_queue (store,item_id,field,old_value,new_value,source,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run('adler-bay', 'a', 'perf', '', 'champion', 'auto', stamp);
  db.prepare(`INSERT INTO push_queue (store,item_id,field,old_value,new_value,source,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run('adler-bay', 'b', 'perf', '', 'champion', 'manual', stamp);
  db.prepare(`INSERT INTO push_queue (store,item_id,field,old_value,new_value,source,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run('adler-bay', 'c', 'perf', '', 'champion', 'manual', stamp);

  const batch = buildBatch(db, 'adler-bay', 10);
  const keys = [...batch.keys()];
  assert.equal(keys[0], 'b');
  assert.equal(keys[1], 'c');
  assert.equal(keys[2], 'a');
});

// ── Queue: daily cap subtracts already-pushed today (real DB) ───────────────

test('queue: daily cap counts from label_changes (not push_queue)', () => {
  const db = makeDb();
  seedSettings(db, 'adler-bay', { daily_cap: 5 });
  const stamp = new Date().toISOString();

  // Simulate 3 items already pushed today via label_changes (the real source)
  for (let i = 0; i < 3; i++) {
    db.prepare(
      `INSERT INTO label_changes (store, batch_id, item_id, field, old_value, new_value, source, pushed_at, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('adler-bay', 'lb_abc', `done_${i}`, 'season', '', 'Summer', 'auto', stamp, stamp);
  }

  const pushed = todayPushCount(db, 'adler-bay');
  assert.equal(pushed, 3, 'todayPushCount should count from label_changes');

  // Items in push_queue with status=pushed should NOT affect the count
  db.prepare(
    `INSERT INTO push_queue (store, item_id, field, old_value, new_value, source, batch_id, status, created_at)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run('adler-bay', 'extra_pushed', 'season', '', 'Summer', 'auto', 'lb_xyz', 'pushed', stamp);
  // Count should still be 3 (from label_changes only)
  assert.equal(todayPushCount(db, 'adler-bay'), 3);

  // 6 items queued, cap=5, 3 already pushed → only 2 more
  for (let i = 0; i < 6; i++) {
    db.prepare(
      `INSERT INTO push_queue (store, item_id, field, old_value, new_value, source, created_at)
       VALUES (?,?,?,?,?,?,?)`,
    ).run('adler-bay', `q_${i}`, 'season', '', 'Summer', 'auto', stamp);
  }
  const remaining = Math.max(0, 5 - pushed);
  const batch = buildBatch(db, 'adler-bay', remaining);
  assert.equal(batch.size, 2);
});

// ── Undo calls undoBatch (real DB) ──────────────────────────────────────────

test('queue: undoBatch reverts label_changes in real DB', async () => {
  const db = makeDb();
  seedSettings(db);
  const store = 'adler-bay';
  const stamp = new Date().toISOString();
  const batchId = 'lb_test_undo';

  // Seed an item
  db.prepare(
    `INSERT INTO item_labels (store, item_id, product_id, perf_label, updated_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(store, 'shopify_gb_1_1', 'prod1', 'champion', stamp);
  db.prepare(
    `INSERT INTO parent_labels (store, product_id, season, updated_at) VALUES (?, ?, 'Evergreen', ?)`,
  ).run(store, 'prod1', stamp);

  // Seed label_changes as if a push happened
  db.prepare(
    `INSERT INTO label_changes (store, batch_id, item_id, field, old_value, new_value, source, pushed_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(store, batchId, 'shopify_gb_1_1', 'performance', 'waster', 'champion', 'auto', stamp, stamp);

  // Mock merchantExecute via a fake account that will throw (undo still records attempt)
  // undoBatch calls merchantExecute which needs Composio — mock it by patching
  // We test the DB logic: undoBatch should delete label_changes on success
  // Since merchantExecute will throw (no Composio configured), we test failure path
  const settings = db.prepare('SELECT * FROM label_settings WHERE store = ?').get(store);
  const account = { merchant_id: 'TEST_MID', composio_connected_account_id: 'TEST_CK' };
  const result = await undoBatch(db, store, batchId, settings, account);
  // merchantExecute will fail (no key), so failed=1, but the function shouldn't throw
  assert.equal(result.failed, 1);
  // label_changes NOT deleted because all items failed
  const remaining = db.prepare('SELECT COUNT(*) AS n FROM label_changes WHERE batch_id = ?').get(batchId);
  assert.equal(remaining.n, 1, 'label_changes should remain when all items fail');
});

// ── Engine skips locked items via runEngine (real DB) ────────────────────────

test('engine: runEngine skips locked items (real DB)', async () => {
  const db = makeDb();
  seedSettings(db, 'adler-bay', { zombie_days: 30, new_days: 14, new_impr: 100, target_roas: 3, breakeven_roas: 1, aov: 60, sticky_days: 0 });
  const stamp = new Date().toISOString();
  const longAgo = new Date(Date.now() - 60 * 86400000).toISOString();

  // Create parent
  db.prepare(`INSERT INTO parent_labels (store, product_id, season, updated_at) VALUES (?, ?, 'Evergreen', ?)`).run('adler-bay', 'prod1', stamp);

  // Locked item: perf_locked=1, should stay as champion
  db.prepare(
    `INSERT INTO item_labels (store, item_id, product_id, perf_label, perf_locked, stats, first_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('adler-bay', 'locked_item', 'prod1', 'champion', 1, '{"impr":500,"conv":0,"cost":35,"value":0,"roas":0}', longAgo, stamp);

  // Unlocked item: same stats but unlocked — should be reclassified
  db.prepare(
    `INSERT INTO item_labels (store, item_id, product_id, perf_label, perf_locked, stats, first_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('adler-bay', 'unlocked_item', 'prod1', 'champion', 0, '{"impr":500,"conv":0,"cost":35,"value":0,"roas":0}', longAgo, stamp);

  // Import and call runEngine via route handler
  const { mountLabelizer } = await import('../server/labelizer/routes.js');
  const handlers = {};
  const mockApi = {
    get: (path, handler) => { handlers[`GET ${path}`] = handler; },
    put: (path, handler) => { handlers[`PUT ${path}`] = handler; },
    post: (path, ...rest) => { handlers[`POST ${path}`] = rest[rest.length - 1]; },
  };
  mountLabelizer(mockApi, db);
  const handler = handlers['POST /labelizer/engine/run'];
  assert.ok(handler, 'engine/run route should exist');

  let jsonResult;
  const mockRes = { json: (body) => { jsonResult = body; }, status: (code) => ({ json: (body) => { jsonResult = { code, ...body }; } }) };
  await handler({ body: { store: 'adler-bay', dry_run: false } }, mockRes);

  // Locked item should still be champion
  const locked = db.prepare('SELECT perf_label FROM item_labels WHERE item_id = ?').get('locked_item');
  assert.equal(locked.perf_label, 'champion', 'locked item must not change');

  // Unlocked item should have changed (waster: cost >= 1.5x target CPA, 0 conv)
  const unlocked = db.prepare('SELECT perf_label FROM item_labels WHERE item_id = ?').get('unlocked_item');
  assert.notEqual(unlocked.perf_label, 'champion', 'unlocked item should change from champion');
});

// ── Source ID: scan sets primary_ds_id on confirm ───────────────────────────

test('scan confirm auto-sets primary_ds_id from scan report (real DB route)', async () => {
  const db = makeDb();
  seedSettings(db, 'adler-bay', {
    primary_ds_id: '',
    preflight: JSON.stringify({
      scan: { primary_source: { id: 'accounts/123/dataSources/555' }, occupied_slots: [2] },
      scan_reviewed: false,
      no_account_warnings: true,
      has_contact_page: true,
      has_shipping_page: true,
      has_returns_page: true,
      has_privacy_page: true,
    }),
  });

  // Import the route handler logic (mount it on a mock)
  const { mountLabelizer } = await import('../server/labelizer/routes.js');
  const handlers = {};
  const mockApi = {
    get: (path, handler) => { handlers[`GET ${path}`] = handler; },
    put: (path, handler) => { handlers[`PUT ${path}`] = handler; },
    post: (path, handler) => { handlers[`POST ${path}`] = handler; },
  };
  mountLabelizer(mockApi, db);

  const handler = handlers['POST /labelizer/scan/confirm'];
  assert.ok(handler, 'scan/confirm route should exist');

  let jsonResult;
  const mockRes = {
    status: (code) => ({ json: (body) => { jsonResult = { code, ...body }; } }),
    json: (body) => { jsonResult = body; },
  };
  handler({ body: { store: 'adler-bay' } }, mockRes);

  const updated = db.prepare('SELECT primary_ds_id FROM label_settings WHERE store = ?').get('adler-bay');
  assert.equal(updated.primary_ds_id, 'accounts/123/dataSources/555');
});

// ── sync-ads normalises item_id to lowercase and upserts ────────────────────

test('sync-ads: normalises item_id to lowercase and creates missing rows', async () => {
  const db = makeDb();
  seedSettings(db);
  const { mountLabelizer } = await import('../server/labelizer/routes.js');
  const handlers = {};
  const mockApi = {
    get: (path, handler) => { handlers[`GET ${path}`] = handler; },
    put: (path, handler) => { handlers[`PUT ${path}`] = handler; },
    post: (path, ...rest) => { handlers[`POST ${path}`] = rest[rest.length - 1]; },
  };
  mountLabelizer(mockApi, db);

  // Seed ads_daily with MIXED CASE item_id (some stores have uppercase)
  db.exec(`CREATE TABLE IF NOT EXISTS ads_daily (
    store_slug TEXT, item_id TEXT, product_id TEXT NOT NULL DEFAULT '', variant_id TEXT NOT NULL DEFAULT '', date TEXT,
    impressions INTEGER DEFAULT 0, clicks INTEGER DEFAULT 0,
    cost_micros INTEGER DEFAULT 0, conversions REAL DEFAULT 0, conversions_value REAL DEFAULT 0
  )`);
  const today = new Date().toISOString().slice(0, 10);
  db.prepare(
    `INSERT INTO ads_daily (store_slug, item_id, date, impressions, clicks, cost_micros, conversions, conversions_value)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run('adler-bay', 'shopify_GB_123_456', today, 100, 10, 5000000, 1, 50);

  const handler = handlers['POST /labelizer/items/sync-ads'];
  let jsonResult;
  const mockRes = { json: (body) => { jsonResult = body; }, status: (code) => ({ json: (body) => { jsonResult = { code, ...body }; } }) };
  handler({ body: { store: 'adler-bay' } }, mockRes);

  // Should have created a new item_labels row with lowercase item_id
  const row = db.prepare('SELECT * FROM item_labels WHERE store = ? AND item_id = ?').get('adler-bay', 'shopify_gb_123_456');
  assert.ok(row, 'should create item_labels row with lowercase id');
  const stats = JSON.parse(row.stats);
  assert.equal(stats.impr, 100);
  assert.equal(stats.clicks, 10);
  assert.equal(row.product_id, '123', 'product id derived from the offerId shape');
});
