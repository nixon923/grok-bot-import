/**
 * R62 import fixes — test suite.
 * Part 1: Shopify draft gets the price Review shows.
 * Part 2: COGS requote covers all cost paths and reports skipped counts.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { pushV2Job, resetStoreQueues, _test as pushTest } from '../server/importv2/shopifyPush.js';
import { requoteUnpushedJobs } from '../server/storeSettings.js';
import { quoteFromCogsV2 } from '../server/pricing.js';
import { landedFromSupplier } from '../server/charmPricing.js';
import { cleanup, createShopifyMock, freshDb, insertJob, storeRow } from './helpers/shopifyPushHarness.js';

const { buildProductSetInput } = pushTest;

// ── Helpers ──────────────────────────────────────────────────────────────────

function usStore(overrides = {}) {
  return { market: 'US', currency: 'USD', cny_per_currency: 7.2, shipping_local: 0, duty_pct: 0, vat_pct: 0, _lang: 'en', ...overrides };
}

function ukStore(overrides = {}) {
  return { market: 'UK', currency: 'GBP', cny_per_currency: 9.2, shipping_local: 0, duty_pct: 0, vat_pct: 0, _lang: 'en', ...overrides };
}

/** Payload with 2 colours × 2 sizes = 4 variants, each with its own costCny. */
function multiCostPayload() {
  return {
    spuCode: 'r62test001',
    shopifyOptions: [
      { name: 'Color', values: [{ value: 'Black' }, { value: 'White' }] },
      { name: 'Size', values: [{ value: 'S' }, { value: 'M' }] },
    ],
    variantCombinations: [
      { optionValues: ['Black', 'S'], skuId: 'bs', price: 55 },
      { optionValues: ['Black', 'M'], skuId: 'bm', price: 60 },
      { optionValues: ['White', 'S'], skuId: 'ws', price: 65 },
      { optionValues: ['White', 'M'], skuId: 'wm', price: 70 },
    ],
    cost_cny: 50,
  };
}

// ── Part 1: price hierarchy ───────────────────────────────────────────────────

