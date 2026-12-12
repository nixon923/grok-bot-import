/**
 * R27 leftovers from R25/R26 Part 2:
 *  - synced crops overwrite the sibling's own pipeline file (preview + push)
 *  - variant thumbs are retargeted to the sibling, so pushing store A doesn't orphan B
 *  - size chart HTML only includes rows for sizes the listing actually sells
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { updateStore } from '../server/db.js';
import { applyGalleryToJob } from '../server/importv2/sharedGallery.js';
import { adoptPipelineFiles } from '../server/importv2/sharedFiles.js';
import { cropImageSrc } from '../server/importv2/imageProxy.js';
import { planVariantMedia } from '../server/importv2/colourMatch.js';
import {
  listingSizeLabels,
  renderSizeChartHtml,
  sizeChartHtmlForListing,
} from '../server/importv2/sizeChart.js';
import { pushV2Job, resetStoreQueues } from '../server/importv2/shopifyPush.js';
import { cleanup, createShopifyMock, freshDb, galleryFile, insertJob } from './helpers/shopifyPushHarness.js';

const COPY = {
  title: 'Dress',
  description_html: '<p>Silk.</p>',
  price: '44.99',
  compare_tier: 'none',
  seo_title: 'Dress SEO',
};

const squash = (html) => String(html).replace(/>\s+</g, '><').trim();

function colourPayload(dir, jobId, files = {}) {
  const red = galleryFile(dir, jobId, 'red.jpg', { crop_box: files.crop_box, crop_rev: files.crop_rev });
  const blue = galleryFile(dir, jobId, 'blue.jpg');
  if (files.redBytes) fs.writeFileSync(red.file, files.redBytes);
  if (files.blueBytes) fs.writeFileSync(blue.file, files.blueBytes);
  return {
    offer_id: 'off27',
    shopifyOptions: [
      { name: 'Color', values: [
        { name: 'Red', value: 'Red', imageUrl: red.pipeline_url },
        { name: 'Blue', value: 'Blue', imageUrl: blue.pipeline_url },
      ] },
      { name: 'Size', values: [{ name: 'S', value: 'S' }, { name: 'M', value: 'M' }] },
    ],
    variantCombinations: [
      { optionValues: ['Red', 'S'], skuId: '1', price: 50 },
      { optionValues: ['Red', 'M'], skuId: '2', price: 50 },
      { optionValues: ['Blue', 'S'], skuId: '3', price: 50 },
      { optionValues: ['Blue', 'M'], skuId: '4', price: 50 },
    ],
    images: [red, blue].map((g) => ({ url: g.url })),
    copy: COPY,
    stage1: {},
    generated_images: [],
    image_pipeline: {
      shape: '4:5',
      gallery: [red, blue],
      image_order: [red.id, blue.id],
      variantImages: { Red: red.pipeline_url, Blue: blue.pipeline_url },
    },
  };
}

describe('adoptPipelineFiles overwrites sibling files after a later crop', () => {
  let db; let dir;
  before(() => ({ db, dir } = freshDb('r27-adopt-')));
  after(() => cleanup(db, dir));

  it('a second adopt replaces the first (uncropped) copy with the cropped bytes', () => {
    const srcDir = path.join(dir, 'pipeline-images', 'job-a');
    fs.mkdirSync(srcDir, { recursive: true });
    const srcFile = path.join(srcDir, 'hero.jpg');
    fs.writeFileSync(srcFile, 'ORIGINAL');
    const pipeline = {
      gallery: [{
        id: 'hero',
        url: 'https://cbu01.alicdn.com/hero.jpg',
        source_url: 'https://cbu01.alicdn.com/hero.jpg',
        file: srcFile,
        filename: 'hero.jpg',
        pipeline_url: '/m/pipeline/job-a/hero.jpg',
      }],
    };
    adoptPipelineFiles({}, JSON.parse(JSON.stringify(pipeline)), 'job-b', dir);
    const dest = path.join(dir, 'pipeline-images', 'job-b', 'hero.jpg');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'ORIGINAL');

    fs.writeFileSync(srcFile, 'CROPPED');
    pipeline.gallery[0].crop_box = { left: 0.1, top: 0.1, width: 0.8, height: 0.8 };
    pipeline.gallery[0].crop_rev = 99;
    pipeline.gallery[0].pipeline_url = '/m/pipeline/job-a/hero.jpg?v=99';
    const own = adoptPipelineFiles({}, pipeline, 'job-b', dir);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'CROPPED');
    assert.equal(own.gallery[0].pipeline_url, '/m/pipeline/job-b/hero.jpg?v=99');
    assert.ok(own.gallery[0].crop_box);
  });
});

describe('applyGalleryToJob materializes the cropped file on the sibling', () => {
  let db; let dir;
  before(() => ({ db, dir } = freshDb('r27-crop-')));
  after(() => cleanup(db, dir));

  it('sibling preview and file use the cropped bytes, even after a first uncropped sync', () => {
    const payloadA = colourPayload(dir, 'job-a', { redBytes: 'RED-ORIGINAL' });
    insertJob(db, { id: 'job-a', storeSlug: 'adler-house', payload: payloadA, groupId: 'ig27' });
    const payloadB = colourPayload(dir, 'job-b', { redBytes: 'RED-PLACEHOLDER' });
    // Point B at its own placeholder file first, then sync from A twice (uncropped, then cropped).
    insertJob(db, { id: 'job-b', storeSlug: 'adler-bay', payload: payloadB, groupId: 'ig27' });

    const r1 = applyGalleryToJob(db, 'job-a', 'job-b', dir);
    assert.equal(r1.ok, true, r1.error);
    const dest = path.join(dir, 'pipeline-images', 'job-b', 'red.jpg');
    assert.equal(fs.readFileSync(dest, 'utf8'), 'RED-ORIGINAL');

    const src = path.join(dir, 'pipeline-images', 'job-a', 'red.jpg');
    fs.writeFileSync(src, 'RED-CROPPED');
    const rowA = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('job-a');
    const pa = JSON.parse(rowA.payload_json);
    pa.image_pipeline.gallery[0].crop_box = { left: 0.1, top: 0.05, width: 0.8, height: 0.9 };
    pa.image_pipeline.gallery[0].crop_rev = 42;
    pa.image_pipeline.gallery[0].pipeline_url = '/m/pipeline/job-a/red.jpg?v=42';
    pa.shopifyOptions[0].values[0].imageUrl = '/m/pipeline/job-a/red.jpg?v=42';
    pa.image_pipeline.variantImages.Red = '/m/pipeline/job-a/red.jpg?v=42';
    db.prepare('UPDATE intake_jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(pa), 'job-a');

    const r2 = applyGalleryToJob(db, 'job-a', 'job-b', dir);
    assert.equal(r2.ok, true, r2.error);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'RED-CROPPED');

    const pb = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('job-b').payload_json);
    const hero = pb.image_pipeline.gallery[0];
    assert.match(hero.pipeline_url, /\/m\/pipeline\/job-b\/red\.jpg/);
    assert.equal(hero.crop_rev, 42);
    assert.ok(hero.crop_box);
    assert.match(cropImageSrc(hero, 'job-b'), /\/m\/pipeline\/job-b\/red\.jpg/);
    assert.match(pb.shopifyOptions[0].values[0].imageUrl, /\/m\/pipeline\/job-b\/red\.jpg/);
    assert.match(pb.image_pipeline.variantImages.Red, /\/m\/pipeline\/job-b\/red\.jpg/);

    // Push of A must not take B's cropped file away.
    fs.rmSync(path.join(dir, 'pipeline-images', 'job-a'), { recursive: true, force: true });
    assert.equal(fs.readFileSync(dest, 'utf8'), 'RED-CROPPED');
    const plans = planVariantMedia(pb, []);
    assert.equal(plans.filter((p) => p.skip).length, 0, JSON.stringify(plans));
  });
});

describe('push store A then store B — B variants still get thumbnails', () => {
  let db; let dir;
  before(() => {
    ({ db, dir } = freshDb('r27-push-'));
    updateStore(db, 'adler-bay', {
      shopify_domain: 'adler-bay.myshopify.com',
      shopify_client_id: 'test_client_id',
      shopify_client_secret: 'test_client_secret',
    });
  });
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it("after pushing A, B's Red and Blue variants all have images", async () => {
    const payloadA = colourPayload(dir, 'job-a');
    insertJob(db, { id: 'job-a', storeSlug: 'adler-house', payload: payloadA, groupId: 'ig27p' });
    const payloadB = colourPayload(dir, 'job-b');
    insertJob(db, { id: 'job-b', storeSlug: 'adler-bay', payload: payloadB, groupId: 'ig27p' });

    const synced = applyGalleryToJob(db, 'job-a', 'job-b', dir);
    assert.equal(synced.ok, true, synced.error);

    const mockA = createShopifyMock();
    const resultA = await pushV2Job(db, 'job-a', { slug: 'adler-house', shopify_domain: 'adler-house.myshopify.com' }, {
      mock: false, fetchImpl: mockA.fetchImpl, dataDir: dir,
    });
    assert.equal(resultA.errors?.length || 0, 0, (resultA.errors || []).join('; '));

    const rowB = db.prepare('SELECT payload_json, shopify_product_id, lane FROM intake_jobs WHERE id = ?').get('job-b');
    assert.ok(rowB, 'sibling job B must still exist after A is pushed');
    const pb = JSON.parse(rowB.payload_json);
    assert.match(pb.shopifyOptions[0].values[0].imageUrl, /\/m\/pipeline\/job-b\//);
    assert.ok(fs.existsSync(path.join(dir, 'pipeline-images', 'job-b', 'red.jpg')));
    assert.ok(fs.existsSync(path.join(dir, 'pipeline-images', 'job-b', 'blue.jpg')));

    const mockB = createShopifyMock();
    const resultB = await pushV2Job(db, 'job-b', { slug: 'adler-bay', shopify_domain: 'adler-bay.myshopify.com' }, {
      mock: false, fetchImpl: mockB.fetchImpl, dataDir: dir,
    });
    assert.equal(resultB.errors?.length || 0, 0, (resultB.errors || []).join('; '));
    const isColourOpt = (o) => /colou?r/i.test(o.name);
    const variantOf = (colour) => mockB.state.variants.find((v) => v.selectedOptions.some((o) => isColourOpt(o) && o.value === colour));
    const linkFor = (variantId) => mockB.state.appended.find((l) => l.variantId === variantId);
    const mediaFor = (name) => mockB.state.mediaBySource.get(name);
    assert.ok(mediaFor('red.jpg'), 'Red thumbnail uploaded for store B');
    assert.ok(mediaFor('blue.jpg'), 'Blue thumbnail uploaded for store B');
    const reds = mockB.state.variants.filter((v) => v.selectedOptions.some((o) => isColourOpt(o) && o.value === 'Red'));
    const blues = mockB.state.variants.filter((v) => v.selectedOptions.some((o) => isColourOpt(o) && o.value === 'Blue'));
    assert.ok(reds.length >= 1 && blues.length >= 1);
    for (const v of [...reds, ...blues]) {
      const link = linkFor(v.id);
      assert.ok(link?.mediaIds?.length, `variant ${v.id} has no thumbnail`);
    }
    assert.deepEqual(linkFor(variantOf('Red').id)?.mediaIds, [mediaFor('red.jpg')]);
    assert.deepEqual(linkFor(variantOf('Blue').id)?.mediaIds, [mediaFor('blue.jpg')]);
  });
});

describe('size chart rows match the listing sizes', () => {
  const chart = {
    headers: ['Size', 'Bust (cm)', 'Length (cm)'],
    rows: [
      ['S', '84', '100'],
      ['M', '88', '102'],
      ['L', '92', '104'],
      ['XL', '96', '106'],
      ['2XL', '100', '108'],
    ],
  };

  it('renderSizeChartHtml without an allow-list still outputs every row (locked format)', () => {
    const html = renderSizeChartHtml(chart);
    assert.ok(html.startsWith('<h3>Size Chart</h3>'));
    assert.ok(html.includes('<table class="size-chart">'));
    assert.ok(html.includes('<th class="header">SIZE</th>'));
    assert.ok(html.includes('<th class="header">BUST<br><span>(in / cm)</span></th>'));
    assert.ok(!/style=/.test(html));
    assert.ok(html.includes('<td class="label">S</td>'));
    assert.ok(html.includes('<td class="label">2XL</td>'));
  });

  it('R77: renderSizeChartHtml keeps ALL rows (never drops)', () => {
    // renderSizeChartHtml no longer accepts an allowedSizes param
    const html = renderSizeChartHtml(chart);
    assert.ok(html.includes('<td class="label">S</td>'));
    assert.ok(html.includes('<td class="label">M</td>'));
    assert.ok(html.includes('<td class="label">L</td>'));
    assert.ok(html.includes('<td class="label">XL</td>'));
    assert.ok(html.includes('<td class="label">2XL</td>'));
    assert.equal(squash(html).startsWith('<h3>Size Chart</h3><table class="size-chart">'), true);
  });

  it('sizeChartHtmlForListing keeps all rows from supplier chart', () => {
    assert.deepEqual(
      listingSizeLabels({ shopifyOptions: [{ name: 'Size', values: [{ name: 'S' }, { value: 'L' }] }] }),
      ['S', 'L'],
    );
    const html = sizeChartHtmlForListing({
      shopifyOptions: [{ name: 'Size', values: [{ name: 'S' }, { name: 'L' }] }],
      stage1: { size_chart: chart },
    }, { size_chart: chart });
    // R77: all rows kept, not filtered to listing sizes
    assert.ok(html.includes('<td class="label">S</td>'));
    assert.ok(html.includes('<td class="label">M</td>'));
    assert.ok(html.includes('<td class="label">L</td>'));
    assert.ok(html.includes('<td class="label">XL</td>'));
    assert.ok(html.includes('<td class="label">2XL</td>'));
    assert.ok(html.startsWith('<h3>Size Chart</h3>'));
    assert.ok(html.includes('<table class="size-chart">'));
    assert.ok(!/style=/.test(html));
  });
});
