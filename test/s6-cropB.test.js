/**
 * FIX_S6 Part B — crop overlay math + panel images (gallery grid UX).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clampCropBox, pixelAspectOfBox } from '../server/importv2/cropMath.js';
import { buildPanelImages, preserveShotIndex } from '../server/importv2/panelImages.js';

describe('clampCropBox', () => {
  it('enforces pixel aspect ratio (1:1) on landscape photo', () => {
    const imgAr = 1.5;
    const box = clampCropBox({ left: 0.1, top: 0.1, width: 0.6, height: 0.4 }, 1, imgAr);
    assert.ok(Math.abs(pixelAspectOfBox(box, imgAr) - 1) < 0.02);
  });

  it('enforces pixel aspect ratio (4:5) on landscape photo', () => {
    const ar = 4 / 5;
    const imgAr = 1.33;
    const box = clampCropBox({ left: 0.1, top: 0.1, width: 0.8, height: 0.5 }, ar, imgAr);
    assert.ok(Math.abs(pixelAspectOfBox(box, imgAr) - ar) < 0.02);
  });

  it('clamps box inside 0-1 bounds', () => {
    const box = clampCropBox({ left: 0.9, top: 0.9, width: 0.5, height: 0.5 }, 1);
    assert.ok(box.left + box.width <= 1.001, `right edge ${box.left + box.width} should be <= 1`);
    assert.ok(box.top + box.height <= 1.001, `bottom edge ${box.top + box.height} should be <= 1`);
    assert.ok(box.left >= 0);
    assert.ok(box.top >= 0);
  });

  it('clamps negative left/top to 0', () => {
    const box = clampCropBox({ left: -0.2, top: -0.1, width: 0.5, height: 0.5 }, 1);
    assert.equal(box.left, 0);
    assert.equal(box.top, 0);
  });

  it('enforces minimum size', () => {
    const box = clampCropBox({ left: 0.5, top: 0.5, width: 0.001, height: 0.001 }, 1);
    assert.ok(box.width >= 0.05);
    assert.ok(box.height >= 0.05);
  });

  it('keeps 4:5 ratio after min-size clamp', () => {
    const ar = 4 / 5;
    const box = clampCropBox({ left: 0.9, top: 0.9, width: 0.9, height: 0.001 }, ar);
    assert.ok(Math.abs(box.width / box.height - ar) < 0.001);
    assert.ok(box.left + box.width <= 1.001);
    assert.ok(box.top + box.height <= 1.001);
  });

  it('no aspect ratio constraint when ar=0', () => {
    const box = clampCropBox({ left: 0.1, top: 0.1, width: 0.6, height: 0.3 }, 0);
    assert.equal(box.width, 0.6);
    assert.equal(box.height, 0.3);
  });
});

describe('preserveShotIndex', () => {
  it('keeps index when URL is still in list', () => {
    const prev = [{ url: 'a' }, { url: 'b' }, { url: 'c' }];
    const next = [{ url: 'a' }, { url: 'c' }, { url: 'b' }];
    // prev[2] = 'c', in next 'c' is at idx 1
    assert.equal(preserveShotIndex(2, prev, next), 1);
  });

  it('returns 0 when previous URL is gone and prevIndex is 0', () => {
    const prev = [{ url: 'a' }, { url: 'b' }];
    const next = [{ url: 'c' }, { url: 'd' }];
    assert.equal(preserveShotIndex(0, prev, next), 0);
  });

  it('clamps to last index when previous URL is gone', () => {
    const prev = [{ url: 'a' }, { url: 'b' }, { url: 'c' }];
    const next = [{ url: 'd' }];
    assert.equal(preserveShotIndex(2, prev, next), 0);
  });
});

describe('buildPanelImages excludes size chart', () => {
  it('filters out size chart URLs', () => {
    const payload = {
      sizeChartImageUrl: 'https://cdn.example.com/size-chart.jpg',
      image_pipeline: {
        gallery: [
          { id: 'g1', url: 'https://cdn.example.com/product1.jpg', type: 'product' },
          { id: 'g2', url: 'https://cdn.example.com/size-chart.jpg', type: 'size_chart' },
        ],
      },
    };
    const imgs = buildPanelImages(payload, 'job1');
    assert.ok(!imgs.some((im) => im.url.includes('size-chart')), 'size chart should be excluded');
    assert.equal(imgs.length, 1);
  });

  it('does not duplicate pipeline crops of supplier originals', () => {
    const payload = {
      image_pipeline: {
        gallery: [
          { id: 'g1', url: 'https://alicdn.com/img1.jpg', pipeline_url: '/m/pipeline/j1/crop1.jpg', type: 'product' },
        ],
      },
    };
    const imgs = buildPanelImages(payload, 'j1');
    assert.equal(imgs.length, 1);
    assert.equal(imgs[0].url, '/m/pipeline/j1/crop1.jpg');
  });
});
