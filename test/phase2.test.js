import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { pickBestCopy } from '../server/copyRank.js';
import { cropRect } from '../server/crop.js';
import { selectListingSet } from '../server/curate.js';
import { openDatabase, getVisionCache, saveVisionCache } from '../server/db.js';
import { prepareListingImages } from '../server/imagePipeline.js';
import { createMockClient } from '../server/modelClient.js';
import { runQaLoop } from '../server/qaLoop.js';

function shot(id, extra) {
  return {
    id,
    sha256: id,
    sharpness: 0.8,
    resolution_ok: true,
    watermark: false,
    text_overlay: false,
    collage: false,
    size_chart: false,
    banner: false,
    presentation: 'on-model',
    background: 'clean',
    angle: 'front',
    variant: 'Black',
    ...extra,
  };
}

test('listing set keeps one variant 360, details, and drops the rest', () => {
  const images = [
    shot('front', { angle: 'front', sharpness: 0.9 }),
    shot('side', { angle: 'side' }),
    shot('back', { angle: 'back' }),
    shot('detail-a', { angle: 'detail', presentation: 'detail', sharpness: 0.7 }),
    shot('detail-b', { angle: 'detail', presentation: 'detail', sharpness: 0.95 }),
    shot('life', { presentation: 'lifestyle', background: 'busy' }),
    shot('dup', { sha256: 'front', angle: 'front' }),
    shot('chart', { size_chart: true }),
    shot('banner', { banner: true, text_overlay: true }),
    shot('sand', { variant: 'Sand', angle: 'front', sharpness: 0.99 }),
    shot('soft', { angle: 'front', sharpness: 0.2 }),
  ];
  const set = selectListingSet(images, { cap: 7 });
  assert.equal(set.primary_variant, 'black');
  assert.deepEqual(set.kept.map((item) => item.role), ['front', 'side', 'back', 'detail', 'detail', 'lifestyle']);
  assert.equal(set.kept.filter((item) => item.role === 'detail').length, 2);
  assert.equal(set.reference_id, 'front');
  assert.ok(set.dropped.some((item) => item.reasons.some((reason) => /duplicate/i.test(reason))));
  assert.ok(set.dropped.some((item) => item.reasons.some((reason) => /size chart/i.test(reason))));
  assert.ok(set.dropped.some((item) => item.reasons.some((reason) => /banner/i.test(reason))));
  assert.ok(set.dropped.some((item) => item.reasons.some((reason) => /other colour/i.test(reason))));
  const capped = selectListingSet(images, { cap: 3 });
  assert.equal(capped.kept.length, 3);
  assert.deepEqual(capped.kept.map((item) => item.role), ['front', 'side', 'back']);
  assert.ok(capped.dropped.some((item) => item.reasons.some((reason) => /cap of 3/i.test(reason))));
});

test('crop rect matches the aspect and stays on the product', () => {
  const wide = cropRect({ width: 2000, height: 1000, aspect: '1:1' });
  assert.equal(wide.width, 1000);
  assert.equal(wide.height, 1000);
  assert.equal(wide.left, 500);
  assert.equal(wide.top, 0);
  assert.equal(wide.width / wide.height, 1);

  const portrait = cropRect({
    width: 1000,
    height: 1000,
    aspect: '4:5',
    focus: { x: 0.7, y: 0.1, w: 0.2, h: 0.8 },
  });
  assert.equal(portrait.height, 1000);
  assert.equal(portrait.width, 800);
  assert.ok(portrait.left > 100);
  assert.equal(portrait.left + portrait.width <= 1000, true);
  assert.equal(portrait.top + portrait.height <= 1000, true);
});

test('QA retries once and then asks for review', async () => {
  let generated = 0;
  const passed = await runQaLoop({
    maxRetries: 2,
    prompt: 'Face half cropped out of frame.',
    generate: async (_prompt, attempt) => {
      generated += 1;
      return { attempt, bytes: Buffer.from('img') };
    },
    review: async (image) => ({
      colour_preserved: true,
      cut_preserved: true,
      texture_preserved: image.attempt === 1,
      extra_limbs: false,
      missing_limbs: false,
      bad_fingers: false,
      face_visible: false,
      text: false,
      logos: false,
      watermarks: false,
      product_in_frame: true,
    }),
  });
  assert.equal(passed.status, 'passed');
  assert.equal(generated, 2);
  assert.match(passed.attempts[1].prompt_used, /Garment texture changed/);

  let attempts = 0;
  const failed = await runQaLoop({
    maxRetries: 2,
    prompt: 'studio',
    generate: async () => {
      attempts += 1;
      return { ok: true, bytes: Buffer.from('img') };
    },
    review: async () => ({
      colour_preserved: false,
      cut_preserved: true,
      texture_preserved: true,
      extra_limbs: false,
      missing_limbs: false,
      bad_fingers: false,
      face_visible: false,
      text: false,
      logos: false,
      watermarks: false,
      product_in_frame: true,
    }),
  });
  assert.equal(failed.status, 'needs_review');
  assert.equal(attempts, 2);
  assert.deepEqual(failed.reasons, ['Garment colour changed.']);
  assert.ok(failed.image);
});

