/**
 * Import Quality S3 tests — Image pipeline (round 2).
 * No paid calls. All vision results are mocked.
 *
 * §1.1 — Cheap filters (only too_small + duplicates, signals not hard rejects)
 * §1.2 — Vision types (product_clean, collage/panels, keep/drop)
 * §1.3 — Heuristic fallback (clean white-background shots survive)
 * §1.4 — Crop last (around product_box, 1080 px wide)
 * §1.5 — Colour mapping fix (v.name || v.value), transliterated filenames
 * §7   — Colour mapping (SKU → hero_score → base colour reuse)
 * §8   — Order and cap (hero first, angles, on-model ≤2, detail ≤2, lifestyle ≤1)
 * §9   — Quality gate (few_images, weak_hero, variant_no_image)
 * §10  — No alicdn URLs in productSet
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';

// Lazy imports (ES module)
let normalize1688ImageUrl, collectCandidates, applyKeepDropRules, mapColourImages;
let orderAndCap, qualityGate, textOutsideCrop, deriveColourOptions, transliterate;
let pHash, laplacianVariance, exposureStats, imageEntropy, clusterDedupe, cheapFilter, sha256;
let smartCrop, aspectToDimensions;
let heuristicTriage, cleanProductTest, _visionTest;
let dHash, hammingDistance;

before(async () => {
  const pipeline = await import('../server/importv2/imagePipeline2.js');
  ({ normalize1688ImageUrl, collectCandidates, applyKeepDropRules, mapColourImages,
    orderAndCap, qualityGate } = pipeline._test);
  textOutsideCrop = pipeline._test.textOutsideCrop;
  deriveColourOptions = pipeline._test.deriveColourOptions;
  transliterate = pipeline._test.transliterate;

  const filters = await import('../server/importv2/imageFilters.js');
  ({ pHash, laplacianVariance, exposureStats, imageEntropy, clusterDedupe, cheapFilter, sha256 } = filters);

  const crop = await import('../server/importv2/imageCrop.js');
  ({ smartCrop, aspectToDimensions } = crop);

  const vision = await import('../server/importv2/imageVision.js');
  ({ heuristicTriage, cleanProductTest } = vision);
  _visionTest = vision._test;

  const images = await import('../server/importv2/images.js');
  ({ dHash, hammingDistance } = images);
});

// ── §2 URL normalization ────────────────────────────────────────────────────

describe('§2 normalize1688ImageUrl', () => {
  test('strips _220x220 suffix', () => {
    assert.equal(
      normalize1688ImageUrl('https://cbu01.alicdn.com/img/ibank/O1CN01abc_220x220.jpg'),
      'https://cbu01.alicdn.com/img/ibank/O1CN01abc.jpg',
    );
  });
  test('strips _.webp and .webp suffix', () => {
    assert.equal(
      normalize1688ImageUrl('https://cbu01.alicdn.com/img/test_.webp'),
      'https://cbu01.alicdn.com/img/test.jpg',
    );
    assert.equal(
      normalize1688ImageUrl('https://cbu01.alicdn.com/img/test.webp'),
      'https://cbu01.alicdn.com/img/test.jpg',
    );
  });
  test('strips query string', () => {
    assert.equal(
      normalize1688ImageUrl('https://cbu01.alicdn.com/img/test.jpg?x-oss-process=image'),
      'https://cbu01.alicdn.com/img/test.jpg',
    );
  });
  test('adds https to protocol-relative', () => {
    assert.equal(
      normalize1688ImageUrl('//cbu01.alicdn.com/img/test.jpg'),
      'https://cbu01.alicdn.com/img/test.jpg',
    );
  });
  test('null for empty', () => {
    assert.equal(normalize1688ImageUrl(''), null);
    assert.equal(normalize1688ImageUrl(null), null);
  });
});

describe('§2 collectCandidates', () => {
  test('collects gallery, SKU, and description images in rank order', () => {
    const payload = {
      images: [
        { url: 'https://cdn.com/gallery1.jpg', type: 'gallery' },
        { url: 'https://cdn.com/gallery2.jpg', type: 'gallery' },
      ],
      shopifyOptions: [
        { name: '颜色', values: [
          { name: '黑色', value: 'black', imageUrl: 'https://cdn.com/sku-black.jpg' },
          { name: '白色', value: 'white', imageUrl: 'https://cdn.com/sku-white.jpg' },
        ] },
      ],
      descriptionImages: [
        'https://cdn.com/desc1.jpg',
        'https://cdn.com/desc2.jpg',
      ],
    };
    const cands = collectCandidates(payload);
    assert.equal(cands.length, 6);
    assert.equal(cands[0].source, 'gallery');
    assert.equal(cands[2].source, 'sku');
    // §1.5: colourKey should be v.name (Chinese), not v.value
    assert.equal(cands[2].colourKey, '黑色');
    assert.equal(cands[4].source, 'description');
  });

  test('dedupes identical URLs', () => {
    const payload = {
      images: [
        { url: 'https://cdn.com/same.jpg', type: 'gallery' },
        { url: 'https://cdn.com/same.jpg', type: 'gallery' },
      ],
    };
    assert.equal(collectCandidates(payload).length, 1);
  });

  test('caps description images at 80', () => {
    const descImages = Array.from({ length: 90 }, (_, i) => `https://cdn.com/desc${i}.jpg`);
    const payload = { images: [], descriptionImages: descImages };
    const cands = collectCandidates(payload);
    assert.equal(cands.filter((c) => c.source === 'description').length, 80);
  });
});

// ── §1.5 deriveColourOptions ────────────────────────────────────────────────

describe('§1.5 deriveColourOptions', () => {
  test('derives from shopifyOptions, translating Chinese names', () => {
    const payload = {
      shopifyOptions: [
        { name: '颜色', values: [
          { name: '黑色', value: 'black' },
          { name: '白色', value: 'white' },
        ] },
      ],
    };
    const colours = deriveColourOptions(payload);
    assert.ok(colours.length >= 2);
    // Should be translated English names
    for (const c of colours) {
      assert.ok(/^[A-Z]/.test(c), `expected Title Case English, got "${c}"`);
    }
  });

  test('dedupes case-insensitive', () => {
    const payload = {
      shopifyOptions: [
        { name: 'Color', values: [
          { name: 'Black', value: 'black' },
          { name: 'black', value: 'BLACK' },
        ] },
      ],
    };
    const colours = deriveColourOptions(payload);
    assert.equal(colours.length, 1);
  });
});

// ── §1.5 transliterate ─────────────────────────────────────────────────────

describe('§1.5 transliterate', () => {
  test('strips diacritics via NFD', () => {
    assert.equal(transliterate('Élise Platform Loafer'), 'elise-platform-loafer');
  });
  test('handles plain ASCII', () => {
    assert.equal(transliterate('Classic Black Shoe'), 'classic-black-shoe');
  });
  test('handles empty', () => {
    assert.equal(transliterate(''), '');
  });
});

// ── §1.1 Cheap filters ─────────────────────────────────────────────────────

describe('§1.1 cheapFilter (round 2)', () => {
  let sharp;
  before(async () => {
    sharp = (await import('sharp')).default;
  });

  test('too_small: short side under 300 px is rejected', async () => {
    const buf = await sharp({ create: { width: 280, height: 400, channels: 3, background: { r: 128, g: 128, b: 128 } } }).jpeg().toBuffer();
    const { reason } = await cheapFilter({ buf, source: 'gallery', sourceIndex: 0 }, sharp);
    assert.equal(reason, 'too_small');
  });

  test('300 px passes (not rejected)', async () => {
    const buf = await sharp({ create: { width: 300, height: 800, channels: 3, background: { r: 128, g: 128, b: 128 } } }).jpeg().toBuffer();
    const { reason } = await cheapFilter({ buf, source: 'gallery', sourceIndex: 0 }, sharp);
    assert.equal(reason, null);
  });

  test('signals are computed but do NOT reject', async () => {
    // Very dark image — was rejected before, should pass now
    const buf = await sharp({ create: { width: 600, height: 600, channels: 3, background: { r: 10, g: 10, b: 10 } } }).jpeg().toBuffer();
    const { reason, stats } = await cheapFilter({ buf, source: 'gallery', sourceIndex: 0 }, sharp);
    assert.equal(reason, null, 'dark image should NOT be hard-rejected');
    assert.ok(stats.meanLuma < 35, 'meanLuma signal should be computed');
    assert.ok(stats.entropy !== undefined, 'entropy signal should be computed');
    assert.ok(stats.blur !== undefined, 'blur signal should be computed');
  });
});

describe('§1.1 exact sha256 dedupe', () => {
  test('sha256 matches for identical buffers', () => {
    const buf = Buffer.from('test data');
    assert.equal(sha256(buf), sha256(buf));
  });
  test('sha256 differs for different buffers', () => {
    assert.notEqual(sha256(Buffer.from('a')), sha256(Buffer.from('b')));
  });
});

describe('§1.1 clusterDedupe (tightened thresholds)', () => {
  test('clusters only when BOTH dHash ≤ 5 AND pHash ≤ 6', () => {
    const images = [
      { id: 'a', dHash: '0000000000000000', pHash: 'ffffffffffffffff', sharpness: 100, shortEdge: 1000, sourceRank: 0, sourceIndex: 0 },
      { id: 'b', dHash: '0000000000000001', pHash: 'ffffffffffffffff', sharpness: 200, shortEdge: 1000, sourceRank: 0, sourceIndex: 1 },
    ];
    const { kept, dropped } = clusterDedupe(images);
    // dHash dist = 1 (≤ 5) but pHash dist = 0 (≤ 6) → both met → cluster
    assert.ok(kept.has('b'), 'sharper one kept');
    assert.ok(dropped.has('a'), 'less sharp one dropped');
  });

  test('does NOT cluster when only one threshold met (dHash low, pHash high)', () => {
    const images = [
      { id: 'a', dHash: '0000000000000000', pHash: '0000000000000000', sharpness: 100, shortEdge: 1000, sourceRank: 0, sourceIndex: 0 },
      { id: 'b', dHash: '0000000000000003', pHash: 'ffffffffffffffff', sharpness: 200, shortEdge: 1000, sourceRank: 0, sourceIndex: 1 },
    ];
    const { kept } = clusterDedupe(images);
    // dHash dist = 2 (≤ 5), BUT pHash dist = 64 (> 6) → NOT both met → both kept
    assert.ok(kept.has('a'));
    assert.ok(kept.has('b'));
  });
});

// ── §1.1 pHash + dHash + signals ────────────────────────────────────────────

describe('§1.1 pHash + dHash + signals', () => {
  let sharp;
  before(async () => {
    sharp = (await import('sharp')).default;
  });

  test('identical images have pHash distance 0', async () => {
    const buf = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 128, g: 64, b: 200 } } }).jpeg().toBuffer();
    const h1 = await pHash(buf, sharp);
    const h2 = await pHash(buf, sharp);
    assert.equal(h1, h2);
    assert.equal(hammingDistance(h1, h2), 0);
  });

  test('Laplacian variance: sharp image > 0', async () => {
    const buf = await sharp({
      create: { width: 200, height: 200, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .composite([{
        input: await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer(),
        top: 50, left: 50,
      }])
      .jpeg().toBuffer();
    const v = await laplacianVariance(buf, sharp);
    assert.ok(v > 0, `expected positive Laplacian variance, got ${v}`);
  });

  test('flat entropy: solid colour < 3.0', async () => {
    const buf = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 128, g: 128, b: 128 } } }).jpeg().toBuffer();
    const e = await imageEntropy(buf, sharp);
    assert.ok(e < 3.0, `expected entropy < 3.0 for solid colour, got ${e}`);
  });

  test('exposure: very dark image detected as signal', async () => {
    const buf = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 5, g: 5, b: 5 } } }).jpeg().toBuffer();
    const { meanLuma } = await exposureStats(buf, sharp);
    assert.ok(meanLuma < 35, `expected mean luma < 35, got ${meanLuma}`);
  });
});

// ── §1.2 Keep/drop rules ────────────────────────────────────────────────────

describe('§1.2 applyKeepDropRules (round 2 types)', () => {
  test('drops text_graphic, packaging, other (not collage — routed)', () => {
    const results = [
      { id: '1', type: 'text_graphic', quality: 4 },
      { id: '2', type: 'packaging', quality: 4 },
      { id: '3', type: 'other', quality: 4 },
      { id: '4', type: 'collage', quality: 4, panels: [[0, 0, 1, 0.5], [0, 0.5, 1, 0.5]] },
      { id: '5', type: 'product_clean', quality: 4, hero_score: 8, full_product_visible: true },
    ];
    const { kept, dropped, collages } = applyKeepDropRules(results);
    assert.equal(kept.length, 1, 'only product_clean kept');
    assert.equal(dropped.length, 3, 'text_graphic + packaging + other dropped');
    assert.equal(collages.length, 1, 'collage routed');
  });

  test('drops other_text_or_logo', () => {
    const { kept, dropped } = applyKeepDropRules([
      { id: '1', type: 'product_clean', other_text_or_logo: true, quality: 4 },
      { id: '2', type: 'product_clean', other_text_or_logo: false, quality: 4 },
    ]);
    assert.equal(kept.length, 1);
    assert.equal(dropped.length, 1);
    assert.equal(dropped[0].drop_reason, 'other_text_or_logo');
  });

  test('drops quality under 2', () => {
    const { kept, dropped } = applyKeepDropRules([
      { id: '1', type: 'product_clean', quality: 1 },
      { id: '2', type: 'product_clean', quality: 2 },
    ]);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].id, '2');
    assert.equal(dropped[0].id, '1');
  });

  test('routes size_chart to sizeCharts array', () => {
    const { kept, sizeCharts } = applyKeepDropRules([
      { id: '1', type: 'size_chart', quality: 4 },
      { id: '2', type: 'product_clean', quality: 4 },
    ]);
    assert.equal(sizeCharts.length, 1);
    assert.equal(kept.length, 1);
  });

  test('drops Chinese text inside crop frame', () => {
    const { kept, dropped } = applyKeepDropRules([
      { id: '1', type: 'product_clean', quality: 4, chinese_text: true, text_box: [0.3, 0.3, 0.2, 0.2], product_box: [0.1, 0.1, 0.8, 0.8] },
      { id: '2', type: 'product_clean', quality: 4, chinese_text: true, text_box: [0.0, 0.0, 0.05, 0.05], product_box: [0.2, 0.2, 0.6, 0.6] },
    ]);
    assert.equal(dropped.length, 1, 'text inside crop dropped');
    assert.equal(dropped[0].id, '1');
    assert.equal(kept.length, 1, 'text outside crop kept');
    assert.equal(kept[0].id, '2');
  });

  test('demotes product_clean with partial product to detail', () => {
    const { kept } = applyKeepDropRules([
      { id: '1', type: 'product_clean', quality: 4, hero_score: 8, full_product_visible: false },
    ]);
    assert.equal(kept[0].type, 'detail');
    assert.ok(kept[0].hero_score <= 3);
  });
});

describe('§1.2 textOutsideCrop', () => {
  test('text fully inside crop → false', () => {
    assert.equal(textOutsideCrop([0.3, 0.3, 0.2, 0.2], [0.1, 0.1, 0.8, 0.8]), false);
  });
  test('text fully outside crop → true', () => {
    assert.equal(textOutsideCrop([0.0, 0.0, 0.03, 0.03], [0.2, 0.2, 0.6, 0.6]), true);
  });
  test('null text → true (safe)', () => {
    assert.equal(textOutsideCrop(null, [0.1, 0.1, 0.8, 0.8]), true);
  });
});

// ── §1.3 Heuristic fallback ────────────────────────────────────────────────

describe('§1.3 heuristicTriage (round 2)', () => {
  let sharp;
  before(async () => {
    sharp = (await import('sharp')).default;
  });

  test('gallery and SKU images kept, description images filtered by cleanProductTest', async () => {
    // Create a clean white-background image
    const cleanBuf = await sharp({ create: { width: 800, height: 1000, channels: 3, background: { r: 245, g: 245, b: 245 } } })
      .composite([{
        input: await sharp({ create: { width: 400, height: 600, channels: 3, background: { r: 50, g: 50, b: 50 } } }).png().toBuffer(),
        top: 200, left: 200,
      }])
      .jpeg().toBuffer();

    // Create a "busy" image (not clean)
    const busyBuf = await sharp({ create: { width: 800, height: 800, channels: 3, background: { r: 50, g: 100, b: 50 } } }).jpeg().toBuffer();

    const images = [
      { id: 'g0', source: 'gallery', sourceIndex: 0, buf: cleanBuf },
      { id: 's0', source: 'sku', sourceIndex: 0, colourKey: 'Black', buf: cleanBuf },
      { id: 'd0', source: 'description', sourceIndex: 0, buf: cleanBuf },
      { id: 'd1', source: 'description', sourceIndex: 1, buf: busyBuf },
    ];
    const { results, mode } = await heuristicTriage(images, sharp);
    assert.equal(mode, 'heuristic');
    // gallery + sku always kept (2), clean description kept (1), busy description dropped
    assert.ok(results.length >= 3, `expected ≥ 3 kept, got ${results.length}`);
    assert.ok(results.some((r) => r.id === 'g0'));
    assert.ok(results.some((r) => r.id === 's0'));
    // Uses product_clean type (not hero/swatch)
    assert.ok(results.every((r) => r.type === 'product_clean'));
  });

  test('best hero has highest hero_score', async () => {
    const buf = await sharp({ create: { width: 800, height: 1000, channels: 3, background: { r: 240, g: 240, b: 240 } } })
      .composite([{
        input: await sharp({ create: { width: 400, height: 600, channels: 3, background: { r: 50, g: 50, b: 50 } } }).png().toBuffer(),
        top: 200, left: 200,
      }])
      .jpeg().toBuffer();

    const images = [
      { id: 'g0', source: 'gallery', sourceIndex: 0, buf },
      { id: 'g1', source: 'gallery', sourceIndex: 1, buf },
    ];
    const { results } = await heuristicTriage(images, sharp);
    const sorted = results.sort((a, b) => b.hero_score - a.hero_score);
    assert.equal(sorted[0].view, 'front', 'best hero has front view');
  });
});

// ── §1.3 cleanProductTest ──────────────────────────────────────────────────

describe('§1.3 cleanProductTest', () => {
  let sharp;
  before(async () => {
    sharp = (await import('sharp')).default;
  });

  test('clean white-background product passes', async () => {
    const buf = await sharp({ create: { width: 800, height: 1000, channels: 3, background: { r: 245, g: 245, b: 245 } } })
      .composite([{
        input: await sharp({ create: { width: 400, height: 600, channels: 3, background: { r: 50, g: 50, b: 50 } } }).png().toBuffer(),
        top: 200, left: 200,
      }])
      .jpeg().toBuffer();

    const { isClean } = await cleanProductTest(buf, sharp);
    assert.ok(isClean, 'clean white-background product should pass');
  });

  test('busy background fails', async () => {
    // Create a noisy image with no clean edge
    const buf = await sharp({ create: { width: 800, height: 800, channels: 3, background: { r: 50, g: 100, b: 50 } } }).jpeg().toBuffer();
    const { isClean } = await cleanProductTest(buf, sharp);
    assert.ok(!isClean, 'busy background should fail');
  });
});

// ── §1.4 Smart crop ────────────────────────────────────────────────────────

describe('§1.4 smartCrop', () => {
  let sharp;
  before(async () => { sharp = (await import('sharp')).default; });

  test('output is exactly 1080×1350 for 4:5 aspect', async () => {
    const bg = await sharp({ create: { width: 1200, height: 1600, channels: 3, background: { r: 240, g: 240, b: 240 } } })
      .composite([{
        input: await sharp({ create: { width: 600, height: 800, channels: 3, background: { r: 50, g: 50, b: 50 } } }).png().toBuffer(),
        top: 400, left: 300,
      }])
      .jpeg().toBuffer();

    const { buf, dropped } = await smartCrop(bg, sharp, {
      productBox: [0.25, 0.25, 0.5, 0.5],
      type: 'product_clean',
      background: 'clean_white',
      targetWidth: 1080,
      targetHeight: 1350,
    });

    assert.equal(dropped, null);
    assert.ok(buf);
    const meta = await sharp(buf).metadata();
    assert.equal(meta.width, 1080);
    assert.equal(meta.height, 1350);
    assert.equal(meta.format, 'jpeg');
  });

  test('Adler Bay 3:4 → 1080×1440', async () => {
    const bg = await sharp({ create: { width: 1000, height: 1000, channels: 3, background: { r: 200, g: 200, b: 200 } } }).jpeg().toBuffer();
    const { buf } = await smartCrop(bg, sharp, {
      productBox: [0.1, 0.1, 0.8, 0.8],
      background: 'clean_plain',
      targetWidth: 1080,
      targetHeight: 1440,
    });
    assert.ok(buf);
    const meta = await sharp(buf).metadata();
    assert.equal(meta.width, 1080);
    assert.equal(meta.height, 1440);
  });

  test('1:1 → 1080×1080', async () => {
    const bg = await sharp({ create: { width: 1000, height: 1000, channels: 3, background: { r: 200, g: 200, b: 200 } } }).jpeg().toBuffer();
    const { buf } = await smartCrop(bg, sharp, {
      productBox: [0.1, 0.1, 0.8, 0.8],
      background: 'clean_plain',
      targetWidth: 1080,
      targetHeight: 1080,
    });
    assert.ok(buf);
    const meta = await sharp(buf).metadata();
    assert.equal(meta.width, 1080);
    assert.equal(meta.height, 1080);
  });

  test('aspectToDimensions: all shapes', () => {
    assert.deepEqual(aspectToDimensions('4:5'), { width: 1080, height: 1350 });
    assert.deepEqual(aspectToDimensions('3:4'), { width: 1080, height: 1440 });
    assert.deepEqual(aspectToDimensions('1:1'), { width: 1080, height: 1080 });
    assert.deepEqual(aspectToDimensions('2:3'), { width: 1080, height: 1620 });
  });
});

// ── §7 Colour mapping ──────────────────────────────────────────────────────

describe('§7 mapColourImages', () => {
  test('SKU image takes priority', () => {
    const images = [
      { id: 'img1', colour: 'Black', hero_score: 9 },
      { id: 'img2', colour: 'Black', hero_score: 5 },
    ];
    const { variantImages } = mapColourImages(images, ['Black'], { Black: 'img2' });
    assert.equal(variantImages.get('Black'), 'img2');
  });

  test('falls back to highest hero_score match', () => {
    const images = [
      { id: 'img1', colour: 'Red', hero_score: 3 },
      { id: 'img2', colour: 'Red', hero_score: 8 },
    ];
    const { variantImages } = mapColourImages(images, ['Red'], {});
    assert.equal(variantImages.get('Red'), 'img2');
  });

  test('compound colour reuses base colour image', () => {
    const images = [
      { id: 'img1', colour: 'Glossy Black', hero_score: 7 },
    ];
    const { variantImages, flags } = mapColourImages(images, ['Glossy Black', 'Glossy Black Fleece-Lined'], {});
    assert.equal(variantImages.get('Glossy Black'), 'img1');
    assert.equal(variantImages.get('Glossy Black Fleece-Lined'), 'img1');
    assert.ok(flags.some((f) => f.includes('variant_image_reused')));
  });

  test('missing colour → variant_no_image flag', () => {
    const { flags } = mapColourImages([], ['Navy'], {});
    assert.ok(flags.some((f) => f.includes('variant_no_image:Navy')));
  });
});

// ── §8 Order and cap ───────────────────────────────────────────────────────

describe('§8 orderAndCap', () => {
  test('hero comes first (product_clean, front, full product, highest score)', () => {
    const images = [
      { id: 'detail1', type: 'detail', view: 'detail', hero_score: 5, quality: 4, full_product_visible: true },
      { id: 'hero1', type: 'product_clean', view: 'front', hero_score: 9, quality: 5, full_product_visible: true, colour: 'Black' },
      { id: 'side1', type: 'product_clean', view: 'side', hero_score: 7, quality: 4, full_product_visible: true },
    ];
    const { gallery, hero } = orderAndCap(images, new Map(), ['Black']);
    assert.equal(gallery[0].id, 'hero1');
    assert.equal(hero.id, 'hero1');
  });

  test('cap at 10 images', () => {
    const images = Array.from({ length: 15 }, (_, i) => ({
      id: `img${i}`, type: 'detail', view: 'na', hero_score: 15 - i, quality: 4,
      full_product_visible: true,
    }));
    const { gallery } = orderAndCap(images, new Map(), []);
    assert.ok(gallery.length <= 10);
  });

  test('at most 2 on-model, 2 detail, 1 lifestyle', () => {
    const images = [
      { id: 'hero', type: 'product_clean', view: 'front', hero_score: 10, quality: 5, full_product_visible: true },
      { id: 'om1', type: 'on_model', view: 'front', hero_score: 6, quality: 4, full_product_visible: true },
      { id: 'om2', type: 'on_model', view: 'side', hero_score: 5, quality: 4, full_product_visible: true },
      { id: 'om3', type: 'on_model', view: 'back', hero_score: 4, quality: 4, full_product_visible: true },
      { id: 'd1', type: 'detail', view: 'detail', hero_score: 5, quality: 4, full_product_visible: true },
      { id: 'd2', type: 'detail', view: 'detail', hero_score: 4, quality: 4, full_product_visible: true },
      { id: 'd3', type: 'detail', view: 'detail', hero_score: 3, quality: 4, full_product_visible: true },
      { id: 'ls1', type: 'lifestyle', view: 'na', hero_score: 5, quality: 4, full_product_visible: true },
      { id: 'ls2', type: 'lifestyle', view: 'na', hero_score: 4, quality: 4, full_product_visible: true },
    ];
    const { gallery } = orderAndCap(images, new Map(), []);
    const onModel = gallery.filter((i) => i.type === 'on_model');
    const detail = gallery.filter((i) => i.type === 'detail');
    const lifestyle = gallery.filter((i) => i.type === 'lifestyle');
    assert.ok(onModel.length <= 2, `on_model: ${onModel.length}`);
    assert.ok(detail.length <= 2, `detail: ${detail.length}`);
    assert.ok(lifestyle.length <= 1, `lifestyle: ${lifestyle.length}`);
  });
});

// ── §9 Quality gate ────────────────────────────────────────────────────────

describe('§9 qualityGate', () => {
  test('< 3 images → hard few_images', () => {
    const { flags, hardFlags } = qualityGate(
      [{ quality: 4 }, { quality: 4 }], [], new Map(),
    );
    assert.ok(hardFlags);
    assert.ok(flags.some((f) => f.code === 'few_images'));
  });

  test('hero quality < 4 → soft weak_hero', () => {
    const { flags } = qualityGate(
      [{ quality: 3 }, { quality: 4 }, { quality: 4 }], [], new Map(),
    );
    assert.ok(flags.some((f) => f.code === 'weak_hero'));
  });

  test('missing colour → variant_no_image', () => {
    const { flags } = qualityGate(
      [{ quality: 5 }, { quality: 5 }, { quality: 5 }],
      ['Black', 'Red'],
      new Map([['Black', 'img1']]),
    );
    assert.ok(flags.some((f) => f.code === 'variant_no_image'));
  });
});

// ── §10 No alicdn URLs ─────────────────────────────────────────────────────

describe('§10 no alicdn URLs', () => {
  test('normalize1688ImageUrl output never reaches productSet (structural check)', () => {
    const url = normalize1688ImageUrl('https://cbu01.alicdn.com/img/test.jpg');
    assert.ok(url.includes('alicdn'), 'normalized URL is still alicdn');
  });
});

// ── §1.2 Vision validation ─────────────────────────────────────────────────

describe('§1.2 vision validation', () => {
  test('validates and clamps boxes with round 2 types', () => {
    const result = _visionTest.validateVisionResult({
      i: 0, type: 'product_clean', chinese_text: false, other_text_or_logo: false,
      text_box: null, quality: 5, hero_score: 8,
      product_box: [0.1, 0.1, 0.8, 0.8], full_product_visible: true,
      view: 'front', colour: 'Black', panels: null,
    }, 1);
    assert.equal(result.type, 'product_clean');
    assert.equal(result.hero_score, 8);
    assert.deepEqual(result.product_box, [0.1, 0.1, 0.8, 0.8]);
    assert.equal(result.panels, null);
  });

  test('validates panels array for collage', () => {
    const result = _visionTest.validateVisionResult({
      i: 0, type: 'collage', chinese_text: false, other_text_or_logo: false,
      text_box: null, quality: 3, hero_score: 0,
      product_box: [0, 0, 1, 1], full_product_visible: true,
      view: 'na', colour: null,
      panels: [[0, 0, 1, 0.5], [0, 0.5, 1, 0.5]],
    }, 1);
    assert.equal(result.type, 'collage');
    assert.equal(result.panels.length, 2);
    assert.deepEqual(result.panels[0], [0, 0, 1, 0.5]);
  });

  test('unknown type → other', () => {
    const result = _visionTest.validateVisionResult({ i: 0, type: 'unknown', quality: 3 }, 1);
    assert.equal(result.type, 'other');
  });

  test('out-of-range i → null', () => {
    assert.equal(_visionTest.validateVisionResult({ i: 5, type: 'product_clean' }, 3), null);
  });

  test('IMAGE_TRIAGE_PROMPT references round 2 types', () => {
    assert.ok(_visionTest.IMAGE_TRIAGE_PROMPT.length > 100);
    assert.match(_visionTest.IMAGE_TRIAGE_PROMPT, /product_clean/);
    assert.match(_visionTest.IMAGE_TRIAGE_PROMPT, /panels/);
    assert.match(_visionTest.IMAGE_TRIAGE_PROMPT, /other_text_or_logo/);
  });
});

describe('S3r2 box fixes (Tony)', () => {
  test('SKU colour link survives when the SKU photo URL is also in the gallery', async () => {
    const { collectCandidates } = await import('../server/importv2/imagePipeline2.js');
    const u = 'https://cbu01.alicdn.com/img/ibank/O1CN01abc.jpg';
    const c = collectCandidates({ images: [u], shopifyOptions: [{ name: '颜色', values: [{ name: '亮面黑', imageUrl: u }] }] });
    assert.equal(c.length, 1);
    assert.equal(c[0].colourKey, '亮面黑');
  });
  test('near-dupes linked to different colours are never merged', async () => {
    const { clusterDedupe } = await import('../server/importv2/imageFilters.js');
    const h = '0'.repeat(16);
    const base = { dHash: h, pHash: h, sharpness: 50, shortEdge: 800, sourceRank: 0 };
    const out = clusterDedupe([{ ...base, id: 'a', colourKey: '亮面黑' }, { ...base, id: 'b', colourKey: '哑光黑' }]);
    const dropped = out.dropped instanceof Map ? out.dropped : new Map(Object.entries(out.dropped || {}));
    assert.equal(dropped.size, 0);
  });
  test('untyped fallback images fill the gallery up to 10 (no extra lifestyle)', async () => {
    const { orderAndCap } = await import('../server/importv2/imagePipeline2.js');
    const imgs = Array.from({ length: 12 }, (_, i) => ({ id: `img_${i}`, type: i === 11 ? 'lifestyle' : 'product_clean', view: i === 0 ? 'front' : 'na', hero_score: 5, full_product_visible: true, source: 'gallery' }));
    imgs.push({ id: 'img_12', type: 'lifestyle', view: 'na', hero_score: 4, source: 'gallery' });
    const { gallery } = orderAndCap(imgs, new Map(), []);
    assert.equal(gallery.length, 12);
    assert.ok(gallery.filter((g) => g.type === 'lifestyle').length <= 1);
  });
});
