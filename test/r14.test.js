/**
 * Round 14: Review swatches use a servable gallery URL, imports stay uncropped
 * uncropped, and push does not track inventory.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { variantSwatches, isServableImageUrl } from '../server/importv2/colourMatch.js';
import { importCropAspect } from '../server/importv2/pipeline.js';
import { shoeSizeChartHtml } from '../server/importv2/shoeSizeChartHtml.js';

describe('review swatch urls', () => {
  it('turns a pipeline image id into the same /m/ gallery URL the push uploads', () => {
    const payload = {
      shopifyOptions: [{ name: 'Color', values: [{ value: 'Khaki' }, { value: 'Black' }] }],
      image_pipeline: {
        variantImages: { Khaki: 'img_khaki', Black: 'img_black' },
        gallery: [
          { id: 'img_khaki', filename: 'khaki.jpg', pipeline_url: '/m/pipeline/ij_1/khaki.jpg', url: 'img_khaki' },
          { id: 'img_black', filename: 'black.jpg', url: 'https://cbu01.alicdn.com/img/black.jpg' },
        ],
      },
    };
    const swatches = variantSwatches(payload, 'ij_1');
    assert.equal(swatches.Khaki, '/m/pipeline/ij_1/khaki.jpg');
    assert.equal(swatches.Black, 'https://cbu01.alicdn.com/img/black.jpg');
    for (const url of Object.values(swatches)) {
      assert.equal(isServableImageUrl(url), true, url);
      assert.doesNotMatch(url, /^img_/);
    }
  });
});

describe('uncropped import and untracked stock', () => {
  it('never pre-crops, even if a ratio is locked', () => {
    assert.equal(importCropAspect({}), 'none');
    assert.equal(importCropAspect({ aspect: '4:5' }), 'none');
    assert.equal(importCropAspect({ shape_locked: true, shape: '4:5' }), 'none');
    assert.equal(importCropAspect({ shape_locked: true }), 'none');
    const page = fs.readFileSync(new URL('../src/importv2/ImportsPage.jsx', import.meta.url), 'utf8');
    assert.match(page, /setBulkShape\('1:1'\)/);
    assert.doesNotMatch(page, /setBulkShape\('4:5'\)/);
  });

  it('pushes variants with tracking off and no stock quantity', async () => {
    const { buildProductSetInput } = (await import('../server/importv2/shopifyPush.js'))._test;
    const { input } = buildProductSetInput(
      { tags: ['WOMEN', 'SHOES'], shopifyOptions: [], variantCombinations: [] },
      {},
      { title: 'Heel', description_html: '<p>Leather heel.</p>' },
      'offer1',
      'Color',
      'Size',
      { market: 'US', name: 'Adler House' },
    );
    assert.equal(input.status, 'DRAFT');
    assert.equal(input.variants[0].inventoryItem.tracked, false);
    assert.equal(input.variants[0].inventoryQuantities, undefined);
    assert.match(input.descriptionHtml, /class="shoes-size-chart"/);
    const chart = shoeSizeChartHtml({ gender: 'women', market: 'US' });
    assert.match(chart, /<h3>Women's Size Chart<\/h3>/);
    assert.doesNotMatch(chart, /style="/);
  });
});
