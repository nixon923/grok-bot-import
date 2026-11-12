import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { BACKGROUNDS, kieWithBackground, withBackground } from '../server/backgrounds.js';
import { scrapedFromShopifyProduct, variantMapFromScraped } from '../server/intake/normalize.js';
import { enqueueIntake, generateVariantImages, getIntakeJob, jobBackground, setJobBackground } from '../server/intake/run.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

const productJs = {
  title: 'Quarter zip',
  product_type: 'Sweater',
  options: [{ name: 'Size', values: ['S', 'M'] }, { name: 'Color', values: ['Black', 'Cream'] }],
  images: ['//cdn.shopify.com/a.jpg', '//cdn.shopify.com/b.jpg', '//cdn.shopify.com/c.jpg'],
  media: [{ media_type: 'image', src: '//cdn.shopify.com/d.jpg', alt: 'Cream back' }, { media_type: 'video', src: '//x/v.mp4' }],
  variants: [
    { title: 'S / Black', option1: 'S', option2: 'Black', price: 6495, available: true, featured_image: { src: '//cdn.shopify.com/b.jpg' } },
    { title: 'M / Black', option1: 'M', option2: 'Black', price: 6495, available: false, featured_image: { src: '//cdn.shopify.com/b.jpg' } },
    { title: 'S / Cream', option1: 'S', option2: 'Cream', price: 6495, available: true, featured_image: null },
  ],
};

test('Shopify competitor read keeps the entire gallery and maps colours to photos', () => {
  const scraped = scrapedFromShopifyProduct(productJs, (v) => v / 100);
  assert.deepEqual(scraped.images, ['https://cdn.shopify.com/a.jpg', 'https://cdn.shopify.com/b.jpg', 'https://cdn.shopify.com/c.jpg', 'https://cdn.shopify.com/d.jpg']);
  assert.equal(scraped.variant_images.Black, 'https://cdn.shopify.com/b.jpg');
  assert.equal(scraped.variant_images.Cream, 'https://cdn.shopify.com/d.jpg', 'falls back to media alt text');
  assert.equal(scraped.variants[0].name, 'Black / S', 'colour first even when Size is option1');
  assert.deepEqual(scraped.variants[0].options, { Color: 'Black', Size: 'S' });
  assert.equal(scraped.variants[1].stock, 0);
  assert.equal(scraped.price, 64.95);
  assert.deepEqual(variantMapFromScraped(scraped), { Color: ['Black', 'Cream'], Size: ['S', 'M'] });
});

test('background presets wrap the Kie prompt; unknown keys pass through', async () => {
  assert.equal(BACKGROUNDS.length, 5);
  assert.match(withBackground('Photo', 'street'), /Background: Outdoor city street/);
  assert.equal(withBackground('Photo', 'Studio'), 'Photo');
  const seen = [];
  const kie = kieWithBackground({ generateImage: async (args) => { seen.push(args.prompt); return {}; } }, 'studio-grey');
  await kie.generateImage({ prompt: 'Front' });
  assert.match(seen[0], /light grey studio/);
});

test('per-variant generation uses that colour photo and the chosen background', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-var-'));
  const previous = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  const db = openDatabase({ dataDir: dir });
  db.prepare('UPDATE stores SET background_key = ? WHERE slug = ?').run('studio-white', 'adler-house');
  const scraped = scrapedFromShopifyProduct(productJs, (v) => v / 100);
  const { jobs } = enqueueIntake(db, { url: 'https://comp.test/products/qz', store_slug: 'adler-house', source: 'spy', scraped }, { kind: 'user', id: 'ui' }, { process: false });
  const id = jobs[0].id;
  assert.equal(jobs[0].source, 'spy');
  assert.equal(getIntakeJob(db, id).gallery.length, 4);
  const withCopy = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(id);
  const body = JSON.parse(withCopy.payload_json);
  body.copy = { variants: [{ color: 'Navy', size: 'S' }] };
  db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(body), id);
  assert.deepEqual(getIntakeJob(db, id).colors, ['Black', 'Cream'], 'model-cleaned names never drop real colours');
  assert.deepEqual(getIntakeJob(db, id).variant_colors, ['Black', 'Cream']);
  const calls = [];
  const kie = { model: 'mock', async generateImage(args) { calls.push(args); return { bytes: PNG, mime: 'image/png', cost: { credits: 4 } }; } };
  try {
    const row = db.prepare('SELECT * FROM intake_jobs WHERE id = ?').get(id);
    assert.equal(jobBackground(row, { background_key: 'studio-white' }), 'studio-white');
    const job = await generateVariantImages(db, id, { colors: ['Cream'], background: 'street' }, { kie });
    assert.equal(calls.length, 1, 'one variant, one image');
    assert.equal(calls[0].reference.url, 'https://cdn.shopify.com/d.jpg');
    assert.match(calls[0].prompt, /in Cream/);
    assert.match(calls[0].prompt, /city street/);
    assert.equal(job.background, 'street');
    assert.equal(job.variant_generated.Cream.length, 1);
    assert.ok(job.generated_images.includes(job.variant_generated.Cream[0]));
    assert.deepEqual(job.variant_busy, []);
    assert.equal(job.credits, 4);
    const [bulk] = setJobBackground(db, [id], 'indoor');
    assert.equal(bulk.background, 'indoor');
  } finally {
    db.close();
    if (previous === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previous;
  }
});
