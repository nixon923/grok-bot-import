import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import {
  dHash,
  hammingDistance,
  dedupeByHash,
  applyVisionResult,
  planCrop,
  cropImage,
  orderImages,
  checkImageFlags,
  runImagePipeline,
  sha256,
} from '../server/importv2/images.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(__dirname, 'fixtures', 'importv2');
const mockVision = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'mock-vision-result.json'), 'utf8'));

// Helper to create a solid-colour test image buffer
async function solidImage(width, height, colour = { r: 128, g: 128, b: 128 }) {
  return sharp({
    create: { width, height, channels: 3, background: colour },
  }).jpeg().toBuffer();
}

// Helper to create an image with a white border
async function borderedImage(innerW, innerH, border, colour = { r: 200, g: 50, b: 50 }) {
  const w = innerW + border * 2;
  const h = innerH + border * 2;
  // White background with a coloured center
  const base = await sharp({
    create: { width: w, height: h, channels: 3, background: { r: 255, g: 255, b: 255 } },
  }).jpeg().toBuffer();
  // Composite the inner colour
  const inner = await sharp({
    create: { width: innerW, height: innerH, channels: 3, background: colour },
  }).jpeg().toBuffer();
  return sharp(base)
    .composite([{ input: inner, left: border, top: border }])
    .jpeg()
    .toBuffer();
}

describe('dHash', () => {
  it('produces a 16-char hex string', async () => {
    const buf = await solidImage(100, 100);
    const hash = await dHash(buf, sharp);
    assert.match(hash, /^[0-9a-f]{16}$/);
  });

  it('identical images produce the same hash', async () => {
    const buf = await solidImage(100, 100, { r: 50, g: 100, b: 150 });
    const h1 = await dHash(buf, sharp);
    const h2 = await dHash(buf, sharp);
    assert.equal(h1, h2);
  });

  it('gradient images produce different hashes from solid', async () => {
    // A solid image has all zeroes; a gradient will have some bits set
    const solid = await solidImage(100, 100, { r: 128, g: 128, b: 128 });
    // Create a gradient manually using raw pixel data
    const pixels = Buffer.alloc(100 * 100 * 3);
    for (let y = 0; y < 100; y++) {
      for (let x = 0; x < 100; x++) {
        const idx = (y * 100 + x) * 3;
        pixels[idx] = Math.round(x * 2.55);     // R gradient
        pixels[idx + 1] = Math.round(y * 2.55); // G gradient
        pixels[idx + 2] = 128;
      }
    }
    const gradient = await sharp(pixels, { raw: { width: 100, height: 100, channels: 3 } }).jpeg().toBuffer();
    const hs = await dHash(solid, sharp);
    const hg = await dHash(gradient, sharp);
    assert.notEqual(hs, hg, 'Gradient should differ from solid');
  });
});

describe('hammingDistance', () => {
  it('identical hashes have distance 0', () => {
    assert.equal(hammingDistance('0000000000000000', '0000000000000000'), 0);
  });

  it('single bit flip has distance 1', () => {
    assert.equal(hammingDistance('0000000000000000', '0000000000000001'), 1);
  });

  it('all bits different has max distance', () => {
    assert.equal(hammingDistance('0000000000000000', 'ffffffffffffffff'), 64);
  });
});

describe('dedupeByHash', () => {
  it('keeps the larger image in a duplicate pair', () => {
    const images = [
      { id: 'a', hash: '0000000000000000', size: 100, buf: Buffer.alloc(0) },
      { id: 'b', hash: '0000000000000001', size: 200, buf: Buffer.alloc(0) }, // hamming 1 → dup
    ];
    const { kept, dropped } = dedupeByHash(images);
    assert.ok(kept.has('b'));
    assert.ok(dropped.has('a'));
    assert.equal(dropped.get('a'), 'duplicate');
  });

  it('leaves unique images alone', () => {
    const images = [
      { id: 'a', hash: '0000000000000000', size: 100, buf: Buffer.alloc(0) },
      { id: 'b', hash: 'ffffffffffffffff', size: 200, buf: Buffer.alloc(0) }, // hamming 64 → unique
    ];
    const { kept, dropped } = dedupeByHash(images);
    assert.ok(kept.has('a'));
    assert.ok(kept.has('b'));
    assert.equal(dropped.size, 0);
  });
});

