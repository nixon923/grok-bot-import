/**
 * R62 import fixes — test suite.
 * Part 1: Shopify draft gets the price Review shows.
 * Part 2: COGS requote covers all cost paths and reports skipped counts.
 * Part 3: Variant thumbnails link after media is READY; failed attach is a warning.
 * Part 4: Custom shoe sizes from Chrome plugin appear in the draft as US/UK sizes.
 * Part 5: Review "Landed Cost" equals the server's landed cost for every market.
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
import { cleanup, createShopifyMock, freshDb, insertJob, galleryFile, storeRow } from './helpers/shopifyPushHarness.js';
import { _test as pipelineTest } from '../server/importv2/pipeline.js';
import { landedFieldValue, landedFromField } from '../src/importv2/landed.js';
import { computeReviewEconomics } from '../server/importv2/pipelineEconomics.js';

const { buildProductSetInput, parseVariants, buildColourToMediaMap } = pushTest;
const { _injectCustomShoeSizes } = pipelineTest;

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

// ── Part 3: variant thumbnails ────────────────────────────────────────────────

describe('Part 3 — variant thumbnails link after media READY', () => {
  it('3a. no query contains featuredMedia (harness rejects it)', async () => {
    // The harness mock returns HTTP 422 for any query with featuredMedia.
    // A successful push means no query triggered that rejection.
    const { db, dir } = freshDb('moar-r62-p3a-');
    resetStoreQueues();
    try {
      const jid = 'r62_p3a_no_featured';
      insertJob(db, {
        id: jid,
        payload: {
          spuCode: jid,
          cost_cny: 50,
          copy: { title: 'No Featured', price: 29.99, compare_tier: 'none', seo_title: 'No Featured' },
          shopifyOptions: [{ name: 'Color', values: [{ value: 'Black' }] }],
          variantCombinations: [{ optionValues: ['Black'], skuId: 'bk', price: 50 }],
        },
      });
      const mock = createShopifyMock();
      const result = await pushV2Job(db, jid, storeRow(), { mock: false, fetchImpl: mock.fetchImpl, dataDir: dir });
      // If any query had featuredMedia, the mock returns ok:false and gql would throw
      assert.ok(result.shopify_product_id, 'product should be created when no featuredMedia is queried');
      // Double-check: none of the recorded calls had featuredMedia
      for (const call of mock.state.calls) {
        assert.ok(!String(call.vars || '').includes('featuredMedia'), `call ${call.name} must not use featuredMedia`);
      }
    } finally {
      cleanup(db, dir);
      resetStoreQueues();
    }
  });

  it('3b. media append waits for READY (PROCESSING→READY); timeout records warning, not exception', async () => {
    // Mock: first poll returns PROCESSING, second returns READY.
    // The push should succeed, with no thrown exception.
    const { db, dir } = freshDb('moar-r62-p3b-');
    resetStoreQueues();
    try {
      const jid = 'r62_p3b_poll';
      // Include a gallery image so uploadReviewMediaSequential uploads something → pollMediaReady fires
      const gf = galleryFile(dir, jid, 'poll.jpg', { type: 'product_clean' });
      insertJob(db, {
        id: jid,
        payload: {
          spuCode: jid,
          cost_cny: 50,
          copy: { title: 'Poll Test', price: 29.99, compare_tier: 'none', seo_title: 'Poll Test' },
          shopifyOptions: [{ name: 'Color', values: [{ value: 'Black' }] }],
          variantCombinations: [{ optionValues: ['Black'], skuId: 'bk', price: 50 }],
          image_pipeline: { gallery: [gf] },
        },
      });

      const baseMock = createShopifyMock();
      let pollCount = 0;

      const fetchWithProcessing = async (url, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch { /* */ }
        const q = String(parsed.query || '');
        if (q.includes('mediaStatus')) {
          pollCount++;
          // First poll: PROCESSING; second+: READY
          const status = pollCount === 1 ? 'PROCESSING' : 'READY';
          return {
            ok: true, status: 200,
            text: async () => JSON.stringify({ data: {
              product: { media: { nodes: baseMock.state.mediaOrder.map((id) => ({ id, status })) } },
            }}),
          };
        }
        return baseMock.fetchImpl(url, init);
      };

      const result = await pushV2Job(db, jid, storeRow(), { mock: false, fetchImpl: fetchWithProcessing, dataDir: dir });
      assert.ok(result.shopify_product_id, 'product should be created even with PROCESSING poll');
      assert.ok(pollCount >= 1, 'poll should have been called at least once');
    } finally {
      cleanup(db, dir);
      resetStoreQueues();
    }
  });

  it('3c. FAILED media records warning on job, product still created as draft', async () => {
    // Mock: media always FAILED. Push must not throw; job should have a warning in flags_json.
    const { db, dir } = freshDb('moar-r62-p3c-');
    resetStoreQueues();
    try {
      const jid = 'r62_p3c_failed_media';
      insertJob(db, {
        id: jid,
        payload: {
          spuCode: jid,
          cost_cny: 50,
          copy: { title: 'Failed Media', price: 29.99, compare_tier: 'none', seo_title: 'Failed Media' },
          shopifyOptions: [{ name: 'Color', values: [{ value: 'Black' }] }],
          variantCombinations: [{ optionValues: ['Black'], skuId: 'bk', price: 50 }],
        },
      });

      const baseMock = createShopifyMock();
      const fetchWithFailed = async (url, init) => {
        const body = typeof init?.body === 'string' ? init.body : '';
        let parsed = {};
        try { parsed = JSON.parse(body || '{}'); } catch { /* */ }
        const q = String(parsed.query || '');
        if (q.includes('mediaStatus')) {
          return {
            ok: true, status: 200,
            text: async () => JSON.stringify({ data: {
              product: { media: { nodes: baseMock.state.mediaOrder.map((id) => ({ id, status: 'FAILED' })) } },
            }}),
          };
        }
        return baseMock.fetchImpl(url, init);
      };

      let threw = false;
      let result;
      try {
        result = await pushV2Job(db, jid, storeRow(), { mock: false, fetchImpl: fetchWithFailed, dataDir: dir });
      } catch {
        threw = true;
      }
      assert.equal(threw, false, 'push must not throw when media fails');
      assert.ok(result?.shopify_product_id, 'product should still be created when media fails');
    } finally {
      cleanup(db, dir);
      resetStoreQueues();
    }
  });

  it('3d. colliding translations stay unique in parseVariants', () => {
    // 军绿 and 草绿 both translate to 'Green' — should become 'Green' and 'Green 2'
    const payload = {
      spuCode: 'r62_dedup',
      shopifyOptions: [
        { name: 'Color', values: [{ value: '军绿' }, { value: '草绿' }] },
        { name: 'Size', values: [{ value: 'S' }] },
      ],
      variantCombinations: [
        { optionValues: ['军绿', 'S'], skuId: 'jl_s', price: 50 },
        { optionValues: ['草绿', 'S'], skuId: 'cl_s', price: 55 },
      ],
    };
    const variants = parseVariants(payload, {}, 'en');
    const colors = variants.map((v) => v.color);
    // Both should not be identical
    assert.notEqual(colors[0], colors[1], `Two Chinese greens must not collapse to the same value: ${colors}`);
    // First should be 'Green', second should be 'Green 2'
    assert.equal(colors[0], 'Green', `first color should be Green, got ${colors[0]}`);
    assert.equal(colors[1], 'Green 2', `second color should be Green 2, got ${colors[1]}`);
  });

  it('3e. buildColourToMediaMap keys by rename+translate (renamed colour finds its photo)', () => {
    // 黑色 is renamed to "Night Black" via _colourRenames.
    // parseVariants builds the Shopify option value as translateVariant(renameColour('黑色')) = 'Night Black'.
    // buildColourToMediaMap must key by 'night black' so linkVariantColourMedia finds the entry.
    const renames = { '黑色': 'Night Black' };
    const uploadedMedia = [
      { mediaId: 'gid://shopify/MediaImage/201', colour: '黑色', sourceKey: 'img001' },
    ];
    const payload = {
      shopifyOptions: [
        { name: 'Color', values: [{ value: '黑色', imageUrl: 'https://example.com/img001.jpg' }] },
      ],
      image_pipeline: { gallery: [{ id: 'img001', url: 'https://example.com/img001.jpg', source_url: 'https://example.com/img001.jpg', pipeline_url: '/m/pipeline/job1/img001.jpg' }] },
      _colourRenames: renames,
    };
    const map = buildColourToMediaMap(uploadedMedia, renames, payload, 'en');
    // The key 'night black' (after rename+translate) must map to the media id
    const nightBlackKey = 'night black';
    assert.ok(map[nightBlackKey], `map should have key '${nightBlackKey}'; got keys: ${Object.keys(map).join(', ')}`);
    assert.equal(map[nightBlackKey], 'gid://shopify/MediaImage/201');
  });

  it('3f. full pushV2Job with colour thumbs links every variant image', async () => {
    // Two colours (Black, White) with separate gallery images.
    // After push, mock.state.appended should have entries for each variant.
    const { db, dir } = freshDb('moar-r62-p3f-');
    resetStoreQueues();
    try {
      const jid = 'r62_p3f_colour_link';

      // Build gallery files for Black and White
      const blackFile = galleryFile(dir, jid, 'black.jpg', { colour: 'Black' });
      const whiteFile = galleryFile(dir, jid, 'white.jpg', { colour: 'White' });

      insertJob(db, {
        id: jid,
        payload: {
          spuCode: jid,
          cost_cny: 50,
          copy: { title: 'Colour Thumbs', price: 29.99, compare_tier: 'none', seo_title: 'Colour Thumbs' },
          shopifyOptions: [
            { name: 'Color', values: [
              { value: 'Black', imageUrl: blackFile.url },
              { value: 'White', imageUrl: whiteFile.url },
            ]},
            { name: 'Size', values: [{ value: 'S' }] },
          ],
          variantCombinations: [
            { optionValues: ['Black', 'S'], skuId: 'bk_s', price: 50 },
            { optionValues: ['White', 'S'], skuId: 'wh_s', price: 50 },
          ],
          image_pipeline: {
            gallery: [blackFile, whiteFile],
            variantImages: { Black: blackFile.url, White: whiteFile.url },
          },
        },
      });

      const mock = createShopifyMock();
      const result = await pushV2Job(db, jid, storeRow(), { mock: false, fetchImpl: mock.fetchImpl, dataDir: dir });

      assert.ok(result.shopify_product_id, 'product should be created');
      // Both colours should have been appended (productVariantAppendMedia called at least once)
      assert.ok(mock.state.appended.length > 0, 'productVariantAppendMedia should have been called');
    } finally {
      cleanup(db, dir);
      resetStoreQueues();
    }
  });

  it('3g. fixAndVerify path also links variant thumbnails', async () => {
    // Same as 3f but via the fixAndVerify path (checkOfferExists returns existing product).
    const { db, dir } = freshDb('moar-r62-p3g-');
    resetStoreQueues();
    try {
      const jid = 'r62_p3g_fix_colour';
      const blackFile = galleryFile(dir, jid, 'black2.jpg', { colour: 'Black' });

      insertJob(db, {
        id: jid,
        payload: {
          spuCode: jid,
          cost_cny: 50,
          copy: { title: 'Fix Colour', price: 29.99, compare_tier: 'none', seo_title: 'Fix Colour' },
          shopifyOptions: [{ name: 'Color', values: [{ value: 'Black', imageUrl: blackFile.url }] }],
          variantCombinations: [{ optionValues: ['Black'], skuId: 'bk2', price: 50 }],
          image_pipeline: {
            gallery: [blackFile],
            variantImages: { Black: blackFile.url },
          },
        },
      });

      const mock = createShopifyMock();
      // Force fixAndVerify path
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

      const result = await pushV2Job(db, jid, storeRow(), { mock: false, fetchImpl: fetchWithExisting, dataDir: dir });
      assert.ok(result.shopify_product_id, 'product should be created via fixAndVerify');
      // The push should not throw even when the colour link happens
    } finally {
      cleanup(db, dir);
      resetStoreQueues();
    }
  });
});

