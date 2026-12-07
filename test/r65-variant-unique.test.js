/**
 * R65 — variant dedup: unique (colour, size) pairs before productSet.
 *
 * Part 1: Harness mock rejects duplicate option-value pairs.
 * Part 2: Fallback path — two source colours translating to "Green" → "Green" + "Green 2".
 * Part 3: Combos path — identical duplicate rows → deduped + warning recorded.
 * Part 4: Single-colour product with duplicate sizes → deduped.
 * Part 5: Renamed "Green 2" still gets its colour image linked via buildColourToMediaMap.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanup,
  createShopifyMock,
  freshDb,
  insertJob,
  storeRow,
} from './helpers/shopifyPushHarness.js';
import { pushV2Job, resetStoreQueues, _test as pushTest } from '../server/importv2/shopifyPush.js';

const { buildProductSetInput, buildColourToMediaMap } = pushTest;

// ── Helpers ──────────────────────────────────────────────────────────────────

function usStore(overrides = {}) {
  return {
    market: 'US', currency: 'USD', cny_per_currency: 7.2,
    shipping_local: 0, duty_pct: 0, vat_pct: 0, _lang: 'en',
    ...overrides,
  };
}

function baseCopy(overrides = {}) {
  return { title: 'Test Product', price: 39.99, sale_price: 39.99, compare_tier: 'none', ...overrides };
}

/** Six-size payload shaped like ij_324d61695eec: doubled Green rows per size. */
function doubledGreenPayload() {
  const sizes = ['S', 'M', 'L', 'XL', '2XL', '3XL'];
  const combos = [];
  for (const size of sizes) {
    combos.push({ optionValues: ['绿色', size], skuId: `g1-${size}`, price: 50 });
  }
  for (const size of sizes) {
    // Second set — same raw colour "绿色", same sizes → identical rows
    combos.push({ optionValues: ['绿色', size], skuId: `g2-${size}`, price: 55 });
  }
  return {
    spuCode: 'r65test001',
    shopifyOptions: [
      { name: 'Color', values: [{ value: '绿色' }] },
      { name: 'Size', values: sizes.map((s) => ({ value: s })) },
    ],
    variantCombinations: combos,
    cost_cny: 50,
  };
}

// ── Part 1: Harness mock rejects duplicates ───────────────────────────────────

describe('Part 1 — harness rejects duplicate option-value pairs', () => {
  it('1a. mock productSet returns userError for duplicate variant', async () => {
    const { fetchImpl, state } = createShopifyMock();
    // Simulate a raw productSet call that the harness intercepts
    const duplicateInput = {
      title: 'Test',
      status: 'DRAFT',
      variants: [
        { price: '39.99', sku: 'sku-1', optionValues: [{ optionName: 'Color', name: 'Green' }, { optionName: 'Size', name: 'S' }] },
        { price: '39.99', sku: 'sku-2', optionValues: [{ optionName: 'Color', name: 'Green' }, { optionName: 'Size', name: 'S' }] },
      ],
    };
    const body = JSON.stringify({
      query: 'mutation productSet($input: ProductSetInput!, $synchronous: Boolean!) { productSet(synchronous: $synchronous, input: $input) { product { id } userErrors { field message } } }',
      variables: { synchronous: true, input: duplicateInput },
    });
    const resp = await fetchImpl('https://adler-house.myshopify.com/admin/api/2025-01/graphql.json', {
      method: 'POST',
      body,
      headers: {},
    });
    const json = JSON.parse(await resp.text());
    assert.ok(json.data?.productSet?.userErrors?.length > 0, 'should return userErrors for duplicate variant');
    assert.ok(json.data?.productSet?.userErrors[0]?.message.includes('already exists'), 'error should say already exists');
    assert.equal(json.data?.productSet?.product, null, 'product should be null on error');
    void state;
  });
});

// ── Part 2: Fallback path — two colours translating to "Green" ────────────────

