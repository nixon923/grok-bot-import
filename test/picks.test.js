import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { getSetting, openDatabase, updateStore } from '../server/db.js';
import { allocate, rankCandidates, scoreItem } from '../server/picks/engine.js';
import { acceptPicks, addOverflow, ensureWeek, listPicks, requestMore, skipPick } from '../server/picks/repo.js';
import { isCharmPrice } from '../server/charmPricing.js';
import { quoteOffer, equivalentCogsPct, publishPricing, priceFor } from '../server/pricing.js';
import { patchStoreSettings } from '../server/storeSettings.js';

const us = {
  cny_per_currency: 7.2,
  duty_pct: 0,
  vat_pct: 0,
  shipping_local: 8.5,
  cogs_target_pct: 34,
  price_ending: 'none',
  price_floor: 0,
  compare_at_multiplier: 0,
};

test('COGS percent price replaces margin, including launch, expiry, rounding, and floor', () => {
  assert.equal(equivalentCogsPct({ marginPct: 55, vatPct: 0 }), 45);
  assert.equal(equivalentCogsPct({ marginPct: 55, vatPct: 20 }), 37.5);
  const normal = quoteOffer(72, us, new Date('2026-11-11T00:00:00Z'));
  assert.ok(normal.cogs > 0);
  assert.equal(isCharmPrice(normal.price), true);
  assert.equal(normal.cogs_pct, 34);
  assert.equal(normal.launch, false);

  const launch = quoteOffer(72, { ...us, launch_cogs_pct: 50, launch_until: '2026-12-01' }, new Date('2026-11-11T00:00:00Z'));
  assert.equal(launch.launch, true);
  assert.equal(isCharmPrice(launch.price), true);
  assert.ok(launch.price <= normal.price);

  const expired = quoteOffer(72, { ...us, launch_cogs_pct: 50, launch_until: '2026-11-01' }, new Date('2026-11-11T00:00:00Z'));
  assert.equal(expired.launch, false);
  assert.equal(expired.price, normal.price);

  const rounded = quoteOffer(72, { ...us, price_ending: '.99', price_floor: 40, compare_at_multiplier: 2 }, new Date('2026-11-11T00:00:00Z'), { tier: 'deep' });
  assert.equal(isCharmPrice(rounded.price), true);
  assert.ok(rounded.compare_at > rounded.price);
  assert.ok(1 - rounded.price / rounded.compare_at <= 0.5 + 1e-9);
});

test('Shopify publish price follows the store COGS percent', () => {
  const store = {
    currency: 'USD',
    currency_symbol: '$',
    cny_per_currency: 7.2,
    duty_pct: 0,
    vat_pct: 0,
    shipping_local: 8.5,
    cogs_target_pct: 34,
    price_ending: 'none',
    price_floor: 0,
    compare_at_multiplier: 0,
  };
  const now = new Date('2026-11-11T00:00:00Z');
  const published = publishPricing({ cost_cny: 72, margin_pct: 10 }, store, now);
  const quote = quoteOffer(72, store, now);
  assert.equal(published.retail, quote.price);
  assert.equal(published.cogs_pct, 34);
  assert.notEqual(published.retail, priceFor({ cost_cny: 72, margin_pct: 10 }, store).retail);
  const launchStore = { ...store, launch_cogs_pct: 50, launch_until: '2026-12-01' };
  const launched = publishPricing({ cost_cny: 72, margin_pct: 55 }, launchStore, now);
  assert.equal(launched.launch, true);
  assert.equal(launched.retail, quoteOffer(72, launchStore, now).price);
  assert.ok(launched.retail <= published.retail);
});

test('scorer is deterministic and allocation lets same family span multiple stores', () => {
  const now = new Date('2026-01-15T00:00:00Z');
  const item = {
    source: 'spy',
    source_id: 1,
    title: 'Wool coat',
    image_url: 'https://cdn.shopify.com/s/files/coat.jpg',
    season: 'summer',
    department: 'women',
    first_seen_at: '2026-01-10T00:00:00Z',
    best_rank: 4,
    available: 1,
    cost_cny: 40,
    competitor_store_id: 1,
  };
  const a = scoreItem(item, { now, replicas: 3, gap: true, leadWeeks: 12 });
  const b = scoreItem(item, { now, replicas: 3, gap: true, leadWeeks: 12 });
  assert.deepEqual(a, b);
  assert.ok(a.glyphs.some((glyph) => glyph.label === 'Ahead'));
  assert.ok(a.glyphs.length <= 2);

  const ranked = rankCandidates([
    { ...item, family_key: 't:coat wool' },
    { ...item, source_id: 2, competitor_store_id: 2, family_key: 't:coat wool' },
    { ...item, source_id: 3, title: 'Linen dress', season: 'summer', family_key: 't:dress linen', competitor_store_id: 3, best_rank: null },
  ], { now, leadWeeks: 12 });
  const stores = [
    { slug: 'adler-house', market: 'US', quota: 1, departments: ['women', 'men', 'home', 'misc'] },
    { slug: 'adler-west', market: 'US', quota: 1, departments: ['women', 'men', 'home', 'misc'] },
    { slug: 'adler-bay', market: 'UK', quota: 1, departments: ['women'] },
  ];
  const assigned = allocate(ranked, stores);
  // Winners win on every store: coat now appears on all three (R39 rule change).
  const coat = assigned.filter((row) => row.item.family_key === 't:coat wool').map((row) => row.store_slug).sort();
  assert.deepEqual(coat, ['adler-bay', 'adler-house', 'adler-west']);

  // With adler-house having overflow=1 (cap=2), coat fills all three; dress fits adler-house's second slot.
  const overflow = allocate(ranked, stores.map((store) => ({ ...store, quota: 1 })), { overflow: { 'adler-house': 1 } });
  const us = overflow.filter((row) => row.store_slug !== 'adler-bay');
  // No store gets the same family twice.
  const perStore = new Map();
  for (const row of us) {
    const fams = perStore.get(row.store_slug) || [];
    fams.push(row.item.family_key);
    perStore.set(row.store_slug, fams);
  }
  for (const fams of perStore.values()) {
    assert.equal(new Set(fams).size, fams.length, 'No store gets the same family twice');
  }
  // Coat appears on both US stores; dress fits adler-house's second slot.
  const usCoat = us.filter((row) => row.item.family_key === 't:coat wool').map((row) => row.store_slug).sort();
  assert.ok(usCoat.includes('adler-house') && usCoat.includes('adler-west'));
});

