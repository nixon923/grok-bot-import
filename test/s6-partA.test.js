/**
 * FIX_S6 Part A acceptance tests.
 */
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { _test as imageGenTest } from '../server/importv2/imageGen.js';
import { majorityShapeFromDimensions } from '../server/importv2/pipeline.js';
import { queueReviewJobs, jobIsFlagged } from '../server/importv2/reviewQueue.js';
import {
  generateBrandName,
  wantsProductWordBrand,
  PRODUCT_WORD_NAMES,
  ORNATE_EXCLUDE,
} from '../server/importv2/brandName.js';
import { applyPipelineEconomics, _test as econTest } from '../server/importv2/pipelineEconomics.js';
import { cleanColourOptions, _test as variantTest } from '../server/importv2/variantCleanup.js';
import { sanitizeSizeChartHtml } from '../server/importv2/sizeChart.js';
import { buildPanelImages, preserveShotIndex, _test as panelTest } from '../server/importv2/panelImages.js';
import { _test as pushTest } from '../server/importv2/shopifyPush.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's6a-'));
  const db = openDatabase({ dataDir: dir });
  ensureImportV2Schema(db);
  const stamp = new Date().toISOString();
  db.prepare('UPDATE stores SET shipping_local = 0, cny_per_currency = 6.858 WHERE slug = ?').run('adler-house');
  if (!db.prepare('SELECT slug FROM stores WHERE slug = ?').get('adler-house')) {
    db.prepare(`INSERT INTO stores (slug, name, niche, market, language, currency, currency_symbol, shipping_local, cny_per_currency, duty_pct, vat_pct, created_at, updated_at)
      VALUES ('adler-house', 'Adler House', '', 'US', 'en', 'USD', '$', 0, 6.858, 0, 0, ?, ?)`).run(stamp, stamp);
  }
  return { db, dir };
}