describe('Part 2 — fallback path: two source colours → Green + Green 2', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb('r65-p2-')));
  after(() => cleanup(db, dir));

  it('2a. buildProductSetInput renames collision to "Green 2"', () => {
    // 绿色 → "Green", 草绿 → also "Green" (from CN_COLOUR)
    const payload = {
      spuCode: 'r65p2a',
      variants: [
        { color: '绿色', size: 'S', sku_id: 'g1s' },
        { color: '绿色', size: 'M', sku_id: 'g1m' },
        { color: '草绿', size: 'S', sku_id: 'g2s' },
        { color: '草绿', size: 'M', sku_id: 'g2m' },
      ],
      cost_cny: 40,
    };
    const { variantInputs } = buildProductSetInput(payload, {}, baseCopy(), 'r65p2a', 'Color', 'Size', usStore());
    const colours = [...new Set(variantInputs.map((v) => {
      const co = v.optionValues?.find((o) => o.optionName === 'Color');
      return co?.name;
    }).filter(Boolean))];
    assert.ok(colours.includes('Green'), 'should have Green');
    assert.ok(colours.includes('Green 2'), 'should have Green 2');
    assert.equal(colours.length, 2, 'exactly two distinct colours');
    assert.equal(variantInputs.length, 4, 'all 4 variants kept after rename');
  });

  it('2b. full push succeeds — no duplicate option-value error from mock', async () => {
    resetStoreQueues();
    const { fetchImpl } = createShopifyMock();
    const jobId = 'r65-p2b-job';
    insertJob(db, {
      id: jobId,
      storeSlug: 'adler-house',
      payload: {
        spuCode: 'r65p2b',
        variants: [
          { color: '绿色', size: 'S', sku_id: 'g1s' },
          { color: '绿色', size: 'M', sku_id: 'g1m' },
          { color: '草绿', size: 'S', sku_id: 'g2s' },
          { color: '草绿', size: 'M', sku_id: 'g2m' },
        ],
        cost_cny: 40,
        copy: { title: 'Green Jacket', price: 39.99, sale_price: 39.99, compare_tier: 'none' },
      },
    });
    const store = { ...storeRow(), market: 'US', currency: 'USD', cny_per_currency: 7.2, shipping_local: 0, duty_pct: 0, vat_pct: 0 };
    const result = await pushV2Job(db, jobId, store, { fetchImpl });
    assert.ok(result?.productId || result?.ok || result?.lane !== 'failed', 'push should not fail with duplicate error');
    // Verify the job is not in failed lane
    const job = db.prepare('SELECT lane, shopify_push_error FROM intake_jobs WHERE id=?').get(jobId);
    assert.notEqual(job?.lane, 'failed', `lane should not be failed; error: ${job?.shopify_push_error}`);
  });
});

// ── Part 3: Combos path — identical duplicate rows ────────────────────────────

