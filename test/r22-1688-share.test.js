/**
 * R22 1688-share: bug fixes 13-18.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Bug 13: drop shoe sizes outside the chart
describe('applyMarketShoeSizes — drops out-of-chart EU sizes', () => {
  it('men EU 38 is dropped (chart starts at 39)', async () => {
    const { applyMarketShoeSizes } = await import('../server/importv2/shoeSizes.js');
    const payload = {
      tags: ['MEN', 'SHOES'],
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Black', value: 'Black' }] },
        { name: 'Size', values: [
          { name: '38', value: '38' },
          { name: '39', value: '39' },
          { name: '40', value: '40' },
        ]},
      ],
      variantCombinations: [
        { optionValues: ['Black', '38'], label: 'Black / 38', skuId: 's1', price: 50 },
        { optionValues: ['Black', '39'], label: 'Black / 39', skuId: 's2', price: 50 },
        { optionValues: ['Black', '40'], label: 'Black / 40', skuId: 's3', price: 50 },
      ],
    };
    const result = applyMarketShoeSizes(payload, { market: 'US' });
    assert.ok(result.applied, 'should be applied');
    const sizes = payload.variantCombinations.map((c) => c.optionValues[1]);
    // EU 38 not in men's chart → dropped; EU 39 → US 5, 5.5; EU 40 → US 6, 6.5
    assert.ok(!sizes.includes('38'), 'EU 38 for men should be dropped');
    assert.ok(!sizes.some((s) => s === '38'), 'no raw EU 38 should remain');
  });

  it('women EU 44 is dropped (chart ends at 43)', async () => {
    const { applyMarketShoeSizes } = await import('../server/importv2/shoeSizes.js');
    const payload = {
      tags: ['WOMEN', 'SHOES'],
      shopifyOptions: [
        { name: 'Size', values: [
          { name: '42', value: '42' },
          { name: '43', value: '43' },
          { name: '44', value: '44' },
        ]},
      ],
      variantCombinations: [
        { optionValues: ['42'], label: '42', skuId: 's1', price: 50 },
        { optionValues: ['43'], label: '43', skuId: 's2', price: 50 },
        { optionValues: ['44'], label: '44', skuId: 's3', price: 50 },
      ],
    };
    applyMarketShoeSizes(payload, { market: 'US' });
    const sizes = payload.variantCombinations.map((c) => c.optionValues[0]);
    assert.ok(!sizes.includes('44'), 'EU 44 for women should be dropped (chart ends at 43)');
  });

  it('"One Size" label is kept (not a parseable EU shoe size)', async () => {
    const { applyMarketShoeSizes } = await import('../server/importv2/shoeSizes.js');
    const payload = {
      tags: ['MEN', 'SHOES'],
      shopifyOptions: [
        { name: 'Size', values: [
          { name: 'One Size', value: 'One Size' },
          { name: '41', value: '41' },
        ]},
      ],
      variantCombinations: [
        { optionValues: ['One Size'], label: 'One Size', skuId: 's1', price: 50 },
        { optionValues: ['41'], label: '41', skuId: 's2', price: 50 },
      ],
    };
    applyMarketShoeSizes(payload, { market: 'US' });
    const sizes = payload.variantCombinations.map((c) => c.optionValues[0]);
    assert.ok(sizes.includes('One Size'), '"One Size" should be kept');
  });
});

// Bug 14: size-chart image never in buildReviewMediaQueue
describe('buildReviewMediaQueue — size-chart image excluded', () => {
  it('size_chart_image_url is not in the queue', async () => {
    const { buildReviewMediaQueue } = await import('../server/importv2/shopifyPush.js');
    const scUrl = 'https://supplier.example.com/size-chart.jpg';
    const payload = {
      size_chart_image_url: scUrl,
      image_pipeline: {
        gallery: [
          { url: 'https://supplier.example.com/product1.jpg', type: 'gallery', id: 'g1' },
          { url: scUrl, type: 'description', id: 'sc1' },
        ],
      },
    };
    const queue = buildReviewMediaQueue(payload, 'job1');
    const urls = queue.map((q) => q.fetchUrl || q.dedupeKey);
    assert.ok(!urls.includes(scUrl), 'size-chart URL must not appear in the media queue');
  });

  it('type=size_chart gallery entry is excluded', async () => {
    const { buildReviewMediaQueue } = await import('../server/importv2/shopifyPush.js');
    const scUrl = 'https://supplier.example.com/size-chart.jpg';
    const payload = {
      image_pipeline: {
        gallery: [
          { url: 'https://supplier.example.com/product1.jpg', id: 'g1' },
          { url: scUrl, type: 'size_chart', id: 'sc1' },
        ],
      },
    };
    const queue = buildReviewMediaQueue(payload, 'job2');
    const urls = queue.map((q) => q.fetchUrl || q.dedupeKey);
    assert.ok(!urls.includes(scUrl), 'type=size_chart must be excluded from queue');
  });
});

// Bug 16: apply-to-all respects capCompareAt (50% rule)
describe('applyToAllVariantGroups — applies price to all groups, capCompareAt enforced', () => {
  it('sets price on all groups and caps compare_at', async () => {
    const { applyToAllVariantGroups } = await import('../server/importv2/variantPricing.js');
    const payload = {
      variant_pricing: {
        mode: 'grouped',
        currency: 'USD',
        groups: [
          { id: 'g_0', label: 'Black', price: 44.99, compare_at: 100, cogsPct: 33, cost_cny: 50, weight_g: 400 },
          { id: 'g_1', label: 'White', price: 49.99, compare_at: 110, cogsPct: 33, cost_cny: 55, weight_g: 400 },
        ],
      },
      cost_cny: 50,
    };
    const copy = { price: 44.99 };
    const store = { market: 'US', currency: 'USD', shipping_flat: 7.99 };
    const result = applyToAllVariantGroups(payload, store, copy, { price: 39.99, compare_at: 120 });
    assert.ok(result.ok);
    for (const g of payload.variant_pricing.groups) {
      assert.equal(g.price, 39.99, 'price set on all groups');
      // compare_at 120 at 39.99 would be > 2x price (> 50% off) → must be capped
      assert.ok(g.compare_at <= 79.99, 'compare_at must not exceed 2× price (50% off rule)');
      if (g.compare_at != null) assert.ok(g.compare_at > 39.99, 'compare_at must exceed price');
    }
  });
});

// Bug 17: edited sizes preserved through push
describe('buildProductSetInput — _shoe_market skips re-expansion', () => {
  it('when _shoe_market is set, expandShoeVariants is skipped', async () => {
    const { _test } = await import('../server/importv2/shopifyPush.js');
    const payload = {
      tags: ['MEN', 'SHOES'],
      _shoe_market: 'US',
      _shoe_gender: 'men',
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Black', value: 'Black' }] },
        { name: 'Size (US)', values: [
          { name: '7', value: '7' },
          { name: '7.5', value: '7.5' },
        ]},
      ],
      variantCombinations: [
        { optionValues: ['Black', '7'], label: 'Black / 7', skuId: 's1', price: 50 },
        { optionValues: ['Black', '7.5'], label: 'Black / 7.5', skuId: 's2', price: 50 },
      ],
    };
    const { input } = _test.buildProductSetInput(
      payload, {},
      { title: 'Men Shoe', description_html: '<p>Shoe.</p>', price: '44.99' },
      'offer123', 'Color', 'Size (US)',
      { market: 'US', currency: 'USD', name: 'Adler House' },
    );
    // Should have exactly 2 variants (US 7 and 7.5), not re-expanded from EU
    const sizes = input.variants?.map((v) => {
      const sv = v.optionValues?.find((o) => o.optionName?.includes('Size'));
      return sv?.name;
    }).filter(Boolean);
    assert.ok(sizes?.length === 2 || input.variants?.length === 2, 'should have 2 variants, not re-expanded');
    assert.ok(sizes?.includes('7') && sizes?.includes('7.5'), 'should have US 7 and 7.5');
  });
});

// Bug 18: cross-store gallery copy isolation
describe('applyGalleryToJob — does not copy title/SEO/description/shoe sizes', () => {
  it('target keeps its own copy fields after gallery copy', async () => {
    const { applyGalleryToJob, findSiblingReviewJobs } = await import('../server/importv2/sharedGallery.js');

    // Minimal in-memory DB mock
    const srcPayload = {
      copy: { title: 'Source Title', seo_title: 'Source SEO', description_html: '<p>Source</p>' },
      image_pipeline: {
        gallery: [
          { url: 'https://cdn.example.com/img1.jpg', id: 'img1', type: 'gallery' },
        ],
        image_order: ['img1'],
        variantImages: { Black: 'https://cdn.example.com/img1.jpg' },
      },
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Black', value: 'Black', imageUrl: 'https://cdn.example.com/img1.jpg' }] },
        { name: 'Size (US)', values: [{ name: '7', value: '7' }] },
      ],
    };
    const dstPayload = {
      copy: { title: 'Dest Title', seo_title: 'Dest SEO', description_html: '<p>Dest</p>' },
      image_pipeline: { gallery: [], image_order: null, variantImages: {} },
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Black', value: 'Black' }] },
        { name: 'Size (UK)', values: [{ name: '6', value: '6' }] },
      ],
    };

    const rows = {
      'src-1': JSON.stringify(srcPayload),
      'dst-1': JSON.stringify(dstPayload),
    };
    const db = {
      prepare: (sql) => ({
        get: (id) => ({ payload_json: rows[id] }),
        run: (json, _ts, id) => { rows[id] = json; },
      }),
    };

    const result = applyGalleryToJob(db, 'src-1', 'dst-1', null);
    assert.ok(result.ok, `expected ok, got: ${result.error}`);

    const updated = JSON.parse(rows['dst-1']);
    // Copy fields must be untouched
    assert.equal(updated.copy.title, 'Dest Title', 'title must not change');
    assert.equal(updated.copy.seo_title, 'Dest SEO', 'seo_title must not change');
    assert.equal(updated.copy.description_html, '<p>Dest</p>', 'description must not change');
    // Shoe sizes (Size UK option) must be untouched
    const sizeOpt = updated.shopifyOptions.find((o) => /size/i.test(o.name));
    assert.ok(sizeOpt?.values?.some((v) => v.value === '6'), 'destination size (UK 6) must remain');
    // Gallery was copied
    assert.ok(updated.image_pipeline.gallery.length > 0, 'gallery should be copied');
  });
});