test('a visible face is cropped in post and is not regenerated', async () => {
  let generated = 0;
  const result = await runQaLoop({
    maxRetries: 1,
    prompt: 'Frame starts at the lips (eyes and nose never visible).',
    generate: async () => {
      generated += 1;
      return { bytes: Buffer.from('face') };
    },
    review: async () => ({
      colour_preserved: true,
      cut_preserved: true,
      texture_preserved: true,
      extra_limbs: false,
      missing_limbs: false,
      bad_fingers: false,
      face_visible: true,
      text: false,
      logos: false,
      watermarks: false,
      product_in_frame: true,
    }),
  });
  assert.equal(generated, 1);
  assert.equal(result.status, 'passed');
  assert.equal(result.crop, 'top');
  assert.equal(result.reasons.length, 0);
});

test('best copy prefers market spelling and rejects supplier junk', () => {
  const candidate = { keyword_title: "Women's Wool Blend Crewneck Sweater" };
  const uk = { market: 'UK' };
  const ranked = pickBestCopy([
    {
      chosen_title: 'Wool Blend Crewneck Sweater',
      description_html: '<p>Wholesale factory sweater from 1688. Gray color for fall.</p>',
      seo_title: 'Sweater',
    },
    {
      chosen_title: 'Wool Blend Crewneck Jumper',
      description_html: '<p>A wool blend crewneck jumper with a quiet drape. Cut for cool autumn days and easy layers.</p>',
      seo_title: 'Wool Blend Crewneck Jumper',
    },
  ], { candidate, store: uk });
  assert.match(ranked.chosen.copy.chosen_title, /Jumper/);
  assert.equal(ranked.runners_up.length, 1);
  assert.equal(ranked.chosen.breakdown.spelling, 2);
  assert.equal(ranked.chosen.breakdown.no_junk, 2);
  assert.equal(ranked.runners_up[0].breakdown.no_junk, 0);
});

test('mock pipeline crops a set, caches vision, and puts the generated image first', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-phase2-'));
  const db = openDatabase({ dataDir: dir });
  const names = ['black-front.png', 'black-side.png', 'black-back.png', 'black-detail.png', 'size-chart.png', 'sand-front.png'];
  const files = {};
  for (let index = 0; index < names.length; index += 1) {
    files[`http://files.test/${names[index]}`] = await sharp({
      create: { width: 640, height: 800, channels: 3, background: { r: 20 + index, g: 40, b: 50 } },
    }).png().toBuffer();
  }
  const input = {
    db,
    cache: {
      get: (hash, key) => getVisionCache(db, hash, key),
      set: (hash, key, result) => saveVisionCache(db, hash, key, result),
    },
    candidate: {
      id: 'c_demo',
      store_slug: 'adler-house',
      generate_images: true,
      aspect_ratio: '4:5',
      category_path: 'WOMEN>CLOTHING',
      background_key: 'Cafe',
      supplier_images: Object.keys(files),
    },
    store: { slug: 'adler-house', listing_image_cap: 7, photo_qa: true },
    brandName: 'LAca',
    dataDir: dir,
    client: createMockClient(),
    fetchImpl: async (url) => ({
      ok: true,
      headers: { get: () => 'image/png' },
      arrayBuffer: async () => files[url].buffer.slice(files[url].byteOffset, files[url].byteOffset + files[url].byteLength),
    }),
  };
  const first = await prepareListingImages(input);
  assert.equal(first.image_status, 'generated');
  assert.equal(first.generation.status, 'passed');
  assert.equal(first.files[0].role, 'generated');
  assert.ok(first.curation.dropped.some((item) => item.reasons.some((reason) => /size chart/i.test(reason))));
  assert.ok(first.curation.dropped.some((item) => item.reasons.some((reason) => /other colour/i.test(reason))));
  assert.equal(first.usage.vision_calls, names.length);
  const kept = first.curation.kept[0];
  assert.ok(kept.crop.width > 0 && kept.crop.height > 0);
  assert.ok(Math.abs(kept.crop.width / kept.crop.height - 0.8) < 0.02);
  const second = await prepareListingImages(input);
  assert.ok(second.usage.vision_cache_hits >= names.length);
  assert.equal(second.usage.vision_calls, 0);
  db.close();
});
