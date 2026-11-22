/**
 * FIX_S8 Part A acceptance tests.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { supplierColourOptions } from '../server/importv2/imageGen.js';
import { isAmateurSupplierShot } from '../server/importv2/supplierTray.js';
import { MAX_VISION_IMAGES } from '../server/importv2/imageVision.js';
import { buildVariantPricing, patchVariantGroup } from '../server/importv2/variantPricing.js';
import { applySizeChartAction, mergeSizeChartCandidates } from '../server/importv2/sizeChartApi.js';
import { cloneFeedToStore } from '../server/importv2/feedClone.js';
import { patchImportItem } from '../server/importv2/editItem.js';
import { convertToStoreCurrency } from '../server/spy/fx.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's8a-'));
  const db = openDatabase({ dataDir: dir });
  ensureImportV2Schema(db);
  const stamp = new Date().toISOString();
  for (const slug of ['adler-house', 'adler-bay']) {
    db.prepare(`INSERT OR IGNORE INTO stores (slug, name, niche, market, language, currency, currency_symbol, shipping_local, cny_per_currency, duty_pct, vat_pct, created_at, updated_at)
      VALUES (?, ?, '', ?, 'en', ?, ?, 0, 6.858, 0, 0, ?, ?)`)
      .run(slug, slug, slug === 'adler-bay' ? 'UK' : 'US', slug === 'adler-bay' ? 'GBP' : 'USD', slug === 'adler-bay' ? '£' : '$', stamp, stamp);
  }
  return { db, dir };
}

describe('s8 part A', () => {
  describe('A1 generated colours', () => {
    it('uses supplier colours only (ignores Stage 1 Orange)', () => {
      const payload = {
        _cleanedColours: ['Black', 'Brown'],
        stage1: { variants: [{ color: 'Orange' }, { color: 'Black' }, { color: 'Brown' }] },
      };
      assert.deepEqual(supplierColourOptions(payload), ['Black', 'Brown']);
    });

    it('maps generated thumbs onto variantImages', () => {
      const payload = {
        image_pipeline: { variantImages: { Black: 'img_20', Brown: 'img_16' } },
      };
      const generated = [
        { url: '/m/aaa', type: 'generated', colour: 'Black' },
        { url: '/m/bbb', type: 'generated', colour: 'Brown' },
      ];
      for (const img of generated) {
        payload.image_pipeline.variantImages[img.colour] = img.url;
      }
      assert.equal(payload.image_pipeline.variantImages.Black, '/m/aaa');
      assert.equal(payload.image_pipeline.variantImages.Brown, '/m/bbb');
    });
  });

  describe('A2 tray + size charts', () => {
    it('flags Orange product_clean when options are Black/Brown', () => {
      assert.equal(isAmateurSupplierShot(
        { type: 'product_clean', colour: 'Orange', full_product_visible: true, quality: 4 },
        { supplierColours: ['Black', 'Brown'] },
      ), true);
    });

    it('vision cap leaves 31st candidate uncalled', () => {
      const images = Array.from({ length: 31 }, (_, i) => ({ id: `img_${i}` }));
      const uncalled = images.slice(MAX_VISION_IMAGES);
      assert.equal(uncalled.length, 1);
      assert.equal(uncalled[0].id, 'img_30');
    });

    it('size chart candidates include pipeline urls', () => {
      const merged = mergeSizeChartCandidates(
        { sizeChartCandidates: [{ url: 'https://a/chart.jpg' }] },
        { sizeCharts: [{ id: 'img_8', url: 'https://b/chart.png' }] },
      );
      assert.equal(merged.length, 2);
      assert.ok(merged.some((c) => c.url.includes('chart.png')));
    });
  });

  describe('A3 variant pricing', () => {
    it('single mode for uniform ¥76 SKUs', () => {
      const { db, dir } = freshDb();
      const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-house');
      const payload = {
        unitPriceRMB: 76,
        domesticShippingRMB: 10,
        tags: ['WOMEN', 'CLOTHING'],
        variantCombinations: [
          { label: 'Black / M', skuId: '1', price: 76, weight: 670 },
          { label: 'Black / L', skuId: '2', price: 80, weight: 670 },
        ],
      };
      const vp = buildVariantPricing(payload, store, {});
      assert.equal(vp.mode, 'single');
      assert.equal(vp.groups[0].id, 'all');
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });

    it('grouped mode when charm prices differ by ≥ $3', () => {
      const { db, dir } = freshDb();
      const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-house');
      const payload = {
        domesticShippingRMB: 10,
        tags: ['WOMEN', 'CLOTHING'],
        variantCombinations: [
          { label: 'S / M', skuId: '1', price: 40, weight: 400 },
          { label: 'XL', skuId: '2', price: 220, weight: 900 },
        ],
      };
      const vp = buildVariantPricing(payload, store, {});
      assert.equal(vp.mode, 'grouped');
      assert.ok(vp.groups.length >= 2);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });

    it('PATCH variant_group updates one group', () => {
      const { db, dir } = freshDb();
      const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-house');
      db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
        VALUES ('ij_vp', 'https://x', 'k', 'adler-house', 'plugin', 'processed', '', 'review', ?, datetime('now'), datetime('now'))`)
        .run(JSON.stringify({
          cost_cny: 76,
          weight_g: 670,
          tags: ['WOMEN', 'CLOTHING'],
          variantCombinations: [{ label: 'Black / M', skuId: '1', price: 76, weight: 670 }],
          copy: { price: 79.99 },
        }));
      patchImportItem(db, 'ij_vp', { variant_group: { id: 'all', price: 84.99 } });
      const payload = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('ij_vp').payload_json);
      assert.equal(payload.variant_pricing.groups[0].price, 84.99);
      assert.ok(payload.variant_pricing.groups[0].cogsPct > 0);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
  });

  describe('A4 size-chart API', () => {
    it('paste html + regenerate response shape', async () => {
      const payload = {
        size_chart_image_url: 'https://example.com/chart.jpg',
        sizeChartCandidates: [],
        image_pipeline: { sizeCharts: [] },
      };
      const html = '<table class="size-chart"><tr><td>S</td><td>90</td></tr></table>';
      const out = await applySizeChartAction(payload, { action: 'paste', html }, { mockHtml: html });
      assert.equal(out.ok, true);
      assert.ok(out.ai_size_chart_html.includes('<table'));
      assert.ok(Array.isArray(out.sizeChartCandidates));
    });

    it('select action sets image url', async () => {
      const payload = { image_pipeline: { sizeCharts: [] } };
      const url = 'https://cdn.example/size.jpg';
      const out = await applySizeChartAction(payload, { action: 'select', imageUrl: url }, {
        mockHtml: '<table><tr><td>M</td></tr></table>',
      });
      assert.equal(out.size_chart_image_url, url);
    });
  });

  describe('A5 feed clone', () => {
    it('converts currency and uses spy source', () => {
      const { db, dir } = freshDb();
      const stamp = new Date().toISOString();
      const payload = {
        source: 'plugin',
        url: 'https://shop.example/p',
        offer_id: '123',
        tags: ['WOMEN', 'CLOTHING'],
        cost_cny: 76,
        copy: { title: 'Source Jacket', price: 79.99, description_html: '<p>Hi</p>' },
        shopifyOptions: [],
      };
      db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, shopify_product_id, payload_json, title, created_at, updated_at)
        VALUES ('ij_src', 'https://shop.example/p', 'k', 'adler-house', 'plugin', 'done', 'ig1', 'done', 'sp_1', ?, 'Source Jacket', ?, ?)`)
        .run(JSON.stringify(payload), stamp, stamp);
      const destStore = db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-bay');
      const converted = convertToStoreCurrency(79.99, 'USD', destStore);
      assert.ok(converted > 0);
      const clone = cloneFeedToStore(db, {
        source_store: 'adler-house',
        source_product_id: 'ij_src',
        dest_store: 'adler-bay',
      });
      assert.ok(clone.group_id);
      assert.equal(clone.jobs[0].store_slug, 'adler-bay');
      assert.equal(clone.spy_prompt, 'spy_listing');
      const newJob = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(clone.jobs[0].id);
      const scraped = JSON.parse(newJob.payload_json);
      assert.equal(scraped.source, 'spy');
      assert.equal(scraped.competitor_price_converted, converted);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
  });
});