test('skip is remembered and request-more pages the same ranking', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-picks-'));
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 1, pick_departments: ['women', 'men', 'home', 'misc'] });
  updateStore(db, 'adler-bay', { pick_quota: 1, pick_departments: ['women'] });
  const store = db.prepare(`SELECT id FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
  const stamp = '2026-11-01T00:00:00.000Z';
  const insert = db.prepare(
    `INSERT INTO spy_products (
      store_id, handle, title, product_url, image_url, class_season, class_department, class_version,
      first_seen_at, updated_at, status, available
    ) VALUES (?, ?, ?, ?, ?, 'summer', 'women', 1, ?, ?, 'new', 1)`,
  );
  const names = ['Red wool coat', 'Blue linen dress', 'Black leather belt', 'Green silk skirt'];
  for (let i = 0; i < names.length; i += 1) {
    insert.run(store.id, `piece-${i}`, names[i], `https://york-fashion.com/products/piece-${i}`, `https://cdn.shopify.com/s/files/piece-${i}.jpg`, stamp, stamp);
  }
  const now = new Date('2026-11-11T00:00:00Z');
  const week = ensureWeek(db, now);
  const first = listPicks(db, { store: 'adler-house', week, now });
  assert.equal(first.items.length, 1);
  skipPick(db, first.items[0].id);
  const later = new Date('2026-11-18T00:00:00Z');
  ensureWeek(db, later);
  const next = listPicks(db, { store: 'adler-house', now: later });
  assert.equal(next.items.some((item) => item.source_id === first.items[0].source_id), false);

  addOverflow(db, 'adler-house', 2, later);
  const more = requestMore(db, { store: 'adler-house', limit: 2, now: later });
  assert.equal(more.added, 2);
  assert.ok(more.items.length >= 2);
  db.close();
});

test('bot can patch store settings and the price follows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-settings-'));
  const db = openDatabase({ dataDir: dir });
  const app = createApp(db);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = getSetting(db, 'bot_api_key');
  try {
    const bad = await fetch(`${base}/bot/v1/stores/adler-bay/settings`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ cogs_target_pct: 99 }),
    });
    assert.equal(bad.status, 400);
    const ok = await fetch(`${base}/bot/v1/stores/adler-bay/settings`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ cogs_target_pct: 34, launch_cogs_pct: 50, launch_until: '2026-11-01', price_ending: '.95', price_floor: 15 }),
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.settings.cogs_target_pct, 34);
    assert.equal(body.settings.launch_active, false);
    const saved = patchStoreSettings(db, 'adler-bay', { launch_until: new Date(Date.now() + 86400000).toISOString().slice(0, 10) });
    assert.equal(saved.launch_active, true);
    const quoted = quoteOffer(90, { ...saved, cny_per_currency: saved.cny_per_currency, shipping_local: saved.shipping_local, duty_pct: saved.duty_pct });
    assert.equal(quoted.launch, true);
    assert.equal(Math.round((quoted.price % 1) * 100), 99);
  } finally {
    server.close();
    db.close();
  }
});

test('accept sends a pick to the queue and does not publish it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-accept-'));
  const db = openDatabase({ dataDir: dir });
  updateStore(db, 'adler-house', { pick_quota: 5 });
  const store = db.prepare(`SELECT id FROM spy_stores WHERE domain = 'york-fashion.com'`).get();
  const stamp = new Date().toISOString();
  db.prepare(
    `INSERT INTO spy_products (store_id, handle, title, product_url, image_url, class_season, class_department, class_version, first_seen_at, updated_at, status)
     VALUES (?, 'wool-coat', 'Wool winter coat', 'https://york-fashion.com/products/wool-coat', 'https://cdn.shopify.com/s/files/wool.jpg', 'winter', 'women', 1, ?, ?, 'new')`,
  ).run(store.id, stamp, stamp);
  ensureWeek(db, new Date());
  const picks = listPicks(db, { store: 'adler-house' });
  assert.ok(picks.items.length >= 1);
  const result = acceptPicks(db, [picks.items[0].id]);
  const candidate = db.prepare('SELECT status, store_slug FROM candidates WHERE id = ?').get(result.accepted[0].candidate_id);
  assert.equal(candidate.status, 'candidate');
  assert.equal(candidate.store_slug, 'adler-house');
  const jobs = db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n;
  assert.equal(jobs, 0);
  db.close();
});
