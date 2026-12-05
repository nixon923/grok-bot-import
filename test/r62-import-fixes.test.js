/**
 * R62 import fixes — test suite.
 * Part 1: Shopify draft gets the price Review shows.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pushV2Job, resetStoreQueues, _test as pushTest } from '../server/importv2/shopifyPush.js';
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
