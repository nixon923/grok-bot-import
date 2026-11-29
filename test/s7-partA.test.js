/**
 * FIX_S7 Part A acceptance tests.
 */
import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import {
  applyPipelineEconomics,
  resolveWeightG,
  computeReviewEconomics,
} from '../server/importv2/pipelineEconomics.js';
import { cleanColourOptions } from '../server/importv2/variantCleanup.js';
import { TIER_SHARES, compareForTier, slotsFor } from '../server/compareTiers.js';
import { patchImportItem } from '../server/importv2/editItem.js';
import { orderAndCap, _test as pipeTest } from '../server/importv2/imagePipeline2.js';
import { isAmateurSupplierShot } from '../server/importv2/supplierTray.js';
import { landedFromSupplier } from '../server/charmPricing.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's7a-'));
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

describe('s7 part A', () => {
  describe('A1 weight + landed economics', () => {
    it('0.67 kg + 670g combos → 670g, quote ~75.99', () => {
      const payload = {
        unitPriceRMB: 76,
        domesticShippingRMB: 10,
        unitWeight: 0.67,
        variantCombinations: [{ weight: 670 }],
        tags: ['WOMEN', 'CLOTHING'],
      };
      assert.equal(resolveWeightG(payload), 670);
      assert.equal(resolveWeightG({ unitWeight: 0.67 }), 670);
      const { db, dir } = freshDb();
      const store = db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-house');
      const copy = {};
      applyPipelineEconomics(db, store, payload, copy, { perceived: 5 });
      assert.equal(payload.weight_g, 670);
      assert.equal(copy.price, 75.99); // 25.59 / 0.34 = 75.26 → charmPrice → 75.99
      const landed = landedFromSupplier(76, store, { domesticCny: 10, weightG: 670, route: 'clothing' });
      assert.ok(Math.abs(landed - 25.59) < 0.02);
      const econ = computeReviewEconomics(payload, copy, copy.price, store);
      assert.ok(Math.abs(econ.cogsUsd - 25.59) < 0.05);
      assert.ok(Math.abs(econ.cogsPct - (25.59 / 75.99) * 100) < 1);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });

    it('persisted weight_g of 1 still yields 670 from combos', () => {
      assert.equal(resolveWeightG({
        unitWeight: 0.67,
        weight_g: 1,
        variantCombinations: [{ weight: 670 }, { weight: 670 }],
      }), 670);
    });

    it('a 15g pack weight is not treated as 15kg', () => {
      assert.equal(resolveWeightG({ unitWeight: 15 }), 15);
    });

    it('an edited weight_g wins over combo grams', () => {
      assert.equal(resolveWeightG({
        unitWeight: 0.67,
        weight_g: 800,
        variantCombinations: [{ weight: 670 }],
      }), 800);
    });
  });

  describe('A2 compare tiers', () => {
    it('TIER_SHARES 40/20/20/20', () => {
      assert.equal(TIER_SHARES.deep, 0.4);
      assert.equal(TIER_SHARES.mid, 0.2);
      const slots = slotsFor(50);
      assert.equal(slots.deep, 20);
      assert.equal(slots.mid, 10);
      assert.equal(slots.light, 10);
      assert.equal(slots.none, 10);
    });

    it('retier updates compare_at via PATCH', () => {
      const { db, dir } = freshDb();
      db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
        VALUES ('ij_tier', 'https://x', 'k', 'adler-house', 'plugin', 'processed', '', 'review', ?, datetime('now'), datetime('now'))`)
        .run(JSON.stringify({ tags: ['WOMEN', 'CLOTHING'], copy: { price: 79.99, sale_price: 79.99 } }));
      const midCompare = compareForTier(79.99, 'mid');
      patchImportItem(db, 'ij_tier', { compare_tier: 'mid' });
      const row = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('ij_tier');
      const payload = JSON.parse(row.payload_json);
      assert.equal(payload.copy.compare_tier, 'mid');
      assert.equal(payload.copy.compare_at, midCompare);
      patchImportItem(db, 'ij_tier', { compare_tier: 'none' });
      const row2 = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get('ij_tier').payload_json);
      assert.equal(row2.copy.compare_tier, 'none');
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
  });

  describe('A3 Coffee → Brown', () => {
    it('maps Coffee to Brown', () => {
      const { cleaned } = cleanColourOptions(['Coffee', 'Navy']);
      assert.equal(cleaned[0], 'Brown');
    });
  });

  describe('A4 supplier tray', () => {
    it('orderAndCap exposes uncapped leftovers', () => {
      const imgs = Array.from({ length: 15 }, (_, i) => ({
        id: `img${i}`,
        type: 'product_clean',
        hero_score: 5,
        full_product_visible: true,
        view: 'front',
        quality: 5,
      }));
      const { gallery, uncapped } = orderAndCap(imgs, new Map(), ['Black']);
      assert.equal(gallery.length, 12);
      assert.ok(uncapped.length >= 1);
    });

    it('amateur heuristic excludes mannequin-like shot', () => {
      assert.equal(isAmateurSupplierShot({ type: 'on_model', mannequin: true }), true);
      assert.equal(isAmateurSupplierShot({ type: 'product_clean', full_product_visible: true, quality: 5 }), false);
    });
  });

  describe('A5 shape vs recrop', () => {
    it('isAmateurSupplierShot exported from pipeline _test', () => {
      assert.equal(typeof pipeTest.isAmateurSupplierShot, 'function');
    });

    it('Review select mode crops picked images and shape pills do not recrop', () => {
      const src = fs.readFileSync(new URL('../src/importv2/ImportsPage.jsx', import.meta.url), 'utf8');
      assert.match(src, /action: 'crop_many'/);
      assert.match(src, /Crop \{picked\.size\}/);
      assert.doesNotMatch(src, /Re-crop all/);
      assert.doesNotMatch(src, /switchShape\(currentShape\)/);
    });
  });
});
