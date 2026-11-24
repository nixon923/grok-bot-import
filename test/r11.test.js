/**
 * Round 11: English display names win over Chinese SKU props, Olive is Green,
 * gendered names follow WOMEN>/MEN>, stock and sales channels, scan stays off.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { englishizeListing } from '../server/importv2/listingText.js';
import { generateBrandName, listingAudience, WOMEN_NAMES, MEN_NAMES } from '../server/importv2/brandName.js';
import { imageScanEnabled, mapColourImages } from '../server/importv2/imagePipeline2.js';
import {
  defaultStockQuantity,
  pickPublicationIds,
  publicationScopeMissing,
} from '../server/importv2/shopifyPush.js';
import { importRouteFromHash } from '../src/importv2/importRoute.js';

describe('displayed English option names', () => {
  it('keeps the English display and does not put the Chinese SKU name back', () => {
    const payload = englishizeListing({
      title: 'Sandals',
      shopifyOptions: [{
        name: '颜色',
        values: [{ value: '黑色', raw: '黑色', display: 'Black' }],
      }],
      variantCombinations: [{ optionValues: ['黑色'], label: '黑色', skuId: '1' }],
    });
    assert.equal(payload.shopifyOptions[0].values[0].value, 'Black');
    assert.equal(payload.variantCombinations[0].optionValues[0], 'Black');
    assert.equal(payload.variantCombinations[0].label, 'Black');
  });
});

describe('gendered brand names', () => {
  it('uses a feminine name for WOMEN>* and a masculine name for MEN>*', () => {
    assert.equal(listingAudience({ tags: ['WOMEN>SHOES'] }), 'women');
    assert.equal(listingAudience({ tags: ['MEN>BAGS'] }), 'men');
    assert.equal(listingAudience({ tags: ['outdoor', 'technical'] }), 'unisex');
    const women = generateBrandName({ tags: ['WOMEN>SHOES'], productType: 'WOMEN>SHOES' });
    const men = generateBrandName({ tags: ['MEN>BAGS'], productType: 'MEN>BAGS' });
    assert.ok(WOMEN_NAMES.includes(women));
    assert.ok(MEN_NAMES.includes(men));
  });
});

describe('scan off, stock, channels, tab', () => {
  it('leaves the image scan off unless the flag is set', () => {
    const previous = process.env.IMAGE_SCAN_ENABLED;
    delete process.env.IMAGE_SCAN_ENABLED;
    assert.equal(imageScanEnabled(), false);
    process.env.IMAGE_SCAN_ENABLED = '1';
    assert.equal(imageScanEnabled(), true);
    if (previous == null) delete process.env.IMAGE_SCAN_ENABLED;
    else process.env.IMAGE_SCAN_ENABLED = previous;
  });

  it('gives a colour the first image when the scan is off', () => {
    const images = [{ id: 'img1', colour: '' }];
    const { variantImages } = mapColourImages(images, ['Black'], {}, { fallbackFirst: true });
    assert.equal(variantImages.get('Black'), 'img1');
  });

  it('stocks 300 and matches the default sales channels', () => {
    assert.equal(defaultStockQuantity(undefined), 300);
    assert.equal(defaultStockQuantity('120'), 120);
    const ids = pickPublicationIds([
      { id: 'gid://shopify/Publication/1', name: 'Online Store' },
      { id: 'gid://shopify/Publication/2', name: 'Point of Sale' },
      { id: 'gid://shopify/Publication/3', name: 'Shop' },
      { id: 'gid://shopify/Publication/4', name: 'Google & YouTube' },
      { id: 'gid://shopify/Publication/5', name: 'Facebook' },
    ]);
    assert.deepEqual(ids, [
      'gid://shopify/Publication/1',
      'gid://shopify/Publication/2',
      'gid://shopify/Publication/3',
      'gid://shopify/Publication/4',
    ]);
    assert.equal(publicationScopeMissing(new Error('access denied for publications')), true);
  });

  it('remembers Review and In Progress in the URL', () => {
    assert.equal(importRouteFromHash('#imports/progress/ij_1').tab, 'progress');
    assert.equal(importRouteFromHash('#imports/progress/ij_1').jobId, 'ij_1');
    assert.equal(importRouteFromHash('#imports/review').tab, 'review');
    assert.equal(importRouteFromHash('#imports').tab, 'review');
  });
});
