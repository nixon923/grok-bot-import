import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { buildIntakePrompt, collapseCopyWhitespace, estimateTokens, intakeExamples, listingToCopy } from '../server/copy.js';
import { prepareListingImages } from '../server/imagePipeline.js';
import { downscaleForVision } from '../server/media.js';
import { intakeConcurrency } from '../server/intake/run.js';

test('intake prompt stays under 4k tokens and sends only the matching examples', () => {
  const women = buildIntakePrompt({ categoryPath: 'WOMEN>CLOTHING', market: 'US', language: 'English', title: "Women's wool coat", price: 48, currency: 'CNY' });
  const shoes = buildIntakePrompt({ categoryPath: 'WOMEN>SHOES', market: 'US', language: 'English', title: 'boot', price: 40, currency: 'CNY' });
  assert.equal(women.examples.length, 3);
  assert.equal(shoes.examples.length, 3);
  assert.ok(women.system.startsWith('You write one Shopify listing'));
  assert.equal(women.system.includes('wool coat'), false);
  assert.ok(estimateTokens(`${women.system}\n${women.user}`) < 4000);
  assert.ok(shoes.user.includes('Trailblazer'));
  assert.equal(shoes.user.includes('Léa'), false);
  assert.deepEqual(intakeExamples('MEN>CLOTHING').length, 3);
});

test('stripping a brand token does not leave a double space', () => {
  assert.equal(collapseCopyWhitespace('the [BRAND] hooded parka'), 'the hooded parka');
  assert.equal(collapseCopyWhitespace('the  hooded parka'), 'the hooded parka');
  const copy = listingToCopy({
    title: 'Léa Hooded Parka',
    description: 'Wear the [BRAND] hooded parka in the rain.',
  }, { category: 'Apparel', brandName: '' });
  assert.match(copy.description_html, /the hooded parka/);
  assert.equal(copy.description_html.includes('the  hooded'), false);
});

test('a single supplier image is the reference and is not sent to vision', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-one-image-'));
  const png = await sharp({ create: { width: 80, height: 100, channels: 3, background: { r: 9, g: 9, b: 9 } } }).png().toBuffer();
  let classified = 0;
  const result = await prepareListingImages({
    candidate: {
      id: 'c_one',
      store_slug: 'adler-house',
      generate_images: false,
      aspect_ratio: '4:5',
      supplier_images: ['http://files.test/only.png'],
    },
    store: { slug: 'adler-house', listing_image_cap: 7, generated_image_count: 2 },
    dataDir: dir,
    client: {
      source: 'test',
      label: 'test',
      visionModel: 'v',
      classify() {
        classified += 1;
        throw new Error('vision should be skipped');
      },
    },
    fetchImpl: async () => ({
      ok: true,
      headers: { get: () => 'image/png' },
      arrayBuffer: async () => png.buffer.slice(png.byteOffset, png.byteOffset + png.byteLength),
    }),
  });
  assert.equal(classified, 0);
  assert.equal(result.usage.vision_calls, 0);
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].role, 'front');
});

test('vision bytes are capped at 512px', async () => {
  const big = await sharp({ create: { width: 1200, height: 800, channels: 3, background: { r: 10, g: 20, b: 30 } } }).jpeg().toBuffer();
  const small = await downscaleForVision(big);
  assert.ok(small.width <= 512);
  assert.ok(small.height <= 512);
});

test('intake concurrency defaults to 4', () => {
  const previous = process.env.INTAKE_CONCURRENCY;
  delete process.env.INTAKE_CONCURRENCY;
  assert.equal(intakeConcurrency(), 4);
  process.env.INTAKE_CONCURRENCY = '6';
  assert.equal(intakeConcurrency(), 6);
  if (previous == null) delete process.env.INTAKE_CONCURRENCY;
  else process.env.INTAKE_CONCURRENCY = previous;
});
