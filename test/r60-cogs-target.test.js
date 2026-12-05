/**
 * R60: requote unpushed jobs when store COGS % is saved.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { patchStoreSettings } from '../server/storeSettings.js';
import { quoteFromCogsV2 } from '../server/pricing.js';
import { landedFromSupplier } from '../server/charmPricing.js';

const COST_CNY = 50;
// Adler House defaults: cny_per_currency = 7.2, shipping_local = 0, duty_pct = 0
// landed = 50 / 7.2 = ~6.94 USD
function getLanded(store) {
  return landedFromSupplier(COST_CNY, store, {});
}

describe('R60 — requote unpushed jobs on COGS % save', () => {
  let db;
  let dir;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r60-'));
    db = openDatabase({ dataDir: dir });
  });

  after(() => {
    try { if (db) db.close(); } catch {}
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  function getStore() {
    return db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-house');
  }

  function insertReviewJob(overrides = {}) {
    const id = `job_r60_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const url = `https://test-supplier.com/product/${id}`;
    const url_key = `test-${id}`;
    const store = getStore();
    const landed = getLanded(store);
    const quote = quoteFromCogsV2(landed, store);

    const payload = {
      cost_cny: COST_CNY,
      copy: {
        price: quote.price,
        sale_price: quote.price,
        ...(overrides.copy || {}),
      },
      ...(overrides.payload || {}),
    };

    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, title, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, 'adler-house', 'plugin', 'done', 'Test product', ?, datetime('now'), datetime('now'))
    `).run(id, url, url_key, JSON.stringify(payload));

    if (overrides.shopify_product_id) {
      db.prepare("UPDATE intake_jobs SET shopify_product_id = ? WHERE id = ?")
        .run(overrides.shopify_product_id, id);
    }
    if (overrides.lane != null) {
      db.prepare("UPDATE intake_jobs SET lane = ? WHERE id = ?")
        .run(overrides.lane, id);
    }

    return id;
  }

  function getJobCopy(id) {
    const row = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(id);
    const payload = JSON.parse(row.payload_json || '{}');
    return payload.copy || {};
  }

  it('1. changing COGS % requotes unpushed job price', () => {
    // First set store to 34% (default) so we have a known baseline
    patchStoreSettings(db, 'adler-house', { cogs_target_pct: 34 });

    const storeAt34 = getStore();
    const landed = getLanded(storeAt34);
    const priceAt34 = quoteFromCogsV2(landed, storeAt34).price;
    assert.ok(priceAt34 > 0, 'baseline price should be positive');

    // Insert a job priced at 34%
    const jobId = insertReviewJob({
      payload: { cost_cny: COST_CNY },
      copy: { price: priceAt34, sale_price: priceAt34 },
    });

    // Now patch to 31%
    const result = patchStoreSettings(db, 'adler-house', { cogs_target_pct: 31 });
    assert.ok(result.requoted >= 1, `expected at least 1 requoted job, got ${result.requoted}`);

    const storeAt31 = getStore();
    const priceAt31 = quoteFromCogsV2(landed, storeAt31).price;

    // Prices should differ between 34% and 31%
    assert.notEqual(priceAt34, priceAt31, 'price must differ between 34% and 31% COGS targets');

    // The saved job price should now match the 31% quote
    const copy = getJobCopy(jobId);
    assert.equal(copy.price, priceAt31, `job price should be updated to ${priceAt31}, got ${copy.price}`);
  });

  it('2. job with price_manual=true is NOT requoted', () => {
    patchStoreSettings(db, 'adler-house', { cogs_target_pct: 34 });

    const storeAt34 = getStore();
    const landed = getLanded(storeAt34);
    const priceAt34 = quoteFromCogsV2(landed, storeAt34).price;

    const jobId = insertReviewJob({
      payload: { cost_cny: COST_CNY, price_manual: true },
      copy: { price: priceAt34, sale_price: priceAt34 },
    });

    // Save the original price to compare after
    const copyBefore = getJobCopy(jobId);
    const originalPrice = copyBefore.price;

    // Change COGS %
    patchStoreSettings(db, 'adler-house', { cogs_target_pct: 31 });

    const copyAfter = getJobCopy(jobId);
    assert.equal(copyAfter.price, originalPrice, 'price_manual job price must not change');
  });

  it('3. job with shopify_product_id set is NOT requoted', () => {
    patchStoreSettings(db, 'adler-house', { cogs_target_pct: 34 });

    const storeAt34 = getStore();
    const landed = getLanded(storeAt34);
    const priceAt34 = quoteFromCogsV2(landed, storeAt34).price;

    const jobId = insertReviewJob({
      payload: { cost_cny: COST_CNY },
      copy: { price: priceAt34, sale_price: priceAt34 },
      shopify_product_id: 'gid://shopify/Product/999999',
    });

    const copyBefore = getJobCopy(jobId);
    const originalPrice = copyBefore.price;

    // Change COGS %
    patchStoreSettings(db, 'adler-house', { cogs_target_pct: 31 });

    const copyAfter = getJobCopy(jobId);
    assert.equal(copyAfter.price, originalPrice, 'pushed job (shopify_product_id set) price must not change');
  });
});