describe('s6 part A', () => {
  describe('A1 aspect / shape', () => {
    it('resolveV2GenAspect prefers pipeline shape over store default 3:4', () => {
      const aspect = imageGenTest.resolveV2GenAspect(
        { image_pipeline: { shape: '1:1' }, settings: {} },
        { default_aspect: '3:4' },
      );
      assert.equal(aspect, '1:1');
    });

    it('resolveV2GenAspect honours the plugin crop pick over the uncropped 1:1 placeholder', () => {
      for (const ratio of ['2:3', '3:4', '4:5']) {
        assert.equal(
          imageGenTest.resolveV2GenAspect(
            { image_pipeline: { shape: '1:1', shape_reason: 'uncropped' }, settings: { shape: ratio, imageAspectRatio: ratio, aspect: ratio } },
            { default_aspect: '1:1' },
          ),
          ratio,
        );
      }
      assert.equal(
        imageGenTest.resolveV2GenAspect(
          { image_pipeline: { shape: '1:1', shape_reason: 'uncropped' }, settings: { imageAspectRatio: '3:4' } },
          {},
        ),
        '3:4',
      );
    });

    it('majorityShapeFromDimensions includes 2:3 bucket', () => {
      assert.equal(majorityShapeFromDimensions([{ width: 600, height: 1000 }]), '2:3');
      assert.equal(majorityShapeFromDimensions([{ width: 800, height: 1000 }]), '4:5');
      assert.equal(majorityShapeFromDimensions([]), '1:1');
    });
  });

  describe('A2 brand names', () => {
    it('clothing and shoes use a gendered name; outdoor stays neutral', () => {
      assert.equal(wantsProductWordBrand({ productType: 'WOMEN>CLOTHING', tags: ['WOMEN', 'CLOTHING'] }), false);
      assert.equal(wantsProductWordBrand({ productType: 'WOMEN>SHOES', category: 'women-sneakers' }), false);
      assert.equal(wantsProductWordBrand({ productType: 'MISC', tags: ['outdoor', 'technical'] }), true);
      const jacket = generateBrandName({
        gender: 'women',
        productType: 'WOMEN>CLOTHING',
        tags: ['WOMEN', 'CLOTHING'],
      });
      assert.ok(!PRODUCT_WORD_NAMES.women.includes(jacket));
      const shoe = generateBrandName({
        productType: 'WOMEN>SHOES',
        tags: ['WOMEN>SHOES'],
      });
      assert.ok(!PRODUCT_WORD_NAMES.women.includes(shoe));
    });

    it('Xena is excluded from clothing pool', () => {
      assert.ok(ORNATE_EXCLUDE.has('xena'));
      const poolPick = generateBrandName({ gender: 'women', productType: 'WOMEN>CLOTHING' });
      assert.notEqual(poolPick.toLowerCase(), 'xena');
    });
  });

  describe('A3 economics', () => {
    let db;
    let dir;
    before(() => {
      ({ db, dir } = freshDb());
    });
    after(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });

    it('110 CNY + 800g → charm price and weight on copy', () => {
      const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-house');
      const payload = {
        unitPriceRMB: 110,
        domesticShippingRMB: 10,
        variantCombinations: [{ weight: 800 }],
        tags: ['WOMEN', 'CLOTHING'],
      };
      const copy = {};
      applyPipelineEconomics(db, store, payload, copy, { perceived: 5 });
      assert.equal(payload.cost_cny, 110);
      assert.equal(payload.weight_g, 800);
      assert.equal(copy.price, 96.99);
      assert.ok(Number(copy.compare_at) > copy.price);
    });

    it('review fallbacks resolve weight from combos', () => {
      assert.equal(econTest.resolveWeightG({ variantCombinations: [{ weight: 800 }] }), 800);
    });
  });

  describe('A4 colour cleanup', () => {
    it('Olive → Green, Apricot → Beige', () => {
      const { cleaned } = cleanColourOptions(['Olive', 'Apricot']);
      assert.deepEqual(cleaned, ['Green', 'Beige']);
    });

    it('Picture color + useless vision uses gallery colour', () => {
      const imageResult = {
        gallery: [{ id: 'g1', colour: 'Navy' }],
        variantImages: { 'Picture color': 'g1' },
      };
      const galleryMap = variantTest.galleryColourMapForVariants(imageResult, ['Picture color'], {});
      const { cleaned, doubts } = cleanColourOptions(['Picture color'], {
        geminiColourMap: { 'Picture color': 'Picture color' },
        galleryColourMap: galleryMap,
      });
      assert.equal(cleaned[0], 'Navy');
      assert.equal(doubts.length, 0);
    });
  });

  describe('A5 size chart unwrap', () => {
    it('unwraps JSON quoted table with literal \\n', () => {
      const raw = '"Size Chart\\n<table><tr><td>S</td></tr></table>"';
      const html = sanitizeSizeChartHtml(raw);
      assert.match(html, /<table/i);
      assert.ok(!html.includes('\\n'));
    });
  });

  describe('A7 panel images', () => {
    it('excludes supplier alicdn and size-chart URLs', () => {
      const payload = {
        generated_images: [{ url: '/m/gen1.jpg', type: 'generated' }],
        image_pipeline: {
          gallery: [
            { id: 'p1', pipeline_url: '/m/pipeline/j1/crop.jpg', url: 'https://cbu01.alicdn.com/x.jpg' },
          ],
        },
        images: [{ url: 'https://cbu01.alicdn.com/x.jpg' }, { url: 'https://x/size-chart.png' }],
        sizeChartImageUrl: 'https://x/size-chart.png',
      };
      const imgs = buildPanelImages(payload, 'j1');
      assert.equal(imgs.length, 2);
      assert.ok(imgs.every((im) => !String(im.url).includes('size-chart')));
      assert.ok(!imgs.some((im) => im.url === 'https://cbu01.alicdn.com/x.jpg'));
    });

    it('preserveShotIndex keeps index when url still present', () => {
      const prev = [{ url: '/a' }, { url: '/b' }];
      const next = [{ url: '/a' }, { url: '/b' }, { url: '/c' }];
      assert.equal(preserveShotIndex(1, prev, next), 1);
      assert.equal(preserveShotIndex(1, prev, [{ url: '/c' }]), 0);
    });
  });

  describe('A8 taxonomy draft', () => {
    it('buildTaxonomyUpdateInput keeps DRAFT + category GID', () => {
      const gid = 'gid://shopify/TaxonomyCategory/aa-1-10-2';
      const input = pushTest.buildTaxonomyUpdateInput('gid://shopify/Product/1', gid);
      assert.equal(input.product.status, 'DRAFT');
      assert.equal(input.product.category, gid);
    });
  });

  describe('A9 review queue', () => {
    it('queueReviewJobs puts hard flags first, then soft, then clean', () => {
      const jobs = [
        { id: 'clean', flags_json: '[]' },
        { id: 'soft', flags_json: JSON.stringify([{ type: 'soft', code: 'x' }]) },
        { id: 'hard', flags_json: JSON.stringify([{ type: 'hard', code: 'y' }]) },
        { id: 'soft2', flags_json: JSON.stringify([{ type: 'soft', code: 'z' }]) },
      ];
      assert.deepEqual(queueReviewJobs(jobs).map((j) => j.id), ['hard', 'soft', 'soft2', 'clean']);
      assert.equal(jobIsFlagged(jobs[0]), false);
      assert.equal(jobIsFlagged(jobs[2]), true);
    });

    it('R5: flagged review items bucket into In Progress, clean ones stay in Review', () => {
      const jobs = [
        { id: 'clean-ready', lane: 'ready', flags_json: '[]' },
        { id: 'flagged-ready', lane: 'ready', flags_json: JSON.stringify([{ type: 'soft', code: 'estimated_cogs' }]) },
        { id: 'clean-check', lane: 'check', flags_json: '[]' },
        { id: 'flagged-check', lane: 'check', flags_json: JSON.stringify([{ type: 'hard', code: 'needs_supplier_images' }]) },
        { id: 'processing', lane: '', flags_json: '[]' },
        { id: 'failed', lane: 'failed', flags_json: '[]' },
      ];
      const REVIEW_LANE_SET = new Set(['check', 'doubt', 'ready']);

      // Review tab: only unflagged review-lane items
      const reviewDisplay = queueReviewJobs(jobs).filter((j) => !jobIsFlagged(j));
      assert.deepEqual(reviewDisplay.map((j) => j.id), ['clean-ready', 'clean-check', 'processing', 'failed']);
      // But only review-lane items should show in Review tab
      const reviewOnly = reviewDisplay.filter((j) => REVIEW_LANE_SET.has(j.lane));
      assert.deepEqual(reviewOnly.map((j) => j.id), ['clean-ready', 'clean-check']);

      // In Progress tab: non-review-lane items + flagged review-lane items
      const progressDisplay = [
        ...jobs.filter((j) => !REVIEW_LANE_SET.has(j.lane) && j.lane !== 'done'),
        ...jobs.filter((j) => REVIEW_LANE_SET.has(j.lane) && jobIsFlagged(j)),
      ];
      assert.deepEqual(progressDisplay.map((j) => j.id), ['processing', 'failed', 'flagged-ready', 'flagged-check']);
    });
  });

  describe('A2 brand fallback', () => {
    it('never returns Xena, Thorin or Célestine even when the avoid list is full', () => {
      const avoid = [];
      for (let i = 0; i < 80; i += 1) {
        const n = generateBrandName({ gender: 'women', avoid, productType: 'WOMEN>CLOTHING', tags: ['WOMEN', 'CLOTHING'] });
        assert.ok(!['xena', 'thorin', 'zelda', 'odin', 'ragnar', 'celestine', 'célestine'].includes(String(n).toLowerCase()));
        avoid.push(n);
      }
    });
  });
});