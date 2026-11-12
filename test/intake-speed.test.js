import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { buildIntakePrompt, collapseCopyWhitespace, estimateTokens, generateIntakeCopy, intakeCopyProblems, intakeExamples, listingToCopy } from '../server/copy.js';
import { createStore, openDatabase } from '../server/db.js';
import { prepareListingImages, secondShotPrompt, shotKind, shotPrompts } from '../server/imagePipeline.js';
import { cropFaceOff, downscaleForVision } from '../server/media.js';
import { createModelClient } from '../server/modelClient.js';
import { intakeConcurrency } from '../server/intake/run.js';

test('intake prompt keeps listing rules inside the token budget and sends only the matching examples', () => {
  const women = buildIntakePrompt({
    categoryPath: 'WOMEN>CLOTHING',
    market: 'US',
    language: 'English',
    title: "Women's wool coat",
    price: 48,
    currency: 'CNY',
    brandNames: ['Penelope', 'LAca'],
  });
  const shoes = buildIntakePrompt({ categoryPath: 'WOMEN>SHOES', market: 'US', language: 'English', title: 'boot', price: 40, currency: 'CNY', brandNames: ['A%lise'] });
  const tokens = estimateTokens(`${women.system}\n${women.user}`);
  assert.equal(women.examples.length, 2);
  assert.equal(shoes.examples.length, 2);
  assert.match(women.system, /Blake Holloway/);
  assert.match(women.system, /4 or 5 items/);
  assert.match(women.system, /Title Case/);
  assert.equal(women.system.includes('wool coat'), false);
  assert.ok(tokens >= 800 && tokens <= 1300, `prompt tokens ${tokens}`);
  assert.match(shoes.user, /Élise|A%lise|Trail/);
  assert.equal(shoes.user.includes('Penelope'), false);
  assert.equal(intakeExamples('MEN>CLOTHING').length, 2);
  assert.equal(intakeExamples('MEN>CLOTHING')[0].title, 'Blake Expedition Hooded Parka');
});

test('thin copy fails validation and a complete listing passes', () => {
  const thin = intakeCopyProblems({
    chosen_title: "Warmth Men's PU Leather Jacket with Fur Collar",
    description_html: '<p>A warm jacket. The collar is faux fur.</p>',
    seo_title: "men's pu leather jacket with fur collar",
  }, { brandNames: ['Blake Holloway'] });
  assert.ok(thin.some((problem) => /allowed brand/i.test(problem)));
  assert.ok(thin.some((problem) => /<ul>/i.test(problem)));
  assert.ok(thin.some((problem) => /50-70/i.test(problem)));
  const good = intakeCopyProblems({
    brand_name: 'Blake Holloway',
    perceived_value: 8,
    chosen_title: 'Blake Holloway Expedition Hooded Parka',
    description_html: '<p>A hooded parka that blocks the wind.</p><ul><li>Wool blend shell</li><li>Relaxed fit</li><li>Full zip</li><li>Drawcord hood</li><li>Machine wash cold</li></ul>',
    seo_title: "Men's Wool Hooded Parka, Full Zip Winter Coat, Relaxed Fit",
  });
  assert.deepEqual(good, []);
});

test('intake copy retries once when the first listing is too thin', async () => {
  const original = global.fetch;
  const bodies = [];
  global.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const text = bodies.length === 1
      ? JSON.stringify({ title: 'Warmth Jacket Coat', description: 'A warm coat for cold days.', seo_title: 'wool coat' })
      : JSON.stringify({
        brand_name: 'Penelope Lane',
        perceived_value: 8,
        title: 'Penelope Lane Wool Hooded Coat',
        description: 'A wool hooded coat that blocks the wind and still layers cleanly.',
        bullets: ['Wool blend shell', 'Relaxed fit through the body', 'Full zip with a storm flap', 'Drawcord hood', 'Machine wash cold'],
        seo_title: "Women's Wool Hooded Coat, Full Zip Winter Parka, Relaxed Fit",
        tags: ['wool', 'coat'],
      });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text }] } }],
        usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 160 },
      }),
    };
  };
  try {
    const copy = await generateIntakeCopy({
      candidate: { keyword_title: "Women's wool coat", category_path: 'WOMEN>CLOTHING', category: 'Apparel', cost_cny: 48 },
      brand: { contexts: [{ contextKey: 'women:tops:All:All', brandNames: ['Penelope', 'LAca'] }] },
      store: { market: 'US', language: 'English' },
      gemini: { apiKey: 'test-key' },
      vertex: null,
    });
    assert.equal(bodies.length, 2);
    assert.match(bodies[1].contents[0].parts[0].text, /brand_name|Title must|bullets/);
    assert.equal(copy.chosen_title, 'Penelope Lane Wool Hooded Coat');
    assert.equal(copy.brand_name, 'Penelope Lane');
    assert.equal(copy.perceived_value, 8);
    assert.ok((copy.description_html.match(/<li/g) || []).length >= 4);
    assert.equal(copy.calls.length, 2);
    assert.equal(bodies[0].generationConfig.thinkingConfig.thinkingBudget, 0);
  } finally {
    global.fetch = original;
  }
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

