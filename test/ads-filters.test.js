import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { openDatabase } from '../server/db.js';
import { mockFetch } from '../server/ads/mock.js';
import { syncStore } from '../server/ads/sync.js';
import { queryProducts, normalizeFilters } from '../server/ads/query.js';
import { BUILTIN_PRESETS } from '../server/ads/presets.js';

process.env.ADS_MOCK = '1';

// Pin the clock: the mock generator is seeded per (product:date), so the synced
// 30-day window must end on the same "yesterday" no matter when the test runs.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-12T12:00:00-05:00').getTime() });

// One synced mock db shared by the query tests (fixtures are deterministic).
const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-ads-filters-')) });
await syncStore(db, 'adler-house', { backfill: true, fetchImpl: mockFetch });

function ids(result) {
  return result.rows.map((row) => row.product_id);
}

function query(params) {
  return queryProducts(db, { store: 'adler-house', limit: 200, ...params });
}

test('built-in presets match the expected fixture products', () => {
  // $19+ · ROAS < 2: ACTIVE, not excluded, spend >= 19, roas < 2.
  const low = query({ preset: 'low-roas' });
  assert.deepEqual([...ids(low)].sort(), ['1001', '1002', '1003', '1006', '1007', '1008']);
  assert.equal(ids(low)[0], '1008', 'sorted by spend desc');

  // Active: ACTIVE and not excluded. 1005 is ACTIVE but excluded; 1004 DRAFT; 1011 ARCHIVED.
  const active = query({ preset: 'active' });
  assert.deepEqual([...ids(active)].sort(), ['1001', '1002', '1003', '1006', '1007', '1008', '1009', '1010', '1012']);
  assert.ok(!ids(active).includes('1005'), 'excluded product stays out of Active');

  // CPC check: Active with spend >= 10, sorted by cpc desc. 1009 has no spend.
  const cpc = query({ preset: 'cpc-check' });
  assert.deepEqual([...ids(cpc)].sort(), ['1001', '1002', '1003', '1006', '1007', '1008', '1010', '1012']);
  assert.equal(ids(cpc)[0], '1002', 'highest CPC first');
});

test('every built-in preset has an id, a label and filters', () => {
  for (const preset of BUILTIN_PRESETS) {
    assert.ok(preset.id && preset.label && preset.filters, preset.id);
    assert.equal(preset.filters.status, 'ACTIVE');
    assert.equal(preset.filters.excluded, 'no');
  }
});

test('search finds products by name, product ID and variant ID (variant resolves the parent)', () => {
  const byVariant = query({ q: '2010' });
  assert.deepEqual(ids(byVariant), ['1002'], 'variant 2010 belongs to product 1002');

  const byId = query({ q: '1003' });
  assert.deepEqual(ids(byId), ['1003']);

  const byName = query({ q: ids(query({})).length ? query({}).rows.find((r) => r.product_id === '1001').title.slice(0, 6).toLowerCase() : '' });
  assert.ok(ids(byName).includes('1001'), 'name substring, case-insensitive');
});

test('ROAS max is strictly "<"', () => {
  const roas1001 = query({ q: '1001' }).rows[0].range.roas;
  assert.equal(roas1001, 1.18, 'fixture sanity');
  const strict = query({ filters: JSON.stringify({ roas: { max: 1.18 } }) });
  assert.ok(!ids(strict).includes('1001'), 'roas == max is out');
  const open = query({ filters: JSON.stringify({ roas: { max: 1.19 } }) });
  assert.ok(ids(open).includes('1001'), 'roas just under max is in');
});

test('price range matches when any part of the product range overlaps', () => {
  // 1003 sells for 119.99 - 129.99.
  const overlap = query({ filters: JSON.stringify({ price: { min: 120, max: 125 } }) });
  assert.ok(ids(overlap).includes('1003'), 'window inside the product range overlaps');
  const below = query({ filters: JSON.stringify({ price: { max: 119.99 } }) });
  assert.ok(ids(below).includes('1003'), 'price.min of the product touches the max bound');
  const above = query({ filters: JSON.stringify({ price: { min: 130 } }) });
  assert.ok(!ids(above).includes('1003'), 'entirely above the product range');
});