describe('Part 3 — combos path: identical duplicates deduped with warning', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb('r65-p3-')));
  after(() => cleanup(db, dir));

  it('3a. buildProductSetInput drops identical (colour, size) rows', () => {
    const payload = doubledGreenPayload();
    const { variantInputs } = buildProductSetInput(payload, {}, baseCopy(), 'r65p3a', 'Color', 'Size', usStore());
    // 6 sizes × 1 colour = 6 unique variants (duplicates dropped)
    assert.equal(variantInputs.length, 6, `expected 6 unique variants, got ${variantInputs.length}`);
    // All have distinct (colour, size) keys
    const keys = new Set(variantInputs.map((v) => {
      const co = v.optionValues?.find((o) => o.optionName === 'Color')?.name || '';
      const sz = v.optionValues?.find((o) => o.optionName === 'Size')?.name || '';
      return `${co}|${sz}`;
    }));
    assert.equal(keys.size, 6, 'all (colour, size) pairs are unique');
  });

  it('3b. push succeeds for doubled-green job (shaped like ij_324d61695eec)', async () => {
    resetStoreQueues();
    const { fetchImpl } = createShopifyMock();
    const jobId = 'r65-p3b-job';
    const payload = {
      ...doubledGreenPayload(),
      copy: { title: 'Green Jacket', price: 39.99, sale_price: 39.99, compare_tier: 'none' },
    };
    insertJob(db, { id: jobId, storeSlug: 'adler-house', payload });
    const store = { ...storeRow(), market: 'US', currency: 'USD', cny_per_currency: 7.2, shipping_local: 0, duty_pct: 0, vat_pct: 0 };
    await pushV2Job(db, jobId, store, { fetchImpl });
    const job = db.prepare('SELECT lane, shopify_push_error FROM intake_jobs WHERE id=?').get(jobId);
    assert.notEqual(job?.lane, 'failed', `lane should not be failed; error: ${job?.shopify_push_error}`);
  });

  it('3c. dropped duplicate rows are recorded as push warnings', () => {
    const { db: warnDb, dir: warnDir } = freshDb('r65-p3c-');
    try {
      const jobId = 'r65-p3c-warn';
      warnDb.prepare(`
        INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
        VALUES (?, 'https://example.com', ?, 'adler-house', 'plugin', 'processed', 'ig_test', 'ready', '{}', datetime('now'), datetime('now'))
      `).run(jobId, `offer:r65p3c:adler-house`);

      const payload = doubledGreenPayload();
      buildProductSetInput(payload, {}, baseCopy(), 'r65p3c', 'Color', 'Size', usStore(), { db: warnDb, jobId });

      const row = warnDb.prepare('SELECT flags_json FROM intake_jobs WHERE id=?').get(jobId);
      const flags = JSON.parse(row?.flags_json || '[]');
      const warnings = flags.filter((f) => f.code === 'shopify_warning');
      assert.ok(warnings.length >= 6, `expected at least 6 drop warnings (one per duplicate size), got ${warnings.length}`);
      assert.ok(warnings.some((w) => w.message.includes('Dropped duplicate variant')), 'warning should mention "Dropped duplicate variant"');
    } finally {
      cleanup(warnDb, warnDir);
    }
  });
});

// ── Part 4: Single-colour product with duplicate sizes ────────────────────────

describe('Part 4 — single-colour product: duplicate sizes deduped', () => {
  it('4a. duplicate sizes in fallback variants are deduped', () => {
    const payload = {
      spuCode: 'r65p4a',
      variants: [
        { color: 'Red', size: 'S', sku_id: '1' },
        { color: 'Red', size: 'M', sku_id: '2' },
        { color: 'Red', size: 'S', sku_id: '3' }, // duplicate S
        { color: 'Red', size: 'L', sku_id: '4' },
      ],
      cost_cny: 40,
    };
    const { variantInputs } = buildProductSetInput(payload, {}, baseCopy(), 'r65p4a', 'Color', 'Size', usStore());
    const sizes = variantInputs.map((v) => v.optionValues?.find((o) => o.optionName === 'Size')?.name).filter(Boolean);
    assert.equal(sizes.length, new Set(sizes).size, 'all sizes should be unique after dedup');
    assert.equal(sizes.length, 3, 'S, M, L (duplicate S dropped)');
  });

  it('4b. combos path with duplicate sizes deduped', () => {
    const payload = {
      spuCode: 'r65p4b',
      shopifyOptions: [
        { name: 'Color', values: [{ value: 'Blue' }] },
        { name: 'Size', values: [{ value: 'S' }, { value: 'M' }, { value: 'L' }] },
      ],
      variantCombinations: [
        { optionValues: ['Blue', 'S'], skuId: 's1', price: 40 },
        { optionValues: ['Blue', 'M'], skuId: 's2', price: 40 },
        { optionValues: ['Blue', 'S'], skuId: 's3', price: 40 }, // duplicate
        { optionValues: ['Blue', 'L'], skuId: 's4', price: 40 },
      ],
      cost_cny: 40,
    };
    const { variantInputs } = buildProductSetInput(payload, {}, baseCopy(), 'r65p4b', 'Color', 'Size', usStore());
    const sizes = variantInputs
      .map((v) => v.optionValues?.find((o) => o.optionName === 'Size')?.name)
      .filter(Boolean);
    assert.equal(new Set(sizes).size, sizes.length, 'no duplicate sizes');
    assert.equal(sizes.length, 3, 'S, M, L (duplicate S dropped)');
  });
});

