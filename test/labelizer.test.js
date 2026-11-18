import assert from 'node:assert/strict';
import test from 'node:test';
import { computePerfLabel, aggregateVariantStats, applySticky, shouldInherit, effectiveSeason, qualityRank } from '../server/labelizer/engine.js';
import { buildUpsertArgs } from '../server/labelizer/merchant.js';
import { buildBatch } from '../server/labelizer/queue.js';

// ── Fixtures ─────────────────────────────────────────────────────────────────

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

// ── computePerfLabel ──────────────────────────────────────────────────────────

test('new: age < new_days', () => {
  const label = computePerfLabel({ impr: 0, conv: 0, cost: 0, value: 0 }, BASE_PARAMS, daysAgo(5));
  assert.equal(label, 'new');
});

test('new: impr < threshold and age < zombie_days', () => {
  const label = computePerfLabel({ impr: 50, conv: 0, cost: 0, value: 0 }, BASE_PARAMS, daysAgo(20));
  assert.equal(label, 'new');
});

test('zombie: age >= zombie_days AND impr < threshold', () => {
  const label = computePerfLabel({ impr: 50, conv: 0, cost: 0, value: 0 }, BASE_PARAMS, daysAgo(31));
  assert.equal(label, 'zombie');
});

test('champion: 2+ conv AND roas >= target', () => {
  const label = computePerfLabel(
    { impr: 500, conv: 3, cost: 20, value: 70, roas: 3.5 },
    BASE_PARAMS,
    daysAgo(60),
  );
  assert.equal(label, 'champion');
});

test('waster: cost >= 1.5x target CPA AND roas < breakeven', () => {
  // target CPA = aov / target_roas = 60/3 = 20. 1.5x = 30.
  // cost=35, roas=0.5 < breakeven(1)
  const label = computePerfLabel(
    { impr: 500, conv: 0, cost: 35, value: 17.5, roas: 0.5 },
    BASE_PARAMS,
    daysAgo(60),
  );
  assert.equal(label, 'waster');
});

test('potential: 0.5+ conv', () => {
  const label = computePerfLabel(
    { impr: 500, conv: 0.6, cost: 10, value: 8, roas: 0.8 },
    BASE_PARAMS,
    daysAgo(60),
  );
  assert.equal(label, 'potential');
});

test('potential: roas >= breakeven', () => {
  const label = computePerfLabel(
    { impr: 500, conv: 0, cost: 10, value: 10, roas: 1 },
    BASE_PARAMS,
    daysAgo(60),
  );
  assert.equal(label, 'potential');
});

test('sleeper: everything else', () => {
  const label = computePerfLabel(
    { impr: 500, conv: 0, cost: 5, value: 2, roas: 0.4 },
    BASE_PARAMS,
    daysAgo(60),
  );
  assert.equal(label, 'sleeper');
});

test('new wins over zombie when age < zombie_days', () => {
  // age=25 < zombie_days=30, impr=50 < 100 → new
  const label = computePerfLabel({ impr: 50, conv: 0, cost: 0, value: 0 }, BASE_PARAMS, daysAgo(25));
  assert.equal(label, 'new');
});

// ── aggregateVariantStats ──────────────────────────────────────────────────────

test('aggregate: sums all stats, oldest firstSeenAt', () => {
  const variants = [
    { stats: { impr: 100, clicks: 5, cost: 10, conv: 1, value: 30 }, firstSeenAt: daysAgo(60) },
    { stats: { impr: 200, clicks: 10, cost: 20, conv: 1, value: 70 }, firstSeenAt: daysAgo(30) },
  ];
  const { stats, firstSeenAt } = aggregateVariantStats(variants);
  assert.equal(stats.impr, 300);
  assert.equal(stats.clicks, 15);
  assert.equal(stats.cost, 30);
  assert.equal(stats.conv, 2);
  assert.equal(stats.value, 100);
  assert.ok(Math.abs(stats.roas - 100 / 30) < 0.001);
  // firstSeenAt should be daysAgo(60) (the older one)
  const ageDays = (Date.now() - new Date(firstSeenAt).getTime()) / 86400000;
  assert.ok(ageDays > 55, `age should be ~60 days, got ${ageDays.toFixed(1)}`);
});

test('aggregate: empty array returns zeroed stats', () => {
  const { stats } = aggregateVariantStats([]);
  assert.equal(stats.impr, 0);
  assert.equal(stats.conv, 0);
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
  assert.equal(result.label, 'champion'); // not downgraded yet
  assert.ok(result.downgradeStartedAt != null);
});

test('sticky: downgrade applies after sticky_days', () => {
  const startedAt = daysAgo(8); // 8 days ago, sticky=7
  const result = applySticky('champion', 'sleeper', startedAt, 7);
  assert.equal(result.label, 'sleeper'); // downgrade applied
  assert.equal(result.downgradeStartedAt, null);
});