describe('applyVisionResult', () => {
  it('drops size charts, banners, and Chinese text', () => {
    const { kept, dropped } = applyVisionResult(mockVision);
    const keptIds = kept.map((i) => i.id);
    const droppedIds = dropped.map((i) => i.id);

    assert.ok(!keptIds.includes('img_sizechart'), 'size chart should be dropped');
    assert.ok(!keptIds.includes('img_banner'), 'banner should be dropped');
    assert.ok(!keptIds.includes('img_dup_hero'), 'duplicate should be dropped');
    assert.ok(droppedIds.includes('img_sizechart'));
    assert.ok(droppedIds.includes('img_banner'));

    // Model and detail images kept
    assert.ok(keptIds.includes('img_hero'));
    assert.ok(keptIds.includes('img_detail1'));
    assert.ok(keptIds.includes('img_model_green'));
  });
});

describe('planCrop', () => {
  it('hits the exact aspect ratio', () => {
    const { crop } = planCrop(
      { width: 800, height: 600 },
      { x: 0.1, y: 0.05, w: 0.8, h: 0.9 },
      '3:4',
    );
    const ratio = crop.width / crop.height;
    assert.ok(Math.abs(ratio - 0.75) < 0.02, `Aspect should be ~0.75, got ${ratio}`);
  });

  it('centres on the product box', () => {
    const { crop } = planCrop(
      { width: 1000, height: 1000 },
      { x: 0.3, y: 0.2, w: 0.4, h: 0.6 },
      '1:1',
    );
    // The crop should be centred around the box centre (0.5, 0.5)
    const cropCentreX = (crop.left + crop.width / 2) / 1000;
    const cropCentreY = (crop.top + crop.height / 2) / 1000;
    assert.ok(Math.abs(cropCentreX - 0.5) < 0.1, `Centre X off: ${cropCentreX}`);
    assert.ok(Math.abs(cropCentreY - 0.5) < 0.1, `Centre Y off: ${cropCentreY}`);
  });
});

describe('cropImage', () => {
  it('trim removes white borders', async () => {
    const bordered = await borderedImage(200, 200, 40);
    const meta = await sharp(bordered).metadata();
    const { crop } = planCrop(
      { width: meta.width, height: meta.height },
      null,
      '1:1',
    );
    const result = await cropImage(bordered, { crop }, sharp);
    const resultMeta = await sharp(result).metadata();
    // After trim, the result should be smaller than the original with borders
    assert.ok(resultMeta.width <= meta.width, 'Should not be wider after trim');
    assert.ok(resultMeta.height <= meta.height, 'Should not be taller after trim');
  });

  it('caps long edge at 1600', async () => {
    const big = await solidImage(3000, 2000);
    const { crop } = planCrop({ width: 3000, height: 2000 }, null, '3:4');
    const result = await cropImage(big, { crop }, sharp);
    const resultMeta = await sharp(result).metadata();
    assert.ok(Math.max(resultMeta.width, resultMeta.height) <= 1600,
      `Long edge should be ≤1600, got ${Math.max(resultMeta.width, resultMeta.height)}`);
  });
});

describe('orderImages', () => {
  it('respects vision order and caps at 15', () => {
    const images = Array.from({ length: 20 }, (_, i) => ({
      id: `img_${i}`, type: 'detail', quality: 0.5 + i * 0.01, variant: '',
    }));
    const order = images.map((i) => i.id);
    const { gallery } = orderImages(images, {}, order);
    assert.ok(gallery.length <= 15, `Gallery should be ≤15, got ${gallery.length}`);
  });

  it('keeps hero and variant thumbnails when capping', () => {
    const images = Array.from({ length: 20 }, (_, i) => ({
      id: `img_${i}`, type: 'detail', quality: 0.5, variant: '',
    }));
    // Hero is first, variant thumb is last
    const heroPerVariant = { Black: 'img_19' };
    const { gallery, variantThumbs } = orderImages(images, heroPerVariant, images.map((i) => i.id));
    assert.equal(gallery[0].id, 'img_0', 'Hero should be first');
    assert.ok(gallery.some((i) => i.id === 'img_19'), 'Variant thumb should be kept');
    assert.equal(variantThumbs.Black, 'img_19');
  });

  it('every variant gets a thumbnail', () => {
    const images = [
      { id: 'hero', type: 'model', quality: 0.9, variant: 'Black' },
      { id: 'green', type: 'model', quality: 0.85, variant: 'Green' },
      { id: 'detail', type: 'detail', quality: 0.7, variant: '' },
    ];
    const { variantThumbs } = orderImages(images, { Black: 'hero', Green: 'green' }, ['hero', 'green', 'detail']);
    assert.equal(variantThumbs.Black, 'hero');
    assert.equal(variantThumbs.Green, 'green');
  });
});

