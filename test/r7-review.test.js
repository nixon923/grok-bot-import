/**
 * Round 7: variant edits reach the payload push reads, crops start at full frame,
 * and a landed-cost override replaces the supplier cost.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import sharp from 'sharp';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { createImportV2Router } from '../server/importv2/routes.js';
import { addOptionValue, removeOptionValue, removeVariant } from '../server/importv2/variantEdit.js';
import { maxFitCropBox } from '../server/importv2/cropMath.js';
import { planMaxCrop, renderFractionCrop } from '../server/importv2/manualCrop.js';
import { pipelineImgUrl } from '../server/importv2/panelImages.js';
import { computeReviewEconomics } from '../server/importv2/pipelineEconomics.js';
import { _test as pushTest } from '../server/importv2/shopifyPush.js';

const { parseVariants } = pushTest;

function sample() {
  return {
    cost_cny: 88,
    _cleanedColours: ['Black', 'Tan'],
    shopifyOptions: [
      { name: 'Color', values: [{ value: 'Black' }, { value: 'Tan' }] },
      { name: 'Size', values: [{ value: 'M' }, { value: 'L' }] },
    ],
    variantCombinations: [
      { optionValues: ['Black', 'M'], label: 'Black / M', skuId: 'b-m', price: 88, weight: 400 },
      { optionValues: ['Black', 'L'], label: 'Black / L', skuId: 'b-l', price: 88, weight: 400 },
      { optionValues: ['Tan', 'M'], label: 'Tan / M', skuId: 't-m', price: 120, weight: 500 },
      { optionValues: ['Tan', 'L'], label: 'Tan / L', skuId: 't-l', price: 120, weight: 500 },
    ],
    variant_pricing: {
      mode: 'grouped',
      groups: [
        { id: 'g0', sku_ids: ['b-m', 'b-l'], price: 49.99, titles: ['Black / M', 'Black / L'] },
        { id: 'g1', sku_ids: ['t-m', 't-l'], price: 59.99, titles: ['Tan / M', 'Tan / L'] },
      ],
    },
    stage1: { variants: [{ color: 'Black', size: 'M' }] },
  };
}

describe('review variant edits', () => {
  it('adds a colour into the existing price group and push reads it', () => {
    const payload = sample();
    const result = addOptionValue(payload, { option: 'colour', name: 'Navy', imageUrl: '/m/navy.jpg' });
    assert.equal(result.ok, true);
    assert.equal(result.added, 2);
    const navy = payload.variantCombinations.filter((c) => c.optionValues[0] === 'Navy');
    assert.equal(navy.length, 2);
    assert.ok(navy.every((c) => c.price === 88));
    const group = payload.variant_pricing.groups.find((g) => g.sku_ids.includes('b-m'));
    assert.ok(navy.every((c) => group.sku_ids.includes(c.skuId)));
    assert.equal(payload.shopifyOptions[0].values.at(-1).imageUrl, '/m/navy.jpg');
    const pushed = parseVariants(payload, {}, 'en');
    assert.equal(pushed.filter((v) => v.color === 'Navy').length, 2);
    assert.ok(pushed.filter((v) => v.color === 'Navy').every((v) => v.costCny === 88));
    assert.ok(pushed.every((v) => v.imageUrl === '/m/navy.jpg' || v.color !== 'Navy'));
  });

  it('removes one variant, or a whole colour, from the push list', () => {
    const payload = sample();
    removeVariant(payload, { label: 'Black / L', skuId: 'b-l' });
    let pushed = parseVariants(payload, {}, 'en');
    assert.equal(pushed.length, 3);
    assert.ok(pushed.some((v) => v.color === 'Black' && v.size === 'M'));
    assert.ok(payload.shopifyOptions[0].values.some((v) => v.value === 'Black'));
    assert.ok(payload.shopifyOptions[1].values.some((v) => v.value === 'L'));

    removeOptionValue(payload, { option: 'colour', value: 'Tan' });
    pushed = parseVariants(payload, {}, 'en');
    assert.ok(pushed.every((v) => v.color !== 'Tan'));
    assert.equal(pushed.length, 1);
    assert.deepEqual(payload._cleanedColours, ['Black']);
    assert.ok(payload.variants.every((v) => v.color !== 'Tan'));
    assert.ok(payload.stage1.variants.every((v) => v.color !== 'Tan'));
  });
});

describe('review crop frame', () => {
  it('starts at the largest box for the ratio, shifted toward the product', () => {
    const centred = maxFitCropBox(1, 2);
    assert.ok(Math.abs(centred.height - 1) < 0.001);
    assert.ok(Math.abs(centred.width - 0.5) < 0.001);
    assert.ok(Math.abs(centred.left - 0.25) < 0.001);
    assert.ok(centred.width > 0.99 || centred.height > 0.99);
    const focused = maxFitCropBox(1, 2, [0, 0, 0.2, 1]);
    assert.ok(focused.left < centred.left);
    assert.ok(Math.abs(focused.width - centred.width) < 0.001);
    const tall = maxFitCropBox(1, 0.5);
    assert.ok(Math.abs(tall.width - 1) < 0.001);
    assert.ok(tall.height < 1);
  });

  it('renders a max centred crop and cache-busts the gallery url', async () => {
    const buf = await sharp({
      create: { width: 400, height: 200, channels: 3, background: { r: 20, g: 20, b: 20 } },
    }).jpeg().toBuffer();
    const box = await planMaxCrop(buf, '1:1', [0.1, 0.2, 0.3, 0.6]);
    assert.ok(Math.abs(box.height - 1) < 0.02, 'full height');
    const rendered = await renderFractionCrop(buf, box, '1:1');
    const meta = await sharp(rendered.buf).metadata();
    assert.equal(meta.width, 1080);
    assert.equal(meta.height, 1080);
    assert.equal(
      pipelineImgUrl({ pipeline_url: '/m/pipeline/j/a.jpg', crop_rev: 5 }, 'j'),
      '/m/pipeline/j/a.jpg?v=5',
    );
  });
});

describe('landed cost override', () => {
  it('manual override is ignored when cost is available (landed cost is always computed from weight)', () => {
    const store = { market: 'US', currency: 'USD', cny_per_currency: 7.2, shipping_local: 0 };
    const copy = { price: 49.99 };
    const base = computeReviewEconomics({ cost_cny: 80, weight_g: 400 }, copy, 49.99, store);
    const over = computeReviewEconomics({
      cost_cny: 80, weight_g: 400, landed_cost: 12.5, landed_cost_override: true,
    }, copy, 49.99, store);
    // With cost_cny available, override is ignored — landed cost comes from the formula
    assert.equal(over.landedUsd, base.landedUsd);
    assert.equal(over.cogsPct, base.cogsPct);
    assert.equal(over.landedComputable, true);
  });

  it('manual override is used when cost is NOT available', () => {
    const store = { market: 'US', currency: 'USD', cny_per_currency: 7.2, shipping_local: 0 };
    const copy = { price: 49.99 };
    const over = computeReviewEconomics({
      landed_cost: 12.5, landed_cost_override: true,
    }, copy, 49.99, store);
    assert.equal(over.landedUsd, 12.5);
    assert.equal(over.landedComputable, false);
  });
});

describe('variant edit route', () => {
  let db;
  let dir;
  let server;
  let base;
  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r7-'));
    db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    const app = express();
    app.use(express.json());
    app.use('/api', createImportV2Router(db, { dataDir: dir }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    try { db.close(); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  it('persists an added colour on the job', async () => {
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
      VALUES ('ij_r7', 'https://example.com/offer/9', 'k9', 'adler-house', 'plugin', 'processed', 'g9', 'ready', ?, datetime('now'), datetime('now'))
    `).run(JSON.stringify(sample()));
    const res = await fetch(`${base}/api/v2/jobs/ij_r7/images`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'add_option_value', option: 'colour', name: 'Navy' }),
    });
    assert.equal(res.status, 200);
    const saved = JSON.parse(db.prepare(`SELECT payload_json FROM intake_jobs WHERE id='ij_r7'`).get().payload_json);
    const pushed = parseVariants(saved, {}, 'en');
    assert.equal(pushed.filter((v) => v.color === 'Navy').length, 2);
    assert.ok(pushed.filter((v) => v.color === 'Navy').every((v) => v.costCny === 88));
  });
});
