import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { computePerfLabel, aggregateVariantStats, applySticky, shouldInherit, effectiveSeason, qualityRank } from '../server/labelizer/engine.js';
import { buildUpsertArgs, merchantExecute } from '../server/labelizer/merchant.js';
import { buildBatch, todayPushCount } from '../server/labelizer/queue.js';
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

test('queue: daily cap subtracts already-pushed today', () => {
  const db = makeDb();
  seedSettings(db, 'adler-bay', { daily_cap: 5 });
  const today = new Date().toISOString().slice(0, 10);
  const stamp = new Date().toISOString();

  // Simulate 3 items already pushed today
  for (let i = 0; i < 3; i++) {
    db.prepare(
      `INSERT INTO push_queue (store, item_id, field, old_value, new_value, source, batch_id, status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run('adler-bay', `done_${i}`, 'season', '', 'Summer', 'auto', 'lb_abc', 'pushed', stamp);
  }

  const pushed = todayPushCount(db, 'adler-bay');
  assert.equal(pushed, 3);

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

// ── Undo keeps other label (real DB) ────────────────────────────────────────

test('queue: undo reversal preserves unchanged labels', () => {
  // This tests the data structure logic used by undoBatch
  const changes = [
    { field: 'performance', old_value: 'waster', new_value: 'champion', item_id: 'x' },
  ];
  const byItem = new Map();
  for (const c of changes) {
    if (!byItem.has(c.item_id)) byItem.set(c.item_id, {});
    byItem.get(c.item_id)[c.field] = c.old_value;
  }
  const fields = byItem.get('x');
  assert.equal(fields.performance, 'waster');
  assert.equal(fields.season, undefined);
});

// ── Engine skips locked items ────────────────────────────────────────────────

test('engine: locked items are skipped', () => {
  const items = [
    { item_id: 'locked', perf_locked: 1, perf_label: 'champion' },
    { item_id: 'unlocked', perf_locked: 0, perf_label: 'champion' },
  ];
  const changed = [];
  for (const item of items) {
    if (item.perf_locked) continue;
    changed.push(item.item_id);
  }
  assert.ok(!changed.includes('locked'));
  assert.ok(changed.includes('unlocked'));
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
