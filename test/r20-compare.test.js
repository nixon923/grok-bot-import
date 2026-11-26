/**
 * R20: compare-at never advertises more than 50% off, and capped values end in 9.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { capCompareAt, compareForTier } from '../server/compareTiers.js';
import { _test } from '../server/importv2/shopifyPush.js';

describe('compare-at stays at or under 50% off', () => {
  it('every tier, across a wide price sweep, is never more than 50% off', () => {
    for (let cents = 599; cents <= 29999; cents += 100) {
      const price = cents / 100;
      for (const tier of ['deep', 'mid', 'light']) {
        const compare = compareForTier(price, tier);
        if (compare == null) continue;
        assert.ok(compare > price, `${tier} ${price} -> ${compare} must exceed the price`);
        assert.ok(1 - price / compare <= 0.5 + 1e-9, `${tier} ${price} -> ${compare} is more than 50% off`);
      }
    }
  });

  it('keeps the plain round-up-to-$5 when it is already under the cap', () => {
    assert.equal(compareForTier(79.99, 'mid'), 115);
    assert.equal(compareForTier(79.99, 'deep'), 159);
    assert.equal(compareForTier(44.99, 'none'), null);
  });

  it('caps to the largest whole dollar ending in 9', () => {
    assert.equal(compareForTier(44.99, 'deep'), 89);
    assert.equal(compareForTier(29.99, 'deep'), 59);
    assert.equal(compareForTier(59.99, 'deep'), 119);
    for (const price of [29.99, 34.99, 39.99, 44.99, 49.99, 54.99, 59.99, 64.99]) {
      const compare = compareForTier(price, 'deep');
      assert.equal(compare % 10, 9, `${price} -> ${compare}`);
    }
  });

  it('clamps values from older or hand-edited data', () => {
    assert.equal(capCompareAt(44.99, 120), 89);
    assert.equal(capCompareAt(44.99, 70), 70);
    assert.equal(capCompareAt(0, 70), 70);
  });

  it('the Shopify variant input is clamped too', () => {
    const { input } = _test.buildProductSetInput(
      { shopifyOptions: [], variantCombinations: [] }, {},
      { title: 'Coat', description_html: '<p>Wool.</p>', price: '44.99', compare_tier: 'deep' },
      'offer', 'Color', 'Size', { market: 'US', name: 'Adler House' },
    );
    const compare = Number(input.variants[0].compareAtPrice);
    assert.ok(1 - 44.99 / compare <= 0.5);
    assert.equal(input.status, 'DRAFT');
  });
});