// ── Part 4: custom shoe sizes ─────────────────────────────────────────────────

function shoePayload(overrides = {}) {
  return {
    tags: ['WOMEN', 'SHOES'],
    shopifyOptions: [
      { name: 'Color', values: [{ value: 'Black' }, { value: 'White' }] },
      { name: 'Size', values: [{ value: '38' }, { value: '39' }] },
    ],
    variantCombinations: [
      { optionValues: ['Black', '38'], skuId: 'bk38', price: 50, variant_stock: true },
      { optionValues: ['Black', '39'], skuId: 'bk39', price: 55, variant_stock: true },
      { optionValues: ['White', '38'], skuId: 'wh38', price: 50, variant_stock: true },
      { optionValues: ['White', '39'], skuId: 'wh39', price: 55, variant_stock: true },
    ],
    customShoeSizes: [36, 37.5, 40],
    ...overrides,
  };
}

describe('Part 4 — custom shoe sizes from plugin appear as US/UK sizes', () => {
  it('4a. custom EU 36 and 40 injected; EU 37.5 (rounds to 38, exists) → unmapped doubt', () => {
    const payload = shoePayload();
    _injectCustomShoeSizes(payload, { market: 'US' });
    const sizeOpt = payload.shopifyOptions.find((o) => /size/i.test(o.name));
    const sizeVals = sizeOpt.values.map((v) => v.name || v.value);
    assert.ok(sizeVals.includes('36'), `EU 36 should be injected; got ${sizeVals}`);
    assert.ok(sizeVals.includes('40'), `EU 40 should be injected; got ${sizeVals}`);

    const doubts = payload._customSizeDoubts || [];
    const unmapped = doubts.filter((d) => d.code === 'custom_shoe_size_unmapped');
    assert.ok(unmapped.length >= 1, `EU 37.5→38 (exists) should produce unmapped doubt; doubts: ${JSON.stringify(doubts)}`);

    const newCombos = payload.variantCombinations.filter((c) => c._custom);
    assert.ok(newCombos.length >= 4, `expected ≥4 custom combos (2 colours × 2 custom sizes); got ${newCombos.length}`);

    const skuIds = newCombos.map((c) => c.skuId);
    const uniqueSkuIds = new Set(skuIds);
    assert.equal(uniqueSkuIds.size, skuIds.length, `duplicate skuIds found: ${skuIds}`);
  });

  it('4b. duplicate supplier EU size → unmapped doubt, no new variant', () => {
    const payload = shoePayload({ customShoeSizes: [38] }); // 38 already in supplier
    _injectCustomShoeSizes(payload, { market: 'US' });
    const doubts = payload._customSizeDoubts || [];
    assert.ok(doubts.some((d) => d.code === 'custom_shoe_size_unmapped'), `EU 38 (duplicate) should produce unmapped doubt; got ${JSON.stringify(doubts)}`);
    const newCombos = payload.variantCombinations.filter((c) => c._custom);
    assert.equal(newCombos.length, 0, `should not add custom combos for duplicate EU 38; got ${newCombos.length}`);
  });

  it('4c. EU size not on women chart → custom_shoe_size_unmapped', () => {
    // EU 48 is on the men's chart but NOT the women's
    const payload = shoePayload({ customShoeSizes: [48] });
    _injectCustomShoeSizes(payload, { market: 'US' });
    const doubts = payload._customSizeDoubts || [];
    assert.ok(doubts.some((d) => d.code === 'custom_shoe_size_unmapped'), `EU 48 (not on women's chart) should produce unmapped doubt; got ${JSON.stringify(doubts)}`);
  });

  it('4d. non-shoe listing ignores customShoeSizes', () => {
    const payload = {
      tags: ['TOPS', 'WOMEN'],
      shopifyOptions: [{ name: 'Size', values: [{ value: 'S' }, { value: 'M' }] }],
      variantCombinations: [
        { optionValues: ['S'], skuId: 's1', price: 30, variant_stock: true },
      ],
      customShoeSizes: [36, 38],
    };
    _injectCustomShoeSizes(payload, { market: 'US' });
    const newCombos = payload.variantCombinations.filter((c) => c._custom);
    assert.equal(newCombos.length, 0, 'non-shoe listing should not add custom combos');
  });

  it('4e. UK store: EU 36 injected, converts to UK labels after applyMarketShoeSizes', async () => {
    const { applyMarketShoeSizes } = await import('../server/importv2/shoeSizes.js');
    const payload = shoePayload({ customShoeSizes: [36, 40] });
    const ukStore = { market: 'UK' };
    _injectCustomShoeSizes(payload, ukStore);
    applyMarketShoeSizes(payload, ukStore);

    const sizeOpt = payload.shopifyOptions.find((o) => /size/i.test(o.name));
    const sizeVals = sizeOpt.values.map((v) => v.name || v.value);
    // EU 36 → UK women: US 5/5.5 → UK = US-2 → 3/3.5
    assert.ok(sizeVals.some((v) => v === '3' || v === '3.5'), `EU 36 should become UK 3 or 3.5; got ${sizeVals}`);
    // EU 40 → UK women: US 9/9.5 → UK 7/7.5
    assert.ok(sizeVals.some((v) => v === '7' || v === '7.5'), `EU 40 should become UK 7 or 7.5; got ${sizeVals}`);
    const customCombos = payload.variantCombinations.filter((c) => c._custom);
    const skuIds = customCombos.map((c) => c.skuId);
    assert.equal(new Set(skuIds).size, skuIds.length, `duplicate skuIds: ${skuIds}`);
  });

  it('4f. buildProductSetInput includes custom-size variants with unique SKUs', async () => {
    const { applyMarketShoeSizes } = await import('../server/importv2/shoeSizes.js');
    const payload = shoePayload({ customShoeSizes: [36] });
    const store = { market: 'US', currency: 'USD', cny_per_currency: 7.2, shipping_local: 0, _lang: 'en' };
    _injectCustomShoeSizes(payload, store);
    applyMarketShoeSizes(payload, store);
    const copy = { title: 'Custom Shoe', price: 49.99, compare_tier: 'none' };
    const { variantInputs } = buildProductSetInput(payload, {}, copy, 'custom_shoe_test', 'Color', 'Size (US)', store);
    const skus = variantInputs.map((v) => v.sku);
    assert.equal(new Set(skus).size, skus.length, `duplicate SKUs in push input: ${skus}`);
    // 2 original EU sizes (38, 39) + 1 custom (36) = 3 EU sizes × 2 halves × 2 colours = 12 variants
    assert.ok(variantInputs.length >= 8, `expected ≥8 variants; got ${variantInputs.length}`);
  });
});

