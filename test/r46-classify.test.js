import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyListing, CLASSIFIER_VERSION } from '../server/spy/signals.js';

test('R46 Classify: CLASSIFIER_VERSION is 2', () => {
  assert.equal(CLASSIFIER_VERSION, 2);
});

test("R46 Classify: Men's jacket from a Women's Fashion store → men", () => {
  const result = classifyListing({
    title: "Men's Winter Jacket",
    productType: 'Jacket',
    tags: ['men', 'winter'],
    storeCategory: "Women's Fashion",
    collection: '',
  });
  assert.equal(result.department, 'men', `expected men, got ${result.department}`);
});

test("R46 Classify: Christmas Tree Ornament from Women's Fashion store → home + winter", () => {
  const result = classifyListing({
    title: 'Christmas Tree Ornament Set',
    productType: 'Home Decor',
    tags: ['christmas', 'ornament'],
    storeCategory: "Women's Fashion",
    collection: 'Holiday',
  });
  assert.equal(result.department, 'home', `expected home, got ${result.department}`);
  assert.equal(result.season, 'winter', `expected winter, got ${result.season}`);
});

test('R46 Classify: German Herren Winter Polo → men', () => {
  const result = classifyListing({
    title: 'Herren Winter Polo Shirt',
    productType: 'Shirt',
    tags: [],
    storeCategory: "Women's Fashion",
    collection: '',
  });
  assert.equal(result.department, 'men', `expected men, got ${result.department}`);
});

test('R46 Classify: Elegant Midi Dress → women', () => {
  const result = classifyListing({
    title: 'Elegant Midi Dress',
    productType: 'Dress',
    tags: ['women', 'formal'],
    storeCategory: "Women's Fashion",
    collection: '',
  });
  assert.equal(result.department, 'women', `expected women, got ${result.department}`);
});

test('R46 Classify: LED Lamp from Women Fashion store → home', () => {
  const result = classifyListing({
    title: 'LED Lamp Desk Light',
    productType: 'Lighting',
    tags: ['lamp', 'light'],
    storeCategory: "Women's Fashion",
    collection: '',
  });
  assert.equal(result.department, 'home', `expected home, got ${result.department}`);
});

test('R46 Classify: Advent Calendar from Women Fashion store → home + winter', () => {
  const result = classifyListing({
    title: 'Beauty Advent Calendar 2026',
    productType: 'Gift',
    tags: ['advent'],
    storeCategory: "Women's Fashion",
    collection: '',
  });
  assert.equal(result.department, 'home', `expected home, got ${result.department}`);
  assert.equal(result.season, 'winter', `expected winter, got ${result.season}`);
});

test('R46 Classify: Kids Play Tent from Women Fashion store → home', () => {
  const result = classifyListing({
    title: 'Kids Play Tent Playhouse Indoor',
    productType: 'Toy',
    tags: ['toy', 'tent'],
    storeCategory: "Women's Fashion",
    collection: 'Kids',
  });
  assert.equal(result.department, 'home', `expected home, got ${result.department}`);
});

test('R46 Classify: product with no product-level gender → falls back to store Women → women', () => {
  const result = classifyListing({
    title: 'Classic Blazer',
    productType: 'Top',
    tags: [],
    storeCategory: "Women's Fashion",
    collection: '',
  });
  // No gender in title/tags/collection, falls back to storeCategory
  assert.equal(result.department, 'women', `expected women (store fallback), got ${result.department}`);
});

test('R46 Classify: manual override field (class_manual) is not tested here — it is a DB-level guard', () => {
  // classifyListing itself does not handle class_manual; backfillSpyClasses skips rows with class_manual=1.
  // This test is a documentation assertion.
  assert.ok(true);
});

test('R46 Classify: xmas in title → winter season', () => {
  const result = classifyListing({
    title: 'Xmas Tree Decoration',
    productType: '',
    tags: [],
    storeCategory: '',
    collection: '',
  });
  assert.equal(result.season, 'winter');
});

test('R46 Classify: festive in title → winter season', () => {
  const result = classifyListing({
    title: 'Festive Holiday Party Dress',
    productType: '',
    tags: [],
    storeCategory: "Women's Fashion",
    collection: '',
  });
  assert.equal(result.season, 'winter');
});