describe('Part 1 — push price equals Review price', () => {
  it('1a. single mode typed price: every variant gets copy.price', () => {
    const payload = multiCostPayload();
    // User typed 45.99 in Review; price_manual flags the copy
    const copy = { title: 'Shirt', price: 45.99, sale_price: 45.99, price_manual: true, compare_tier: 'none' };
    const { variantInputs, basePriceSource } = buildProductSetInput(payload, {}, copy, 'r62test001', 'Color', 'Size', usStore());

    assert.equal(basePriceSource, 'copy', 'source should be copy when copy.price is set');
    for (const v of variantInputs) {
      assert.equal(v.price, '45.99', `variant ${v.sku} should have typed price, got ${v.price}`);
    }
  });

  it('1b. single mode copy.price: per-variant costs do not override base price', () => {
    // 50 CNY @ 7.2 rate → landed ~$6.94, 31% COGS → charm to ~$29.99
    // Set copy.price to 38.99 (simulating a 31% requote with cogs_target_pct: 31)
    const store = usStore({ cogs_target_pct: 31 });
    const payload = multiCostPayload();
    const copy = { title: 'Shirt', price: 38.99, sale_price: 38.99, compare_tier: 'none' };
    const { variantInputs, basePriceSource } = buildProductSetInput(payload, {}, copy, 'r62test001', 'Color', 'Size', store);

    assert.equal(basePriceSource, 'copy');
    // All 4 variants should get 38.99 — not re-quoted from their individual combo prices
    for (const v of variantInputs) {
      assert.equal(v.price, '38.99', `variant ${v.sku}: expected 38.99, got ${v.price}`);
    }
  });

  it('1c. grouped mode uses group price; combo.sale_price variant keeps its own', () => {
    const payload = {
      spuCode: 'r62test002',
      shopifyOptions: [
        { name: 'Color', values: [{ value: 'Black' }, { value: 'Red' }] },
        { name: 'Size', values: [{ value: 'M' }] },
      ],
      variantCombinations: [
        { optionValues: ['Black', 'M'], skuId: 'bk', price: 50, sale_price: 44.99 }, // combo.sale_price
        { optionValues: ['Red', 'M'], skuId: 'rd', price: 50 },
      ],
      cost_cny: 50,
      variant_pricing: {
        mode: 'grouped',
        groups: [
          { label: 'Red', sku_ids: ['rd'], price: 42.99, cost_cny: 50, weight_g: 400 },
        ],
      },
    };
    const copy = { title: 'Shirt', compare_tier: 'none' };
    const { variantInputs } = buildProductSetInput(payload, {}, copy, 'r62test002', 'Color', 'Size', usStore());

    const bk = variantInputs.find((v) => v.sku.includes('bk'));
    const rd = variantInputs.find((v) => v.sku.includes('rd'));
    assert.ok(bk, 'Black/M variant should exist');
    assert.ok(rd, 'Red/M variant should exist');
    // combo.sale_price overrides everything for Black/M
    assert.equal(bk.price, '44.99', `Black/M should use combo.sale_price 44.99, got ${bk.price}`);
    // group price for Red/M
    assert.equal(rd.price, '42.99', `Red/M should use group price 42.99, got ${rd.price}`);
  });

  it('1d. no copy.price and no groups → falls back to live quote', () => {
    const payload = {
      spuCode: 'r62test003',
      shopifyOptions: [{ name: 'Color', values: [{ value: 'Black' }] }],
      variantCombinations: [{ optionValues: ['Black'], skuId: 'bk', price: 50 }],
      cost_cny: 50,
    };
    // copy has NO price — simulates a fresh unquoted job
    const copy = { title: 'Hat', compare_tier: 'none' };
    const { variantInputs, basePriceSource } = buildProductSetInput(payload, {}, copy, 'r62test003', 'Color', 'Size', usStore());

    assert.equal(basePriceSource, 'quote', 'should fall back to quote when no copy.price');
    const price = Number(variantInputs[0]?.price || 0);
    assert.ok(price > 0, `expected a quoted price > 0, got ${variantInputs[0]?.price}`);
    // Should be a charm price (ends in .99 or .95)
    assert.ok(
      variantInputs[0].price.endsWith('.99') || variantInputs[0].price.endsWith('.95'),
      `expected charm price, got ${variantInputs[0].price}`,
    );
  });

  it('1e. price-readback mismatch records a push warning and is not a verify error', async () => {
    // The mismatch is a soft warning (in flags_json), NOT a verifyError — job survives.
    // We force a known hard verify error (SKU missing) alongside the price mismatch so the
    // job stays in the DB as 'failed', letting us check flags_json without the row being deleted.
    const { db, dir } = freshDb('moar-r62-p1-');
    resetStoreQueues();
    try {
      const jid = 'r62_mismatch_test';
      insertJob(db, {
        id: jid,
        payload: {
          spuCode: jid,
          cost_cny: 50,
          copy: { title: 'Mismatch Shirt', price: 45.99, compare_tier: 'none', seo_title: 'Mismatch Shirt' },
          shopifyOptions: [{ name: 'Color', values: [{ value: 'Black' }] }],
          variantCombinations: [{ optionValues: ['Black'], skuId: 'bk', price: 50 }],
        },
      });

      const baseMock = createShopifyMock();

      // Override readProductBack to return wrong price AND a missing SKU
      // → verified=false (SKU error), job stays in DB, price mismatch must NOT be in verifyErrors
      const fetchWithMismatch = async (url, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch { /* */ }
        const q = String(parsed.query || '');
        if (q.includes('readProductBack')) {
          return {
            ok: true, status: 200,
            text: async () => JSON.stringify({ data: {
              product: {
                id: 'gid://shopify/Product/555', handle: 'p',
                // Non-DRAFT status → hard verify error → job stays in DB as 'failed'
                status: 'ACTIVE',
                seo: { title: 'Mismatch Shirt' },
                variants: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  // Correct SKU but wrong price → triggers price mismatch warning
                  nodes: [{ id: 'gid://shopify/ProductVariant/1', sku: `${jid}-bk`, price: '99.99', inventoryItem: { sku: `${jid}-bk` } }],
                },
                media: { nodes: [] }, collections: { nodes: [] },
              },
            }}),
          };
        }
        return baseMock.fetchImpl(url, init);
      };

      const result = await pushV2Job(db, jid, storeRow(), { mock: false, fetchImpl: fetchWithMismatch, dataDir: dir });

      // Job should NOT be verified (SKU missing is a hard error)
      assert.equal(result.verified, false, 'verified should be false due to missing SKU');

      // The push error should mention the missing SKU, NOT price mismatch
      const row = db.prepare('SELECT shopify_push_error, flags_json FROM intake_jobs WHERE id = ?').get(jid);
      assert.ok(row, 'job row should still exist after failed verify');

      const pushError = row.shopify_push_error || '';
      assert.ok(!pushError.toLowerCase().includes('price mismatch'), `price mismatch must not be a hard error; push_error: ${pushError}`);

      // Price mismatch should be in flags_json as a soft warning
      const flags = JSON.parse(row.flags_json || '[]');
      const hasMismatch = flags.some((f) => f.code === 'shopify_warning' && String(f.message).toLowerCase().includes('price mismatch'));
      assert.ok(hasMismatch, `expected price mismatch warning in flags_json; got: ${JSON.stringify(flags)}`);
    } finally {
      cleanup(db, dir);
      resetStoreQueues();
    }
  });

  it('1f. fixAndVerify path sends the same Review price as the normal push path', async () => {
    const { db, dir } = freshDb('moar-r62-fixv-');
    resetStoreQueues();
    try {
      const jid = 'r62_fixandverify_test';
      const typedPrice = '45.99';
      insertJob(db, {
        id: jid,
        payload: {
          spuCode: jid,
          cost_cny: 50,
          copy: { title: 'Fix Verify Shirt', price: Number(typedPrice), sale_price: Number(typedPrice), price_manual: true, compare_tier: 'none', seo_title: 'Fix Verify Shirt' },
          shopifyOptions: [{ name: 'Color', values: [{ value: 'Black' }] }],
          variantCombinations: [{ optionValues: ['Black'], skuId: 'bk', price: 50 }],
        },
      });

      const mock = createShopifyMock();

      // Make checkOfferExists return an existing product so pushV2Job takes the fixAndVerify path
      const fetchWithExisting = async (url, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch { /* */ }
        const q = String(parsed.query || '');
        if (q.includes('checkOfferExists')) {
          return {
            ok: true, status: 200,
            text: async () => JSON.stringify({ data: {
              products: { nodes: [{ id: 'gid://shopify/Product/555', handle: 'p', variants: { nodes: [] } }] },
            }}),
          };
        }
        return mock.fetchImpl(url, init);
      };

      await pushV2Job(db, jid, storeRow(), { mock: false, fetchImpl: fetchWithExisting, dataDir: dir });

      // The productSet input sent to Shopify must have the typed price
      const sentPrice = mock.state.setInput?.variants?.[0]?.price;
      assert.equal(sentPrice, typedPrice, `fixAndVerify should send typed price ${typedPrice}, got ${sentPrice}`);
    } finally {
      cleanup(db, dir);
      resetStoreQueues();
    }
  });
});

