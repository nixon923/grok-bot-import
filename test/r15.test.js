/**
 * Round 15: 49% compare-at is pushed, and a variant image counts only if it
 * is still in the gallery.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assignCompareTier, compareForTier, slotsFor } from '../server/compareTiers.js';
import { swatchUrlForColour } from '../server/importv2/colourMatch.js';

describe('compare-at 49/30/10/none', () => {
  it('fills a batch of 50 in order and prices deep as 49% off', () => {
    assert.deepEqual(slotsFor(50), { deep: 20, mid: 10, light: 10, none: 10 });
    const counts = { deep: 0, mid: 0, light: 0, none: 0 };
    assert.equal(assignCompareTier(counts, 1), 'deep');
    counts.deep = 20;
    assert.equal(assignCompareTier(counts, 10), 'mid');
    counts.mid = 10;
    counts.light = 10;
    assert.equal(assignCompareTier(counts, 10), 'none');
    assert.equal(compareForTier(44.99, 'deep'), 90);
    assert.equal(compareForTier(44.99, 'none'), null);
  });

  it('puts compareAtPrice on every variant unless the tier is None', async () => {
    const { buildProductSetInput } = (await import('../server/importv2/shopifyPush.js'))._test;
    const deep = buildProductSetInput(
      { shopifyOptions: [], variantCombinations: [] },
      {},
      { title: 'Coat', description_html: '<p>Wool.</p>', price: '44.99', compare_tier: 'deep' },
      'offer',
      'Color',
      'Size',
      { market: 'US', name: 'Adler House' },
    ).input;
    assert.equal(deep.status, 'DRAFT');
    assert.equal(deep.variants[0].compareAtPrice, '90.00');
    const none = buildProductSetInput(
      { shopifyOptions: [], variantCombinations: [] },
      {},
      { title: 'Coat', description_html: '<p>Wool.</p>', price: '44.99', compare_tier: 'none' },
      'offer',
      'Color',
      'Size',
      { market: 'US', name: 'Adler House' },
    ).input;
    assert.equal(none.variants[0].compareAtPrice, undefined);
  });
});

describe('variant image must be in the gallery', () => {
  it('drops a stale reference and keeps a thumbnail that is still in the gallery', async () => {
    const { parseVariants, buildColourToMediaMap } = (await import('../server/importv2/shopifyPush.js'))._test;
    const stale = {
      shopifyOptions: [{ name: 'Color', values: [{ value: 'Khaki', imageUrl: 'https://old.example/gone.jpg' }] }],
      variantCombinations: [{ optionValues: ['Khaki'], skuId: '1', imageUrl: 'https://old.example/gone.jpg' }],
      image_pipeline: {
        gallery: [{ id: 'live', url: 'https://cbu01.alicdn.com/img/live.jpg', pipeline_url: '/m/pipeline/j/live.jpg' }],
      },
    };
    assert.equal(parseVariants(stale, {}, 'en')[0].imageUrl, '');
    assert.equal(swatchUrlForColour('Khaki', stale, 'j'), null);

    const picked = {
      shopifyOptions: [{ name: 'Color', values: [{ value: 'Khaki', imageUrl: '/m/pipeline/j/live.jpg' }] }],
      variantCombinations: [{ optionValues: ['Khaki'], skuId: '1', imageUrl: '/m/pipeline/j/live.jpg' }],
      image_pipeline: {
        gallery: [{ id: 'live', url: 'https://cbu01.alicdn.com/img/live.jpg', pipeline_url: '/m/pipeline/j/live.jpg', colour: 'Khaki' }],
      },
    };
    assert.equal(parseVariants(picked, {}, 'en')[0].imageUrl, '/m/pipeline/j/live.jpg');
    assert.equal(swatchUrlForColour('Khaki', picked, 'j'), '/m/pipeline/j/live.jpg');
    const linked = buildColourToMediaMap([{ mediaId: 'gid://shopify/MediaImage/9', colour: 'Khaki' }], {});
    assert.equal(linked.khaki, 'gid://shopify/MediaImage/9');
  });
});