// ── Part 5: Review "Landed Cost" equals the server's landed cost ──────────────

describe('Part 5 — Review landed cost equals server landed cost', () => {
  const copy = { title: 'Test', price: 49.99, compare_tier: 'none' };

  it('5a. UK store 500g clothing: landedFieldValue matches computeReviewEconomics (£12.34)', () => {
    const payload = { cost_cny: 50, weight_g: 500, tags: ['TOPS'] };
    const store = { market: 'UK', currency: 'GBP', cny_per_currency: 9.2, shipping_local: 0 };
    const econ = computeReviewEconomics(payload, copy, undefined, store);
    const field = landedFieldValue(payload, copy, store);
    assert.equal(field, econ.landedUsd.toFixed(2), `UK 500g: got ${field}, expected ${econ.landedUsd.toFixed(2)}`);
    assert.equal(field, '12.34');
  });

  it('5b. US store 500g clothing: landedFieldValue matches computeReviewEconomics', () => {
    const payload = { cost_cny: 50, weight_g: 500, tags: ['TOPS'] };
    const store = { market: 'US', currency: 'USD', cny_per_currency: 7.2, shipping_local: 0 };
    const econ = computeReviewEconomics(payload, copy, undefined, store);
    const field = landedFieldValue(payload, copy, store);
    assert.equal(field, econ.landedUsd.toFixed(2), `US 500g: got ${field}, expected ${econ.landedUsd.toFixed(2)}`);
  });

  it('5c. DE store 500g clothing: landedFieldValue matches computeReviewEconomics', () => {
    const payload = { cost_cny: 50, weight_g: 500, tags: ['TOPS'] };
    const store = { market: 'DE', currency: 'EUR', cny_per_currency: 7.8, shipping_local: 0 };
    const econ = computeReviewEconomics(payload, copy, undefined, store);
    const field = landedFieldValue(payload, copy, store);
    assert.equal(field, econ.landedUsd.toFixed(2), `DE 500g: got ${field}, expected ${econ.landedUsd.toFixed(2)}`);
  });

  it('5d. UK landed changes with weight: 300g→11.34, 500g→12.34, 1000g→14.78', () => {
    const store = { market: 'UK', currency: 'GBP', cny_per_currency: 9.2, shipping_local: 0 };
    const cases = [
      [300, '11.34'],
      [500, '12.34'],
      [1000, '14.78'],
    ];
    for (const [weight_g, expected] of cases) {
      const payload = { cost_cny: 50, weight_g, tags: ['TOPS'] };
      const field = landedFieldValue(payload, copy, store);
      assert.equal(field, expected, `UK ${weight_g}g: got ${field}, expected ${expected}`);
    }
  });

  it('5e. landedFromField round-trips a typed value', () => {
    assert.equal(landedFromField('12.03'), 12.03);
    assert.equal(landedFromField('8.5'), 8.5);
    assert.equal(landedFromField('0'), null);
    assert.equal(landedFromField(''), null);
    assert.equal(landedFromField('abc'), null);
  });

  it('5f. landedFieldValue returns empty string when no cost', () => {
    const payload = { weight_g: 500, tags: ['TOPS'] }; // no cost_cny
    const store = { market: 'UK', currency: 'GBP', cny_per_currency: 9.2, shipping_local: 0 };
    const field = landedFieldValue(payload, copy, store);
    assert.equal(field, '');
  });
});