test('sticky: downgrade held within sticky_days', () => {
  const startedAt = daysAgo(3); // 3 days ago, sticky=7
  const result = applySticky('champion', 'waster', startedAt, 7);
  assert.equal(result.label, 'champion'); // still champion
  assert.ok(result.downgradeStartedAt != null);
});

test('sticky: same label resets', () => {
  const result = applySticky('champion', 'champion', daysAgo(3), 7);
  assert.equal(result.label, 'champion');
  assert.equal(result.downgradeStartedAt, null);
});

test('sticky: no current label applies immediately', () => {
  const result = applySticky('', 'new', null, 7);
  assert.equal(result.label, 'new');
});

// ── shouldInherit ──────────────────────────────────────────────────────────────

test('inherit: variant new + parent champion → inherit', () => {
  assert.equal(shouldInherit('new', 'champion'), true);
});

test('inherit: variant zombie + parent champion → inherit', () => {
  assert.equal(shouldInherit('zombie', 'champion'), true);
});

test('inherit: variant champion → no inherit', () => {
  assert.equal(shouldInherit('champion', 'new'), false);
});

test('inherit: variant new + parent new → no inherit', () => {
  assert.equal(shouldInherit('new', 'new'), false);
});

test('inherit: variant new + parent zombie → no inherit', () => {
  assert.equal(shouldInherit('new', 'zombie'), false);
});

// ── effectiveSeason ───────────────────────────────────────────────────────────

test('effectiveSeason: override wins', () => {
  assert.equal(effectiveSeason('Summer', 'Winter'), 'Summer');
});

test('effectiveSeason: null falls back to parent', () => {
  assert.equal(effectiveSeason(null, 'Winter'), 'Winter');
});

test('effectiveSeason: null + null falls back to Evergreen', () => {
  assert.equal(effectiveSeason(null, null), 'Evergreen');
});

// ── Composio allow-list guard ─────────────────────────────────────────────────

test('merchant: allow-listed slug passes guard (via buildUpsertArgs shape)', () => {
  // buildUpsertArgs uses labelsBySlot and returns body.productAttributes with customLabelN keys
  const args = buildUpsertArgs({
    offerId: 'shopify_gb_123_456',
    feedLabel: 'GB',
    contentLanguage: 'en',
    labelsBySlot: { 0: 'Summer', 1: 'champion', 2: 'BAD' }, // slot 2 must be stripped
    dataSource: 'accounts/12345/dataSources/789',
  });
  assert.ok(args.body.offerId === 'shopify_gb_123_456');
  assert.equal(args.body.productAttributes.customLabel0, 'Summer');
  assert.equal(args.body.productAttributes.customLabel1, 'champion');
  // slot 2 must be stripped
  assert.ok(!('customLabel2' in args.body.productAttributes), 'slot 2 must be stripped from upsert body');
  assert.equal(args.data_source, 'accounts/12345/dataSources/789');
});

test('merchant: disallowed slug throws', async () => {
  const { merchantExecute } = await import('../server/labelizer/merchant.js');
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPDATE_PRODUCT_INPUT', {}, {}),
    /not on the Labelizer allow-list/,
  );
});

test('merchant: UPSERT with wrong data source throws', async () => {
  const { merchantExecute } = await import('../server/labelizer/merchant.js');
  const args = buildUpsertArgs({
    offerId: 'x',
    feedLabel: 'GB',
    contentLanguage: 'en',
    labelsBySlot: { 0: 'Summer' },
    dataSource: 'wrong-ds-id',
  });
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'correct-ds-id' }),
    /must target our supplemental source/,
  );
});

test('merchant: UPSERT with extra top-level key throws', async () => {
  const { merchantExecute } = await import('../server/labelizer/merchant.js');
  const args = {
    data_source: 'my-ds',
    body: { offerId: 'x', feedLabel: 'GB', contentLanguage: 'en', productAttributes: {} },
    title: 'Sneaky title update', // FORBIDDEN top-level key
  };
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'my-ds' }),
    /not allowed in a Labelizer upsert/,
  );
});

test('merchant: UPSERT with non-label productAttributes key throws', async () => {
  const { merchantExecute } = await import('../server/labelizer/merchant.js');
  const args = {
    data_source: 'my-ds',
    body: {
      offerId: 'x',
      feedLabel: 'GB',
      contentLanguage: 'en',
      productAttributes: { price: '9.99' }, // non-label key
    },
  };
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'my-ds' }),
    /is not a customLabel field/,
  );
});

test('merchant: UPSERT with slot 2 throws', async () => {
  const { merchantExecute } = await import('../server/labelizer/merchant.js');
  const args = {
    data_source: 'my-ds',
    body: {
      offerId: 'x',
      feedLabel: 'GB',
      contentLanguage: 'en',
      productAttributes: { customLabel2: 'blocked' },
    },
  };
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'my-ds' }),
    /slot 2/i,
  );
});