test('published filter drops drafts without a publish date; UNLISTED maps to UNKNOWN', () => {
  const published = query({ filters: JSON.stringify({ published: { from: '2000-01-01' } }) });
  assert.ok(!ids(published).includes('1004'), 'draft without publish date fails any published filter');
  assert.equal(normalizeFilters({ status: 'UNLISTED' }).status, 'UNKNOWN');
});

test('saved filters: create, list with counts, rename, delete; built-ins are protected', async () => {
  const { createApp } = await import('../server/app.js');
  const app = createApp(db);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, pathname, body) => {
    const response = await fetch(base + pathname, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    // Create.
    const created = await call('POST', '/api/ads/filters', {
      store: 'adler-house',
      name: 'Winners',
      filters: { status: 'ACTIVE', excluded: 'no', roas: { min: 2 } },
    });
    assert.equal(created.status, 200);
    const id = created.body.filter.id;
    assert.ok(Number.isInteger(id));

    // List: built-ins first with builtin:true and counts, then the saved one.
    const list = await call('GET', '/api/ads/filters?store=adler-house');
    assert.equal(list.status, 200);
    const chips = list.body.filters;
    assert.deepEqual(chips.slice(0, 3).map((chip) => chip.id), ['low-roas', 'active', 'cpc-check']);
    assert.ok(chips.slice(0, 3).every((chip) => chip.builtin === true));
    assert.equal(chips.find((chip) => chip.id === 'low-roas').count, 6);
    assert.equal(chips.find((chip) => chip.id === 'active').count, 9);
    assert.equal(chips.find((chip) => chip.id === 'cpc-check').count, 8);
    const saved = chips.find((chip) => chip.id === id);
    assert.equal(saved.builtin, false);
    // ACTIVE, not excluded, roas >= 2: 1010 (4.52) and 1012 (2.43); 1005 (2.64) is excluded.
    assert.equal(saved.count, 2);

    // Unnamed create is rejected.
    const unnamed = await call('POST', '/api/ads/filters', { store: 'adler-house', name: ' ', filters: {} });
    assert.equal(unnamed.status, 400);

    // Rename.
    const renamed = await call('PATCH', `/api/ads/filters/${id}`, { name: 'Real winners' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.filter.name, 'Real winners');

    // Built-ins can't be renamed or deleted.
    assert.equal((await call('PATCH', '/api/ads/filters/low-roas', { name: 'x' })).status, 400);
    assert.equal((await call('DELETE', '/api/ads/filters/active')).status, 400);

    // Delete.
    assert.equal((await call('DELETE', `/api/ads/filters/${id}`)).status, 200);
    assert.equal((await call('DELETE', `/api/ads/filters/${id}`)).status, 404);
    const after = await call('GET', '/api/ads/filters?store=adler-house');
    assert.ok(!after.body.filters.some((chip) => chip.id === id));
  } finally {
    server.close();
  }
});

test('spend filter reads USD for a GBP shop with CAD ads (never £19 for $19)', async () => {
  const { spendUsd } = await import('../server/ads/query.js');
  const { TO_USD } = await import('../server/spy/fx.js');
  const cur = { ads: 'CAD', store: 'GBP' };
  // Per-day ads→USD sum wins.
  assert.equal(spendUsd({ cost_ads: 30, cost_store: 16, cost_usd: 21.5 }, cur), 21.5);
  // No stored USD rate: convert the GBP spend at the live rate.
  assert.equal(spendUsd({ cost_ads: 30, cost_store: 16, cost_usd: null }, cur), 16 * TO_USD.GBP);
  // USD on either side is read straight.
  assert.equal(spendUsd({ cost_ads: 19, cost_store: 15 }, { ads: 'USD', store: 'GBP' }), 19);
  assert.equal(spendUsd({ cost_ads: 26, cost_store: 19 }, { ads: 'CAD', store: 'USD' }), 19);
});