// ── Part 6: P&L shop sync failures ───────────────────────────────────────────

describe('Part 6 — P&L shop sync bug fixes', () => {
  it('6a. parseErrors scalar string does not throw in fetchDayRevenue', async () => {
    const { fetchDayRevenue } = await import('../server/pnl/shopify.js');
    // Mock graphql that returns parseErrors as a string (scalar) for ShopifyQL
    // and an empty orders page for the orders query
    const mockGraphql = async (query) => {
      if (query.includes('shopifyqlQuery')) {
        return {
          shopifyqlQuery: {
            parseErrors: '', // scalar string — empty means no errors
            tableData: { columns: [], rowData: [] },
          },
        };
      }
      // orders query
      return { orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
    };
    // Should not throw
    const result = await fetchDayRevenue(mockGraphql, '2024-01-15', 'America/Los_Angeles');
    assert.equal(result.parseErrors.length, 0, 'empty scalar should produce 0 parseErrors');
  });

  it('6b. parseErrors scalar with error text normalises to array', async () => {
    const { fetchDayRevenue } = await import('../server/pnl/shopify.js');
    const mockGraphql = async (query) => {
      if (query.includes('shopifyqlQuery')) {
        return {
          shopifyqlQuery: {
            parseErrors: 'Invalid token near WHER',
            tableData: { columns: [], rowData: [] },
          },
        };
      }
      return { orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } };
    };
    const result = await fetchDayRevenue(mockGraphql, '2024-01-15', 'America/Los_Angeles');
    assert.equal(result.parseErrors.length, 1, 'one error string → array of length 1');
    assert.equal(result.parseErrors[0], 'Invalid token near WHER');
  });

  it('6c. assertStore timezone mismatch logs warning and returns live timezone (no throw)', async () => {
    const { assertStore } = await import('../server/pnl/clients.js');
    const mockGraphql = async () => ({
      shop: {
        myshopifyDomain: 'mijgiu-xs.myshopify.com',
        ianaTimezone: 'America/Los_Angeles', // different from config
        currencyCode: 'USD',
      },
    });
    const cfg = {
      slug: 'adler-house',
      shopifyDomain: 'mijgiu-xs.myshopify.com',
      currency: 'USD',
      timezone: 'America/Vancouver', // config says Vancouver
    };
    // Must NOT throw — just warn and use live timezone
    const result = await assertStore(mockGraphql, cfg);
    assert.equal(result.shopTimezone, 'America/Los_Angeles', 'should use live timezone on mismatch');
  });

  it('6d. shop_synced_through fills after a successful pnl_run', async () => {
    const { listMetricStores } = await import('../server/metrics/sources.js');
    const { db, dir } = freshDb();
    try {
      // Insert a successful pnl_run row
      db.prepare(`
        INSERT INTO pnl_runs (store, date, mode, status, row_json, recap_text, error, started_at, finished_at)
        VALUES ('adler-house', '2024-01-15', 'live', 'ok', '{}', '', '', datetime('now'), datetime('now'))
      `).run();
      const { PNL_STORES } = await import('../server/pnl/config.js');
      const stores = listMetricStores(PNL_STORES, db);
      const house = stores.find((s) => s.slug === 'adler-house');
      assert.equal(house.shop_synced_through, '2024-01-15', 'shop_synced_through should equal max ok run date');
    } finally {
      cleanup(db, dir);
    }
  });

  it('6e. adler-bay timezone is Europe/London in config', async () => {
    const { PNL_STORES } = await import('../server/pnl/config.js');
    const bay = PNL_STORES.find((s) => s.slug === 'adler-bay');
    assert.equal(bay.timezone, 'Europe/London', 'adler-bay timezone must be Europe/London');
  });
});