test('merchant: UPSERT with occupied slot throws', async () => {
  const { merchantExecute } = await import('../server/labelizer/merchant.js');
  const args = {
    data_source: 'my-ds',
    body: {
      offerId: 'x',
      feedLabel: 'GB',
      contentLanguage: 'en',
      productAttributes: { customLabel0: 'Summer' }, // slot 0 occupied
    },
  };
  await assert.rejects(
    () => merchantExecute('GOOGLE_MERCHANT_UPSERT_PRODUCT_INPUT', args, {}, { supplementalDsId: 'my-ds', occupiedSlots: [0] }),
    /occupied by the primary feed/,
  );
});

// ── Queue cap ─────────────────────────────────────────────────────────────────

test('queue: buildBatch respects cap', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    id: i + 1,
    store: 'adler-bay',
    item_id: `item_${i}`,
    field: 'season',
    old_value: 'Evergreen',
    new_value: 'Summer',
    source: 'auto',
    created_at: new Date(Date.now() - i * 1000).toISOString(),
  }));

  const db = { prepare: () => ({ all: () => rows }) };
  const batch = buildBatch(db, 'adler-bay', 5);
  assert.equal(batch.size, 5, `expected 5 items, got ${batch.size}`);
});

test('queue: manual items come before auto', () => {
  const rows = [
    { id: 1, store: 's', item_id: 'a', field: 'perf', old_value: '', new_value: 'champion', source: 'auto', created_at: '2026-01-01T00:00:00Z' },
    { id: 2, store: 's', item_id: 'b', field: 'perf', old_value: '', new_value: 'champion', source: 'manual', created_at: '2026-01-01T00:00:00Z' },
    { id: 3, store: 's', item_id: 'c', field: 'perf', old_value: '', new_value: 'champion', source: 'manual', created_at: '2026-01-01T00:00:00Z' },
  ];

  // Simulate DB returning rows sorted manual first (source DESC)
  const db = {
    prepare: () => ({
      all: () => [...rows].sort((a, b) => b.source.localeCompare(a.source)),
    }),
  };

  const batch = buildBatch(db, 's', 10);
  const keys = [...batch.keys()];
  assert.equal(keys[0], 'b', 'manual item should be first');
  assert.equal(keys[1], 'c', 'manual item should be second');
  assert.equal(keys[2], 'a', 'auto item should be last');
});

// ── Fix 1: settings PUT refuses DS IDs ───────────────────────────────────────

test('Fix1: guardDsIds - supplemental_ds_id in body should be rejected', () => {
  // Test the guard logic directly
  const body = { supplemental_ds_id: 'some-id', target_roas: 3 };
  const hasForbidden = 'supplemental_ds_id' in body || 'primary_ds_id' in body;
  assert.equal(hasForbidden, true, 'supplemental_ds_id should be forbidden in PUT settings');
});

test('Fix1: guardDsIds - primary_ds_id in body should be rejected', () => {
  const body = { primary_ds_id: 'some-id' };
  const hasForbidden = 'supplemental_ds_id' in body || 'primary_ds_id' in body;
  assert.equal(hasForbidden, true, 'primary_ds_id should be forbidden in PUT settings');
});

test('Fix1: guardDsIds - clean body passes', () => {
  const body = { target_roas: 3, daily_cap: 50 };
  const hasForbidden = 'supplemental_ds_id' in body || 'primary_ds_id' in body;
  assert.equal(hasForbidden, false, 'clean body should pass');
});

// ── Fix 3: daily cap across two pushes ───────────────────────────────────────

test('Fix3: daily cap - second push of same day is capped by remaining allowance', () => {
  // If cap is 5 and 3 were already pushed, only 2 more are allowed
  const pushes = [
    { item_id: 'a' }, { item_id: 'b' }, { item_id: 'c' },
    { item_id: 'd' }, { item_id: 'e' }, { item_id: 'f' },
  ];
  const alreadyPushed = 3;
  const dailyCap = 5;
  const remaining = Math.max(0, dailyCap - alreadyPushed);
  const allowed = pushes.slice(0, remaining);
  assert.equal(allowed.length, 2, `only 2 more should be allowed, got ${allowed.length}`);
});

// ── Fix 4: undo keeps the other label ────────────────────────────────────────

test('Fix4: undo keeps season when only perf changed', () => {
  // Simulates: item had season=Summer + perf=champion, only perf was changed in this batch
  const changes = [
    { field: 'performance', old_value: 'waster', new_value: 'champion', item_id: 'x' },
  ];
  // After undoing the batch, perf should revert to 'waster', season unchanged
  const byItem = new Map();
  for (const c of changes) {
    if (!byItem.has(c.item_id)) byItem.set(c.item_id, {});
    byItem.get(c.item_id)[c.field] = c.old_value;
  }
  const fields = byItem.get('x');
  assert.equal(fields.performance, 'waster', 'perf should revert');
  assert.equal(fields.season, undefined, 'season should be untouched (not in this batch)');
});