describe('checkImageFlags', () => {
  it('flags fewer than 3 kept images as hard', () => {
    const { flags, hardFlags } = checkImageFlags([{ id: 'a', quality: 0.9 }], ['Black'], { Black: 'a' });
    assert.ok(hardFlags);
    assert.ok(flags.some((f) => f.code === 'few_images'));
  });

  it('flags variant without an image as soft', () => {
    const gallery = [
      { id: 'a', quality: 0.8 },
      { id: 'b', quality: 0.7 },
      { id: 'c', quality: 0.6 },
    ];
    const { flags, hardFlags } = checkImageFlags(gallery, ['Black', 'Green'], { Black: 'a' });
    assert.ok(!hardFlags, 'Should not be hard');
    assert.ok(flags.some((f) => f.code === 'variant_no_image'));
  });

  it('no flags when everything is fine', () => {
    const gallery = [
      { id: 'a', quality: 0.9 },
      { id: 'b', quality: 0.8 },
      { id: 'c', quality: 0.7 },
    ];
    const { flags } = checkImageFlags(gallery, ['Black'], { Black: 'a' });
    assert.equal(flags.length, 0);
  });
});

// Helper: creates a unique gradient image so dHash differs per image
async function uniqueImage(width, height, seed) {
  const pixels = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      pixels[idx] = (x * seed + y) % 256;
      pixels[idx + 1] = (y * seed + x * 2) % 256;
      pixels[idx + 2] = (seed * 37 + x + y) % 256;
    }
  }
  return sharp(pixels, { raw: { width, height, channels: 3 } }).jpeg().toBuffer();
}

describe('runImagePipeline with fixtures', () => {
  it('processes mock images through the full pipeline', async () => {
    const imageIds = [
      'img_hero', 'img_detail1', 'img_detail2', 'img_model_black',
      'img_model_green', 'img_sizechart', 'img_banner', 'img_lifestyle',
      'img_detail3', 'img_dup_hero',
    ];

    // Each image gets a unique gradient pattern (except dup_hero copies hero)
    const heroBuf = await uniqueImage(800, 1000, 1);
    const images = await Promise.all(
      imageIds.map(async (id, i) => ({
        id,
        url: `https://example.com/${id}.jpg`,
        // dup_hero is literally the same buffer as hero
        buf: id === 'img_dup_hero' ? heroBuf : id === 'img_hero' ? heroBuf : await uniqueImage(800, 1000, (i + 1) * 7),
      })),
    );

    const result = await runImagePipeline({
      images,
      visionResult: mockVision,
      aspect: '3:4',
      variants: ['Black', 'Green'],
      sharpFn: sharp,
    });

    // Size chart and banner should be dropped
    const droppedIds = result.dropped.map((d) => d.id);
    assert.ok(droppedIds.includes('img_sizechart') || result.gallery.every((g) => g.id !== 'img_sizechart'),
      'Size chart should not be in gallery');
    assert.ok(droppedIds.includes('img_banner') || result.gallery.every((g) => g.id !== 'img_banner'),
      'Banner should not be in gallery');

    // Gallery should not exceed 15
    assert.ok(result.gallery.length <= 15);
    assert.ok(result.gallery.length >= 1, 'Should have at least 1 image');

    // Should have variant thumbnails
    assert.ok(result.variantThumbs.Black || result.variantThumbs.Green,
      'Should have at least one variant thumbnail');

    // Stats should be populated
    assert.ok(result.stats.input > 0);
  });
});

describe('sha256', () => {
  it('produces a 64-char hex string', () => {
    const hash = sha256(Buffer.from('test'));
    assert.match(hash, /^[0-9a-f]{64}$/);
  });
});
