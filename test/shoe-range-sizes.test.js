import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expandShoeSizeRanges, applyMarketShoeSizes } from '../server/importv2/shoeSizes.js';

function rangePayload(extra = {}) {
  const sizes = ['35-36', '37-38', '39-40', '41-42'];
  const colors = ['Black', 'Pink'];
  return {
    tags: ['WOMEN', 'SHOES'],
    shopifyOptions: [
      { name: 'Color', values: colors.map((c) => ({ name: c, value: c })) },
      { name: 'Size', values: sizes.map((s) => ({ name: s, value: s })) },
    ],
    variantCombinations: colors.flatMap((c) => sizes.map((s) => ({
      optionValues: [c, s], skuId: `${c}-${s}`, price: 2.69, variant_stock: true,
    }))),
    ...extra,
  };
}

const usSizes = (p) => p.shopifyOptions[1].values.map((v) => v.value);

test('range sizes 35-36 … 41-42 land as every US size, not every other one', () => {
  const p = rangePayload({ shoeEuMin: 35, shoeEuMax: 42 });
  expandShoeSizeRanges(p);
  assert.deepEqual(p.shopifyOptions[1].values.map((v) => v.value), ['35', '36', '37', '38', '39', '40', '41', '42']);
  applyMarketShoeSizes(p, { market: 'US' });
  assert.deepEqual(usSizes(p), ['4', '4.5', '5', '5.5', '6', '6.5', '7', '7.5', '8', '8.5', '9', '9.5', '10', '10.5', '11', '11.5']);
  assert.equal(p.variantCombinations.length, 2 * 16);
  assert.equal(new Set(p.variantCombinations.map((c) => c.skuId)).size, 32);
});

test('only the EU sizes picked in the plugin are kept', () => {
  const p = rangePayload({ shoeEuSizes: [36, 37, 38, 40, 41] });
  expandShoeSizeRanges(p);
  assert.deepEqual(p.shopifyOptions[1].values.map((v) => v.value), ['36', '37', '38', '40', '41']);
});

test('min/max from scraped are honoured', () => {
  const p = rangePayload({ scraped: { shoeEuMin: 37, shoeEuMax: 40 } });
  expandShoeSizeRanges(p);
  assert.deepEqual(p.shopifyOptions[1].values.map((v) => v.value), ['37', '38', '39', '40']);
});

test('plain single sizes are left alone', () => {
  const p = rangePayload();
  p.shopifyOptions[1].values = [{ name: '38', value: '38' }];
  p.variantCombinations = [{ optionValues: ['Black', '38'], skuId: 'a' }];
  assert.equal(expandShoeSizeRanges(p).applied, false);
  assert.equal(p.variantCombinations.length, 1);
});

test('non-shoe listings are untouched', () => {
  const p = rangePayload({ tags: ['WOMEN', 'TOPS'] });
  assert.equal(expandShoeSizeRanges(p).applied, false);
});