// ── Part 5: Renamed "Green 2" gets its colour image linked ───────────────────

describe('Part 5 — renamed colour image linking', () => {
  it('5a. _colourRenames updated so buildColourToMediaMap maps "Green 2" → mediaId', () => {
    // Two combos: rawColor "绿色" → "Green", rawColor "草绿" → would be "Green" but
    // combos pre-pass assigns "Green 2". buildProductSetInput pre-sweep must set
    // _colourRenames["草绿"] = "Green 2" so buildColourToMediaMap finds the photo.
    const sizes = ['S', 'M', 'L'];
    const combos = [
      ...sizes.map((s) => ({ optionValues: ['绿色', s], skuId: `g1-${s}`, price: 50, imageUrl: 'https://cdn.example.com/green1.jpg' })),
      ...sizes.map((s) => ({ optionValues: ['草绿', s], skuId: `g2-${s}`, price: 50, imageUrl: 'https://cdn.example.com/green2.jpg' })),
    ];
    const payload = {
      spuCode: 'r65p5a',
      shopifyOptions: [
        {
          name: 'Color',
          values: [
            { value: '绿色', imageUrl: 'https://cdn.example.com/green1.jpg' },
            { value: '草绿', imageUrl: 'https://cdn.example.com/green2.jpg' },
          ],
        },
        { name: 'Size', values: sizes.map((s) => ({ value: s })) },
      ],
      variantCombinations: combos,
      cost_cny: 50,
    };

    buildProductSetInput(payload, {}, baseCopy(), 'r65p5a', 'Color', 'Size', usStore());

    // After buildProductSetInput, _colourRenames["草绿"] should be "Green 2"
    // (set either by combos pre-pass sync or by pass 1 rename)
    assert.ok(
      payload._colourRenames?.['草绿'] === 'Green 2',
      `expected _colourRenames["草绿"] = "Green 2", got ${payload._colourRenames?.['草绿']}`,
    );
  });

  it('5b. buildColourToMediaMap maps normKey("Green 2") to the right mediaId', () => {
    // Simulate the state after buildProductSetInput updated _colourRenames.
    // sourceKey(url) strips "https://" and lowercases, e.g. "cdn.example.com/green1.jpg"
    const payload = {
      spuCode: 'r65p5b',
      shopifyOptions: [
        {
          name: 'Color',
          values: [
            { value: '绿色', imageUrl: 'https://cdn.example.com/green1.jpg' },
            { value: '草绿', imageUrl: 'https://cdn.example.com/green2.jpg' },
          ],
        },
      ],
      _colourRenames: { '草绿': 'Green 2' },
    };

    // uploadedMedia sourceKey must match sourceKey(imageUrl) = "cdn.example.com/green*.jpg"
    const uploadedMedia = [
      { mediaId: 'gid://shopify/MediaImage/101', colour: '绿色', sourceKey: 'cdn.example.com/green1.jpg' },
      { mediaId: 'gid://shopify/MediaImage/102', colour: '草绿', sourceKey: 'cdn.example.com/green2.jpg' },
    ];

    const map = buildColourToMediaMap(uploadedMedia, payload._colourRenames, payload, 'en');

    // "Green 2" (nc = "green 2") should map to the mediaId for 草绿
    assert.equal(
      map['green 2'],
      'gid://shopify/MediaImage/102',
      `expected map["green 2"] = media for 草绿 (Green 2), got ${map['green 2']}`,
    );
    // "Green" (nc = "green") should map to the mediaId for 绿色
    assert.equal(
      map['green'],
      'gid://shopify/MediaImage/101',
      `expected map["green"] = media for 绿色 (Green), got ${map['green']}`,
    );
  });
});
