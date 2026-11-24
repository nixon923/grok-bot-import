/**
 * Round 8: colour inherits every size with its own SKU, shoe charts follow
 * the shop's size column, and generated /m/ images can be cropped.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import sharp from 'sharp';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { createImportV2Router } from '../server/importv2/routes.js';
import { addOptionValue, removeOptionValue } from '../server/importv2/variantEdit.js';
import { shoeChartForListing, shoeSizeChartHtml } from '../server/importv2/shoeSizeChartHtml.js';
import { _test as pushTest } from '../server/importv2/shopifyPush.js';

const { buildProductSetInput } = pushTest;

function sized() {
  return {
    cost_cny: 40,
    shopifyOptions: [
      { name: 'Color', values: [{ value: 'Black' }] },
      { name: 'Size', values: [{ value: 'S' }, { value: 'M' }, { value: 'L' }] },
    ],
    variantCombinations: ['S', 'M', 'L'].map((size) => ({
      optionValues: ['Black', size],
      label: `Black / ${size}`,
      skuId: `blk-${size.toLowerCase()}`,
      price: 40,
    })),
  };
}

describe('variant inherit sizes and SKUs', () => {
  it('adds a colour for every existing size, each with its own SKU', () => {
    const payload = sized();
    const result = addOptionValue(payload, { option: 'colour', name: 'Olive' });
    assert.equal(result.added, 3);
    assert.deepEqual(result.skuIds, ['olive-s', 'olive-m', 'olive-l']);
    const olive = payload.variantCombinations.filter((c) => c.optionValues[0] === 'Olive');
    assert.deepEqual(olive.map((c) => c.optionValues[1]), ['S', 'M', 'L']);
    assert.ok(olive.every((c) => c.price === 40));
  });

  it('adds one variant when there is no size option', () => {
    const payload = {
      shopifyOptions: [{ name: 'Color', values: [{ value: 'Black' }] }],
      variantCombinations: [{ optionValues: ['Black'], label: 'Black', skuId: 'blk', price: 20 }],
    };
    const result = addOptionValue(payload, { option: 'colour', name: 'Red' });
    assert.equal(result.added, 1);
    assert.equal(result.skuIds.length, 1);
    assert.equal(payload.variantCombinations.filter((c) => c.optionValues[0] === 'Red').length, 1);
  });

  it('removing a size removes it across colours', () => {
    const payload = sized();
    addOptionValue(payload, { option: 'colour', name: 'Olive' });
    const result = removeOptionValue(payload, { option: 'size', value: 'M' });
    assert.equal(result.ok, true);
    assert.ok(payload.variantCombinations.every((c) => c.optionValues[1] !== 'M'));
    assert.equal(payload.variantCombinations.filter((c) => c.optionValues[0] === 'Black').length, 2);
    assert.equal(payload.variantCombinations.filter((c) => c.optionValues[0] === 'Olive').length, 2);
    assert.ok(!payload.shopifyOptions[1].values.some((v) => (v.value || v.name) === 'M'));
  });
});

function headers(html) {
  const head = html.slice(html.indexOf('<thead'), html.indexOf('</thead>'));
  return [...head.matchAll(/<th[^>]*>([^<]+)<\/th>/g)].map((m) => m[1]);
}

function firstRow(html) {
  const body = html.slice(html.indexOf('<tbody>') + 7);
  const row = body.slice(0, body.indexOf('</tr>'));
  return [...row.matchAll(/<td[^>]*>([^<]+)<\/td>/g)].map((m) => m[1]);
}

describe('shoe size chart column order', () => {
  it('puts US first for a US shop and UK first for Adler Bay', () => {
    const us = shoeSizeChartHtml({ gender: 'women', market: 'US' });
    const uk = shoeSizeChartHtml({ gender: 'women', market: 'UK', locale: 'en-GB' });
    assert.deepEqual(headers(us), ['Size (US)', 'EU', 'Size (UK)']);
    assert.deepEqual(headers(uk), ['Size (UK)', 'EU', 'Size (US)']);
    assert.deepEqual(firstRow(us), ['4', '35', '2']);
    assert.deepEqual(firstRow(uk), ['2', '35', '4']);
    assert.ok(us.includes('>4.5<'), 'half sizes are their own rows');
    assert.ok(us.includes("Women's Size Chart"));
  });

  it('uses the men chart for MEN>SHOES and the women chart for WOMEN>SHOES', () => {
    const men = shoeChartForListing({ category: 'MEN>SHOES', market: 'US' });
    const women = shoeChartForListing({ tags: ['WOMEN', 'SHOES'], market: 'UK' });
    assert.ok(men.includes("<h3 style=\"color:#222;margin:8px 0\">Men's Size Chart</h3>"));
    assert.deepEqual(firstRow(men), ['5', '39', '4']);
    assert.ok(women.includes("Women's Size Chart"));
    assert.ok(!women.includes('<details'));
    assert.deepEqual(headers(women), ['Size (UK)', 'EU', 'Size (US)']);
    assert.equal(shoeChartForListing({ tags: ['WOMEN', 'CLOTHING'], market: 'US' }), '');
  });

  it('uploads the ordered chart into the Shopify description', () => {
    const copy = { title: 'Heel', description_html: '<p>Leather heel.</p>' };
    const us = buildProductSetInput(
      { tags: ['WOMEN', 'SHOES'] },
      {},
      copy,
      'off-us',
      'Color',
      'Size',
      { name: 'Adler House', market: 'US' },
    );
    const uk = buildProductSetInput(
      {},
      { category: 'MEN>SHOES' },
      copy,
      'off-uk',
      'Color',
      'Size',
      { name: 'Adler Bay', market: 'UK', locale: 'en-GB' },
    );
    assert.equal(us.input.status, 'DRAFT');
    assert.ok(us.input.descriptionHtml.includes('<p>Leather heel.</p>'));
    assert.deepEqual(headers(us.input.descriptionHtml), ['Size (US)', 'EU', 'Size (UK)']);
    assert.ok(us.input.descriptionHtml.includes("Women's Size Chart"));
    assert.deepEqual(headers(uk.input.descriptionHtml), ['Size (UK)', 'EU', 'Size (US)']);
    assert.ok(uk.input.descriptionHtml.includes("Men's Size Chart"));
    assert.equal(uk.input.vendor, 'Adler Bay');
  });
});

describe('generated image crop', () => {
  let db;
  let dir;
  let server;
  let base;
  let previousData;
  const token = randomBytes(16).toString('hex');

  before(async () => {
    previousData = process.env.DATA_DIR;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r8-'));
    process.env.DATA_DIR = dir;
    const media = path.join(dir, 'media');
    fs.mkdirSync(media, { recursive: true });
    const jpeg = await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 40, g: 80, b: 120 } },
    }).jpeg().toBuffer();
    fs.writeFileSync(path.join(media, `${token}.jpg`), jpeg);
    db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES ('ij_r8', 'https://example.com/p', 'r8', 'adler-house', 'spy', 'processed', 'g', 'ready', ?, datetime('now'), datetime('now'))
    `).run(JSON.stringify({
      generated_images: [{ url: `/m/${token}`, type: 'generated', colour: 'Black' }],
      image_pipeline: { shape: '1:1', gallery: [], dropped: [], supplier_tray: [] },
    }));
    const app = express();
    app.use(express.json());
    app.use('/api', createImportV2Router(db, { dataDir: dir }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (previousData == null) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousData;
    if (server) await new Promise((resolve) => server.close(resolve));
    try { db?.close(); } catch { /* already closed */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ }
  });

  it('crops a /m/ token and replaces the gallery url', async () => {
    const res = await fetch(`${base}/api/v2/jobs/ij_r8/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'crop',
        imageId: token,
        shape: '1:1',
        cropBox: { left: 0, top: 0, width: 1, height: 1 },
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 200, body.error || '');
    assert.equal(body.cropped.length, 1);
    assert.match(body.cropped[0].url, /\/m\/pipeline\/ij_r8\//);
    const saved = JSON.parse(db.prepare(`SELECT payload_json FROM intake_jobs WHERE id='ij_r8'`).get().payload_json);
    const gen = saved.generated_images[0];
    assert.equal(gen.url, body.cropped[0].url);
    assert.equal(gen.source_url, `/m/${token}`);
    const file = path.join(dir, 'pipeline-images', 'ij_r8', path.basename(gen.pipeline_url.split('?')[0]));
    assert.equal(fs.existsSync(file), true);
    const meta = await sharp(file).metadata();
    assert.equal(meta.width, 1080);
    assert.equal(meta.height, 1080);

    const many = await fetch(`${base}/api/v2/jobs/ij_r8/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'crop_many', imageIds: [token], shape: '4:5' }),
    });
    const manyBody = await many.json();
    assert.equal(many.status, 200, manyBody.error || '');
    assert.equal(manyBody.cropped.length, 1);
    const again = JSON.parse(db.prepare(`SELECT payload_json FROM intake_jobs WHERE id='ij_r8'`).get().payload_json);
    assert.match(again.generated_images[0].url, /\/m\/pipeline\/ij_r8\//);
    assert.equal(again.generated_images[0].source_url, `/m/${token}`);
  });
});