test('both shots are generated once, and a visible face is cropped instead of regenerated', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-two-shots-'));
  const db = openDatabase({ dataDir: dir });
  const photo = await sharp({ create: { width: 400, height: 500, channels: 3, background: { r: 40, g: 50, b: 60 } } }).jpeg().toBuffer();
  const supplier = await sharp({ create: { width: 80, height: 100, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();
  let generated = 0;
  const result = await prepareListingImages({
    db,
    candidate: {
      id: 'c_face',
      store_slug: 'adler-house',
      generate_images: true,
      aspect_ratio: '4:5',
      category_path: 'WOMEN>CLOTHING',
      background_key: 'Cafe',
      supplier_images: ['http://files.test/only.png'],
    },
    store: { slug: 'adler-house', listing_image_cap: 7, generated_image_count: 2, photo_qa: true },
    brandName: 'LAca',
    dataDir: dir,
    kie: {
      async generateImage() {
        generated += 1;
        return { bytes: photo, mime: 'image/jpeg', cost: { credits: 4, usd: 0.02 }, usage: {} };
      },
    },
    client: {
      source: 'test',
      label: 'test',
      visionModel: 'v',
      async classify() { throw new Error('single image should skip vision'); },
      async reviewImage() {
        return {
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
        };
      },
    },
    fetchImpl: async () => ({
      ok: true,
      headers: { get: () => 'image/png' },
      arrayBuffer: async () => supplier.buffer.slice(supplier.byteOffset, supplier.byteOffset + supplier.byteLength),
    }),
  });
  const shots = result.files.filter((file) => file.generated);
  assert.equal(generated, 2);
  assert.equal(result.usage.image_credits, 8);
  assert.equal(shots.length, 2);
  assert.ok(shots.every((file) => file.height < 500));
  assert.ok(shots[0].reasons.some((reason) => /cropped/i.test(reason)));
  db.close();
});

test('vision QA sends a 512px image and a short rubric', async () => {
  const big = await sharp({ create: { width: 1400, height: 1750, channels: 3, background: { r: 12, g: 24, b: 36 } } }).jpeg().toBuffer();
  const cropped = await cropFaceOff(big);
  const croppedMeta = await sharp(cropped).metadata();
  assert.ok(croppedMeta.height < 1750);
  let body;
  const original = global.fetch;
  global.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"colour_preserved":true,"cut_preserved":true,"texture_preserved":true,"extra_limbs":false,"missing_limbs":false,"bad_fingers":false,"face_visible":false,"text":false,"logos":false,"watermarks":false,"product_in_frame":true}' }] } }],
        usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 20 },
      }),
    };
  };
  try {
    const client = createModelClient({ gemini: { apiKey: 'test' }, visionModel: 'gemini-2.5-flash' });
    await client.reviewImage({
      output: { bytes: big, mime: 'image/jpeg' },
      reference: { bytes: big, mime: 'image/jpeg' },
      prompt: 'Frame starts at the lips. '.repeat(40),
    });
  } finally {
    global.fetch = original;
  }
  const text = body.contents[0].parts[0].text;
  assert.ok(text.length < 600);
  assert.equal(text.includes('Frame starts'), false);
  assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, 0);
  for (const part of body.contents[0].parts.slice(1)) {
    const meta = await sharp(Buffer.from(part.inlineData.data, 'base64')).metadata();
    assert.ok(meta.width <= 512 && meta.height <= 512);
  }
});

test('the second shot is a different camera angle for the category', () => {
  const frontBrief = 'Framing: model centered. Frame starts at the lips (eyes and nose never visible) and ends at the hem. Facing the camera directly, front-on. The entire product is visible.';
  const [front, clothing] = shotPrompts(frontBrief, 2, 'WOMEN>CLOTHING');
  assert.match(front, /Full front view/);
  assert.match(clothing, /close-up/i);
  assert.match(clothing, /collar/i);
  assert.match(clothing, /closure/i);
  assert.equal(clothing.includes('Frame starts at the lips'), false);
  assert.notEqual(front, clothing);
  assert.match(shotPrompts(frontBrief, 2, 'WOMEN>SHOES')[1], /Three-quarter angle of the shoe/);
  assert.match(shotPrompts(frontBrief, 2, 'MEN>BOTTOM')[1], /waist down/);
  assert.match(shotPrompts(frontBrief, 2, 'WOMEN>BAGS')[1], /hardware/);
  assert.match(shotPrompts(frontBrief, 2, 'MISC>ALL')[1], /Three-quarter angle/);
  assert.equal(shotKind('MEN>SHOES'), 'shoes');
  assert.match(secondShotPrompt(frontBrief, 'MEN>CLOTHING'), /fabric weave/);
});

test('a newly added shop generates images by default', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-new-shop-'));
  const db = openDatabase({ dataDir: dir });
  const store = createStore(db, { slug: 'adler-nord', name: 'Adler Nord', market: 'US' });
  assert.equal(store.generate_images, true);
  db.close();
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