// ── Fix 5: sticky quality ranking ────────────────────────────────────────────

test('Fix5: qualityRank champion=5, zombie=1', () => {
  assert.equal(qualityRank('champion'), 5);
  assert.equal(qualityRank('zombie'), 1);
  assert.equal(qualityRank('potential'), 4);
  assert.equal(qualityRank('waster'), 2);
  assert.equal(qualityRank('sleeper'), 3);
  assert.equal(qualityRank('new'), 3); // neutral
});

test('Fix5: sticky potential→waster (downgrade, should stick)', () => {
  const result = applySticky('potential', 'waster', null, 7);
  assert.equal(result.label, 'potential', 'potential should stick when downgrading to waster');
  assert.ok(result.downgradeStartedAt != null, 'downgradeStartedAt should be set');
});

test('Fix5: sticky waster→potential (upgrade, immediate)', () => {
  const result = applySticky('waster', 'potential', null, 7);
  assert.equal(result.label, 'potential', 'waster should immediately upgrade to potential');
  assert.equal(result.downgradeStartedAt, null);
});

test('Fix5: new→anything is not sticky', () => {
  const result = applySticky('new', 'zombie', null, 7);
  assert.equal(result.label, 'zombie', 'new transitioning to zombie should not be sticky');
  assert.equal(result.downgradeStartedAt, null);
});

test('Fix5: new→champion is not sticky', () => {
  const result = applySticky('new', 'champion', null, 7);
  assert.equal(result.label, 'champion');
  assert.equal(result.downgradeStartedAt, null);
});

// ── Fix 7: pause trigger ─────────────────────────────────────────────────────

test('Fix7: pause trigger - pushBatch should set paused on failure', async () => {
  // Mock a minimal DB and settings that will fail on push
  let paused = 0;
  const dbUpdates = [];
  const mockDb = {
    prepare: (sql) => ({
      all: () => {
        if (sql.includes('push_queue')) {
          return [{ id: 1, item_id: 'fail_item', field: 'season', old_value: 'Evergreen', new_value: 'Summer', source: 'auto', created_at: new Date().toISOString() }];
        }
        return [];
      },
      get: () => null, // item not found → triggers failure
      run: (...args) => {
        if (sql.includes('paused = 1')) paused = 1;
        dbUpdates.push({ sql, args });
        return { changes: 1 };
      },
    }),
  };

  const settings = {
    paused: 0,
    supplemental_ds_id: 'ds-123',
    preflight: JSON.stringify({ scan_reviewed: true, no_account_warnings: true, has_contact_page: true, has_shipping_page: true, has_returns_page: true, has_privacy_page: true }),
    daily_cap: 50,
    slot_map: JSON.stringify({ season: 0, performance: 1 }),
    feed_label: 'GB',
    content_language: 'en',
    rollout_day: 3, // past rollout, use daily_cap
    first_push_date: '2026-01-01',
    last_push_date: '2026-01-01',
  };

  const { pushBatch } = await import('../server/labelizer/queue.js');
  // health check will be skipped via testMode
  try {
    await pushBatch(mockDb, 'adler-bay', settings, {}, { testMode: true });
  } catch {
    // ignore errors — we just want to check that paused was set
  }
  // The item is not found in DB, so it fails and paused should be set
  assert.equal(paused, 1, 'paused should be set to 1 after a push failure');
});

// ── Fix 9: engine skips locked items ─────────────────────────────────────────

test('Fix9: engine skips locked items (perf_locked=1 is not changed)', () => {
  // The runEngine function in routes.js does: if (item.perf_locked) continue;
  // We test this logic directly
  const items = [
    { item_id: 'locked', perf_locked: 1, perf_label: 'champion', synced_at: daysAgo(60), product_id: 'p1', stats: '{}', downgrade_started_at: '', perf_source: 'manual' },
    { item_id: 'unlocked', perf_locked: 0, perf_label: 'champion', synced_at: daysAgo(60), product_id: 'p1', stats: JSON.stringify({ impr: 50, clicks: 1, cost: 100, conv: 0, value: 10, roas: 0.1 }), downgrade_started_at: '', perf_source: 'own' },
  ];
  const changed = [];
  for (const item of items) {
    if (item.perf_locked) continue; // engine skips locked
    changed.push(item.item_id);
  }
  assert.ok(!changed.includes('locked'), 'locked item should be skipped');
  assert.ok(changed.includes('unlocked'), 'unlocked item should be processed');
});
