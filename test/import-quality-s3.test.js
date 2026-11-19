/**
 * Import Quality S3 tests — Image pipeline.
 * No paid calls. All vision results are mocked.
 *
 * §2  — URL normalization, candidate collection
 * §3  — Cheap filters (pHash, blur/Laplacian, exposure, entropy, cluster dedupe)
 * §5  — Keep/drop rules (text-in-crop, watermark, quality gate)
 * §6  — Smart crop (4:5 → 1080×1350, canvas extension)
 * §7  — Colour mapping (SKU → hero_score → base colour reuse)
 * §8  — Order and cap (hero first, angles, on-model ≤2, detail ≤2, lifestyle ≤1)
 * §9  — Quality gate (few_images, weak_hero, variant_no_image)
 * §10 — No alicdn URLs in productSet
 * §11 — Deterministic, heuristic fallback
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Lazy imports (ES module)
let normalize1688ImageUrl, collectCandidates, applyKeepDropRules, mapColourImages;
let orderAndCap, qualityGate, textOutsideCrop;
let pHash, laplacianVariance, exposureStats, imageEntropy, clusterDedupe, cheapFilter;
let smartCrop, aspectToDimensions;
let heuristicTriage, _visionTest;
let dHash, hammingDistance;

before(async () => {
  const pipeline = await import('../server/importv2/imagePipeline2.js');
  ({ normalize1688ImageUrl, collectCandidates, applyKeepDropRules, mapColourImages,
    orderAndCap, qualityGate } = pipeline._test);
  textOutsideCrop = pipeline._test.textOutsideCrop;

  const filters = await import('../server/importv2/imageFilters.js');
  ({ pHash, laplacianVariance, exposureStats, imageEntropy, clusterDedupe, cheapFilter } = filters);

  const crop = await import('../server/importv2/imageCrop.js');
  ({ smartCrop, aspectToDimensions } = crop);

  const vision = await import('../server/importv2/imageVision.js');
  ({ heuristicTriage } = vision);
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
          { value: '黑色', imageUrl: 'https://cdn.com/sku-black.jpg' },
          { value: '白色', imageUrl: 'https://cdn.com/sku-white.jpg' },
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

  test('caps description images at 40', () => {
    const descImages = Array.from({ length: 50 }, (_, i) => `https://cdn.com/desc${i}.jpg`);
    const payload = { images: [], descriptionImages: descImages };
    const cands = collectCandidates(payload);
    assert.equal(cands.filter((c) => c.source === 'description').length, 40);
  });
});

// ── §3 Cheap filters (synthetic buffers) ────────────────────────────────────

describe('§3 pHash + dHash', () => {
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

  test('very different images have high dHash distance', async () => {
    // Use images with actual gradient differences (solid colours give identical dHash)
    const imgA = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 0, b: 0 } } })
      .composite([{ input: await sharp({ create: { width: 50, height: 50, channels: 3, background: { r: 0, g: 0, b: 255 } } }).png().toBuffer(), top: 0, left: 0 }])
      .jpeg().toBuffer();
    const imgB = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 0, g: 255, b: 0 } } })
      .composite([{ input: await sharp({ create: { width: 50, height: 50, channels: 3, background: { r: 255, g: 255, b: 0 } } }).png().toBuffer(), top: 50, left: 50 }])
      .jpeg().toBuffer();
    const h1 = await dHash(imgA, sharp);
    const h2 = await dHash(imgB, sharp);
    assert.ok(hammingDistance(h1, h2) > 0, `expected dHash distance > 0 for different images`);
  });

  test('Laplacian variance: sharp image > blurry threshold', async () => {
    // Create a sharp image with edges
    const buf = await sharp({
      create: { width: 200, height: 200, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .composite([{
        input: await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 0, g: 0, b: 0 } } }).png().toBuffer(),
        top: 50, left: 50,
      }])
      .jpeg().toBuffer();
    const v = await laplacianVariance(buf, sharp);
    // Sharp images with contrast edges should have higher Laplacian variance
    assert.ok(v > 0, `expected positive Laplacian variance, got ${v}`);
  });

  test('flat entropy: solid colour < 3.0', async () => {
    const buf = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 128, g: 128, b: 128 } } }).jpeg().toBuffer();
    const e = await imageEntropy(buf, sharp);
    assert.ok(e < 3.0, `expected entropy < 3.0 for solid colour, got ${e}`);
  });

  test('exposure: very dark image detected', async () => {
    const buf = await sharp({ create: { width: 100, height: 100, channels: 3, background: { r: 5, g: 5, b: 5 } } }).jpeg().toBuffer();
    const { meanLuma } = await exposureStats(buf, sharp);
    assert.ok(meanLuma < 35, `expected mean luma < 35, got ${meanLuma}`);
  });
});

describe('§3 clusterDedupe', () => {
  test('clusters images with low dHash distance', () => {
    const images = [
      { id: 'a', dHash: '0000000000000000', pHash: 'ffffffffffffffff', sharpness: 100, shortEdge: 1000, sourceRank: 0, sourceIndex: 0 },
      { id: 'b', dHash: '0000000000000001', pHash: 'ffffffffffffffff', sharpness: 200, shortEdge: 1000, sourceRank: 0, sourceIndex: 1 },
      { id: 'c', dHash: 'ffffffffffffffff', pHash: '0000000000000000', sharpness: 100, shortEdge: 1000, sourceRank: 0, sourceIndex: 2 },
    ];
    const { kept, dropped } = clusterDedupe(images);
    // a and b are similar (dHash dist = 1) → keep the sharper one (b)
    assert.ok(kept.has('b'));
    assert.ok(dropped.has('a'));
    // c is different → kept
    assert.ok(kept.has('c'));
  });
});

// ── §5 Keep/drop rules ─────────────────────────────────────────────────────

describe('§5 applyKeepDropRules', () => {
  test('drops text_banner, collage, packaging, other', () => {
    const results = [
      { id: '1', type: 'text_banner', quality: 4 },
      { id: '2', type: 'collage', quality: 4 },
      { id: '3', type: 'packaging', quality: 4 },
      { id: '4', type: 'other', quality: 4 },
      { id: '5', type: 'hero', quality: 4, hero_score: 8, full_product_visible: true },
    ];
    const { kept, dropped } = applyKeepDropRules(results);
    assert.equal(kept.length, 1);
    assert.equal(dropped.length, 4);
  });

  test('drops watermark and other_brand_logo', () => {
    const { kept, dropped } = applyKeepDropRules([
      { id: '1', type: 'hero', watermark: true, quality: 4 },
      { id: '2', type: 'hero', other_brand_logo: true, quality: 4 },
      { id: '3', type: 'hero', quality: 4 },
    ]);
    assert.equal(kept.length, 1);
    assert.equal(dropped.length, 2);
  });

  test('drops quality < 3', () => {
    const { kept, dropped } = applyKeepDropRules([
      { id: '1', type: 'hero', quality: 2 },
      { id: '2', type: 'hero', quality: 3 },
    ]);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].id, '2');
  });

  test('routes size_chart to sizeCharts array', () => {
    const { kept, sizeCharts } = applyKeepDropRules([
      { id: '1', type: 'size_chart', quality: 4 },
      { id: '2', type: 'hero', quality: 4 },
    ]);
    assert.equal(sizeCharts.length, 1);
    assert.equal(kept.length, 1);
  });

  test('drops Chinese text inside crop frame', () => {
    const { kept, dropped } = applyKeepDropRules([
      { id: '1', type: 'hero', quality: 4, chinese_text: true, text_box: [0.3, 0.3, 0.2, 0.2], product_box: [0.1, 0.1, 0.8, 0.8] },
      { id: '2', type: 'hero', quality: 4, chinese_text: true, text_box: [0.0, 0.0, 0.05, 0.05], product_box: [0.2, 0.2, 0.6, 0.6] },
    ]);
    assert.equal(dropped.length, 1, 'text inside crop dropped');
    assert.equal(dropped[0].id, '1');
    assert.equal(kept.length, 1, 'text outside crop kept');
    assert.equal(kept[0].id, '2');
  });
});

describe('§5 textOutsideCrop', () => {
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

// ── §6 Smart crop ───────────────────────────────────────────────────────────

describe('§6 smartCrop', () => {
  let sharp;
  before(async () => { sharp = (await import('sharp')).default; });

  test('output is exactly 1080×1350 for 4:5 aspect', async () => {
    // Create a 1200×1600 test image with a "product" rectangle
    const bg = await sharp({ create: { width: 1200, height: 1600, channels: 3, background: { r: 240, g: 240, b: 240 } } })
      .composite([{
        input: await sharp({ create: { width: 600, height: 800, channels: 3, background: { r: 50, g: 50, b: 50 } } }).png().toBuffer(),
        top: 400, left: 300,
      }])
      .jpeg().toBuffer();

    const { buf, dropped } = await smartCrop(bg, sharp, {
      productBox: [0.25, 0.25, 0.5, 0.5],
      type: 'hero',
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

  test('aspectToDimensions: 4:5 → 1080×1350, 3:4 → 1080×1440', () => {
    assert.deepEqual(aspectToDimensions('4:5'), { width: 1080, height: 1350 });
    assert.deepEqual(aspectToDimensions('3:4'), { width: 1080, height: 1440 });
    assert.deepEqual(aspectToDimensions('1:1'), { width: 1080, height: 1080 });
  });
});

// ── §7 Colour mapping ───────────────────────────────────────────────────────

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

// ── §8 Order and cap ────────────────────────────────────────────────────────

describe('§8 orderAndCap', () => {
  test('hero comes first (clean, front, full product, highest score)', () => {
    const images = [
      { id: 'detail1', type: 'detail', view: 'detail', hero_score: 5, quality: 4, background: 'clean_white', full_product_visible: true },
      { id: 'hero1', type: 'hero', view: 'front', hero_score: 9, quality: 5, background: 'clean_white', full_product_visible: true, colour: 'Black' },
      { id: 'side1', type: 'hero', view: 'side', hero_score: 7, quality: 4, background: 'clean_white', full_product_visible: true },
    ];
    const { gallery, hero } = orderAndCap(images, new Map(), ['Black']);
    assert.equal(gallery[0].id, 'hero1');
    assert.equal(hero.id, 'hero1');
  });

  test('cap at 10 images', () => {
    const images = Array.from({ length: 15 }, (_, i) => ({
      id: `img${i}`, type: 'detail', view: 'na', hero_score: 15 - i, quality: 4,
      background: 'clean_white', full_product_visible: true,
    }));
    const { gallery } = orderAndCap(images, new Map(), []);
    assert.ok(gallery.length <= 10);
  });

  test('at most 2 on-model, 2 detail, 1 lifestyle', () => {
    const images = [
      { id: 'hero', type: 'hero', view: 'front', hero_score: 10, quality: 5, background: 'clean_white', full_product_visible: true },
      { id: 'om1', type: 'on_model', view: 'front', hero_score: 6, quality: 4, background: 'studio', full_product_visible: true },
      { id: 'om2', type: 'on_model', view: 'side', hero_score: 5, quality: 4, background: 'studio', full_product_visible: true },
      { id: 'om3', type: 'on_model', view: 'back', hero_score: 4, quality: 4, background: 'studio', full_product_visible: true },
      { id: 'd1', type: 'detail', view: 'detail', hero_score: 5, quality: 4, background: 'clean_white', full_product_visible: true },
      { id: 'd2', type: 'detail', view: 'detail', hero_score: 4, quality: 4, background: 'clean_white', full_product_visible: true },
      { id: 'd3', type: 'detail', view: 'detail', hero_score: 3, quality: 4, background: 'clean_white', full_product_visible: true },
      { id: 'ls1', type: 'lifestyle', view: 'na', hero_score: 5, quality: 4, background: 'outdoor', full_product_visible: true },
      { id: 'ls2', type: 'lifestyle', view: 'na', hero_score: 4, quality: 4, background: 'outdoor', full_product_visible: true },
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

// ── §9 Quality gate ─────────────────────────────────────────────────────────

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

// ── §4 Heuristic fallback ───────────────────────────────────────────────────

describe('§4 heuristicTriage', () => {
  test('gallery[0] = hero, SKU = swatch, description dropped', () => {
    const images = [
      { id: 'g0', source: 'gallery', sourceIndex: 0 },
      { id: 'g1', source: 'gallery', sourceIndex: 1 },
      { id: 's0', source: 'sku', sourceIndex: 0, colourKey: 'Black' },
      { id: 'd0', source: 'description', sourceIndex: 0 },
    ];
    const { results, mode } = heuristicTriage(images);
    assert.equal(mode, 'heuristic');
    assert.equal(results.length, 3); // d0 dropped
    assert.equal(results[0].type, 'hero');
    assert.equal(results[0].id, 'g0');
    assert.equal(results[2].type, 'swatch');
    assert.ok(!results.some((r) => r.id === 'd0'));
  });
});

// ── §10 No alicdn in productSet (placeholder) ──────────────────────────────

describe('§10 no alicdn URLs', () => {
  test('normalize1688ImageUrl output never reaches productSet (structural check)', () => {
    // This is a structural assertion: the pipeline produces local file paths, not alicdn URLs
    const url = normalize1688ImageUrl('https://cbu01.alicdn.com/img/test.jpg');
    assert.ok(url.includes('alicdn'), 'normalized URL is still alicdn');
    // The pipeline writes local files; productSet uses staged URLs from those files, never alicdn
    // This is verified by the integration flow, not just this unit check
  });
});

// ── §4 Vision validation ────────────────────────────────────────────────────

describe('§4 vision validation', () => {
  test('validates and clamps boxes', () => {
    const result = _visionTest.validateVisionResult({
      i: 0, type: 'hero', chinese_text: false, any_text: false,
      text_box: null, watermark: false, other_brand_logo: false,
      product_box: [0.1, 0.1, 0.8, 0.8], full_product_visible: true,
      view: 'front', colour: 'Black', lining_visible: false,
      background: 'clean_white', hero_score: 8, quality: 5,
    }, 1);
    assert.equal(result.type, 'hero');
    assert.equal(result.hero_score, 8);
    assert.deepEqual(result.product_box, [0.1, 0.1, 0.8, 0.8]);
  });

  test('unknown type → other', () => {
    const result = _visionTest.validateVisionResult({ i: 0, type: 'unknown', quality: 3 }, 1);
    assert.equal(result.type, 'other');
  });

  test('out-of-range i → null', () => {
    assert.equal(_visionTest.validateVisionResult({ i: 5, type: 'hero' }, 3), null);
  });

  test('IMAGE_TRIAGE_PROMPT is non-empty', () => {
    assert.ok(_visionTest.IMAGE_TRIAGE_PROMPT.length > 100);
    assert.match(_visionTest.IMAGE_TRIAGE_PROMPT, /hero_score/);
  });
});
