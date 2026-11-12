import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applyMaxCogsPctGrossOrder,
  calculateSuggestedPricingFromCogsUsd,
  cogsPctOfGrossOrder,
  isCharmPrice,
  resolveCogsPctBand,
  snapSuggestedSalePrice,
  snapUpToCharmPrice,
  suggestSalePriceForCogsUsd,
} from '../server/charmPricing.js';
import { assignCompareTier, compareForTier, slotsFor, takeCompareTier } from '../server/compareTiers.js';
import { openDatabase } from '../server/db.js';
import { beroasFor } from '../server/pricing.js';

test('charm prices round up and never down', () => {
  assert.equal(snapSuggestedSalePrice(36.67), 39.99);
  assert.equal(snapSuggestedSalePrice(40.42), 44.99);
  assert.equal(snapSuggestedSalePrice(30), 34.99);
  assert.equal(snapSuggestedSalePrice(50), 54.99);
  assert.equal(snapSuggestedSalePrice(24), 24.99);
  assert.equal(snapSuggestedSalePrice(34), 34.99);
});

test('COGS bands match the original', () => {
  assert.deepEqual(resolveCogsPctBand(14), { minPct: 25, maxPct: 30, targetPct: 27.5 });
  assert.deepEqual(resolveCogsPctBand(15), { minPct: 25, maxPct: 30, targetPct: 27.5 });
  assert.deepEqual(resolveCogsPctBand(16), { minPct: 33, maxPct: 35, targetPct: 33 });
});

test('snapUpToCharmPrice only moves upward', () => {
  assert.equal(snapUpToCharmPrice(41.99), 44.99);
  assert.equal(snapUpToCharmPrice(49.15), 49.99);
  assert.equal(snapUpToCharmPrice(50), 54.99);
  assert.equal(snapUpToCharmPrice(0.5), 4.99);
  assert.equal(snapUpToCharmPrice(49.99), 49.99);
  assert.equal(snapUpToCharmPrice(44.99), 44.99);
});

test('suggestion prices match the original fixtures', () => {
  assert.equal(suggestSalePriceForCogsUsd(20), 54.99);
  assert.equal(suggestSalePriceForCogsUsd(21), 54.99);
  assert.equal(suggestSalePriceForCogsUsd(25), 69.99);
  const low = calculateSuggestedPricingFromCogsUsd(8);
  assert.equal(low.price, 29.99);
  assert.equal(calculateSuggestedPricingFromCogsUsd(11.99).price, 29.99);
  const mid = calculateSuggestedPricingFromCogsUsd(15);
  assert.equal(isCharmPrice(mid.price), true);
  assert.ok(mid.price >= 39.99);
  const high = calculateSuggestedPricingFromCogsUsd(25);
  assert.equal(high.price, 69.99);
  assert.ok(high.cogs_pct >= 32);
});

test('max COGS percent raises onto a charm price', () => {
  assert.equal(applyMaxCogsPctGrossOrder(29.99, 8), 29.99);
  const raised = applyMaxCogsPctGrossOrder(39.99, 20);
  assert.ok(raised > 39.99);
  assert.ok(cogsPctOfGrossOrder(raised, 20) <= 35);
  assert.equal(isCharmPrice(raised), true);
});

test('compare-at tiers split a batch 40/20/20/20 and round up to a clean five', () => {
  assert.deepEqual(slotsFor(50), { deep: 20, mid: 10, light: 10, none: 10 });
  assert.deepEqual(slotsFor(10), { deep: 4, mid: 2, light: 2, none: 2 });
  assert.equal(compareForTier(44.99, 'deep'), 90);
  assert.equal(compareForTier(44.99, 'none'), null);
  const counts = { deep: 0, mid: 0, light: 0, none: 0 };
  assert.equal(assignCompareTier(counts, 10), 'deep');
  counts.deep = 20;
  assert.equal(assignCompareTier(counts, 10), 'mid');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-compare-'));
  const db = openDatabase({ dataDir: dir });
  const first = takeCompareTier(db, 'adler-house', 9);
  const second = takeCompareTier(db, 'adler-house', 2);
  assert.equal(first.tier, 'deep');
  assert.equal(second.tier, 'none');
  assert.equal(first.counts.deep, 1);
  assert.equal(second.counts.none, 1);
  db.close();
});

test('BEROAS uses store shipping, which is 0 for Adler', () => {
  const row = beroasFor({ price: 39.99, cogs: 15.83, store: { shipping_local: 0 } });
  assert.equal(row.shipping, 0);
  assert.ok(row.beroas > 1);
  const withShip = beroasFor({ price: 39.99, cogs: 15.83, shipping: 7.99 });
  assert.equal(withShip.shipping, 7.99);
});