// ── Part 2: COGS requote covers all cost paths ────────────────────────────────

describe('Part 2 — COGS requote covers all cost paths', () => {
  let db;
  let dir;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r62-p2-'));
    db = openDatabase({ dataDir: dir });
  });

  after(() => {
    try { if (db) db.close(); } catch {}
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  function getStore() {
    return db.prepare('SELECT * FROM stores WHERE slug = ?').get('adler-house');
  }

  function insertReviewJob(payload, lane = 'ready') {
    const id = `job_p2_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, lane, payload_json, created_at, updated_at)
      VALUES (?, 'https://test.com', ?, 'adler-house', 'plugin', 'done', ?, ?, datetime('now'), datetime('now'))
    `).run(id, `key-${id}`, lane, JSON.stringify(payload));
    return id;
  }

  it('2a. cost_usd job is re-quoted to current COGS %', () => {
    const store = getStore();
    // cost_usd = $5 USD — should be converted to USD landed and re-quoted
    const jid = insertReviewJob({ cost_usd: 5, copy: { price: 50 } }); // old price, will be re-priced
    const result = requoteUnpushedJobs(db, 'adler-house');
    assert.ok(result.requoted >= 1, `expected at least 1 requoted job; got ${JSON.stringify(result)}`);
    // Check job was actually re-priced
    const row = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(jid);
    const payload = JSON.parse(row.payload_json);
    // Price should now be a charm price (not the old placeholder 50)
    assert.notEqual(payload.copy.price, 50, 'job with cost_usd should have been re-priced');
  });

  it('2b. job with price_manual=true is counted in skipped.manual', () => {
    const store = getStore();
    const landed = landedFromSupplier(50, store, {});
    const quote = quoteFromCogsV2(landed, store);
    insertReviewJob({ cost_cny: 50, price_manual: true, copy: { price: quote.price } });
    const result = requoteUnpushedJobs(db, 'adler-house');
    assert.ok(typeof result.skipped?.manual === 'number', 'skipped.manual should be a number');
    assert.ok(result.skipped.manual >= 1, `expected skipped.manual >= 1; got ${JSON.stringify(result.skipped)}`);
  });

  it('2c. job with no cost is counted in skipped.no_cost', () => {
    insertReviewJob({ copy: { price: 29.99 } }); // no cost field
    const result = requoteUnpushedJobs(db, 'adler-house');
    assert.ok(result.skipped.no_cost >= 1, `expected skipped.no_cost >= 1; got ${JSON.stringify(result.skipped)}`);
  });

  it('2d. requoteUnpushedJobs returns rich object with active_pct and launch', () => {
    const result = requoteUnpushedJobs(db, 'adler-house');
    assert.ok('requoted' in result, 'should have requoted count');
    assert.ok('skipped' in result, 'should have skipped breakdown');
    assert.ok('manual' in (result.skipped || {}), 'skipped should have manual');
    assert.ok('no_cost' in (result.skipped || {}), 'skipped should have no_cost');
    assert.ok('unchanged' in (result.skipped || {}), 'skipped should have unchanged');
    assert.ok('active_pct' in result, 'should have active_pct');
    assert.ok('launch' in result, 'should have launch flag');
  });

  it('2e. launch COGS % active is reported in result', () => {
    // Set launch COGS on the store
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    db.prepare('UPDATE stores SET launch_cogs_pct=40, launch_until=? WHERE slug=?').run(tomorrow, 'adler-house');
    const result = requoteUnpushedJobs(db, 'adler-house');
    assert.equal(result.launch, true, 'launch should be true when launch COGS is active');
    assert.equal(result.active_pct, 40, 'active_pct should be 40 (launch COGS)');
    // Clean up
    db.prepare("UPDATE stores SET launch_cogs_pct=NULL, launch_until='' WHERE slug=?").run('adler-house');
  });

  it('2f. variantCombinations price fallback: cheapest combo is used as CNY cost', () => {
    // No explicit cost_cny or cost_usd, but combos have prices (CNY from 1688)
    const jid = insertReviewJob({
      variantCombinations: [
        { optionValues: ['Black', 'S'], price: 45, stock: 10 },
        { optionValues: ['Black', 'M'], price: 50, stock: 10 },
      ],
      copy: { price: 999 }, // obviously wrong price — should be re-quoted
    });
    const result = requoteUnpushedJobs(db, 'adler-house');
    assert.ok(result.requoted >= 1, `expected requoted >= 1; got ${JSON.stringify(result)}`);
    const row = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(jid);
    const payload = JSON.parse(row.payload_json);
    assert.notEqual(payload.copy.price, 999, 'combo-price job should have been re-priced');
    // Should be a reasonable charm price (not 999)
    assert.ok(Number(payload.copy.price) < 200, `price ${payload.copy.price} should be realistic`);
  });

  it('2g. after requote, the Part 1 push price equals the new Review price', async () => {
    // Uses a fresh harness DB (has Shopify credentials)
    const { db: hdb, dir: hdir } = freshDb('moar-r62-p2g-');
    resetStoreQueues();
    try {
      // Set 31% COGS target
      hdb.prepare('UPDATE stores SET cogs_target_pct=31 WHERE slug=?').run('adler-house');

      const jid = 'r62_p2g_push_test';
      hdb.prepare(`
        INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
        VALUES (?, 'https://test.com', ?, 'adler-house', 'plugin', 'processed', 'ig1', 'ready', ?, datetime('now'), datetime('now'))
      `).run(jid, `key-${jid}`, JSON.stringify({
        spuCode: jid,
        cost_cny: 50,
        shopifyOptions: [{ name: 'Color', values: [{ value: 'Black' }] }],
        variantCombinations: [{ optionValues: ['Black'], skuId: 'bk', price: 50 }],
        copy: { title: 'P2G Shirt', price: 99.99, compare_tier: 'none', seo_title: 'P2G Shirt' },
      }));

      // Requote to 31%
      requoteUnpushedJobs(hdb, 'adler-house');

      // Get the new price from DB
      const updatedRow = hdb.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(jid);
      const updatedPayload = JSON.parse(updatedRow.payload_json);
      const reviewPrice = updatedPayload.copy?.price;
      assert.ok(reviewPrice && reviewPrice !== 99.99, `price should have been re-quoted from 99.99; got ${reviewPrice}`);

      // Push to Shopify and verify draft gets the review price
      const mock = createShopifyMock();
      await pushV2Job(hdb, jid, storeRow(), { mock: false, fetchImpl: mock.fetchImpl, dataDir: hdir });

      const pushedPrice = mock.state.setInput?.variants?.[0]?.price;
      assert.equal(String(pushedPrice), String(reviewPrice),
        `Shopify draft should get review price ${reviewPrice}, got ${pushedPrice}`);
    } finally {
      cleanup(hdb, hdir);
      resetStoreQueues();
    }
  });
});
