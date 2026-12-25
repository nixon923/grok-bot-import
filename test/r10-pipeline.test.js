/**
 * Round 10: visible title over Chinese JSON, shoe EU conversion on the job,
 * Vertex 404 retry, idempotent metafield errors, one image pass per group.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { preferVisibleText, englishizeListing, hasCjk } from '../server/importv2/listingText.js';
import { applyMarketShoeSizes } from '../server/importv2/shoeSizes.js';
import { shoeSizeChartHtml } from '../server/importv2/shoeSizeChartHtml.js';
import { isRetryableModelError } from '../server/vertexGate.js';
import { oncePerGroup } from '../server/importv2/pipeline.js';

describe('visible supplier text', () => {
  it('prefers the translated DOM title over the Chinese JSON title', () => {
    assert.equal(preferVisibleText('夏季凉鞋', 'Summer Sandals'), 'Summer Sandals');
    assert.equal(preferVisibleText('', 'Summer Sandals'), 'Summer Sandals');
    assert.equal(preferVisibleText('夏季凉鞋', ''), '夏季凉鞋');
  });

  it('translates leftover CJK option names and marks the listing', () => {
    const payload = englishizeListing({
      needsEnglish: true,
      title: '黑色凉鞋',
      shopifyOptions: [{ name: '颜色', values: [{ value: '黑色' }] }],
      variantCombinations: [{ optionValues: ['黑色'], label: '黑色', skuId: '1' }],
    });
    assert.equal(hasCjk(payload.shopifyOptions[0].values[0].value), false);
    assert.equal(payload.needs_english, true);
  });
});

function shoePayload(sizes, tags) {
  return {
    tags,
    shopifyOptions: [
      { name: 'Color', values: [{ value: 'Black' }] },
      { name: '尺码', values: sizes.map((s) => ({ value: s })) },
    ],
    variantCombinations: sizes.map((s) => ({
      optionValues: ['Black', s], label: `Black / ${s}`, skuId: s,
    })),
  };
}

describe('shoe size conversion on the import', () => {
  it('converts EU 35-44 women to Size (US) half sizes for Adler House', () => {
    const sizes = ['35', '36', '37', '38', '39', '40', '41', '42', '43', '44'];
    const payload = shoePayload(sizes, ['WOMEN', 'SHOES']);
    const result = applyMarketShoeSizes(payload, { market: 'US' });
    assert.equal(result.applied, true);
    assert.equal(payload.shopifyOptions[1].name, 'Size (US)');
    const labels = payload.shopifyOptions[1].values.map((v) => v.value);
    assert.equal(labels[0], '4');
    assert.equal(labels[1], '4.5');
    assert.equal(labels.at(-1), '13.5');
    assert.ok(payload.variantCombinations.some((c) => c.optionValues[1] === '4'));
  });

  it('converts EU 39-46 men to Size (UK) for Adler Bay', () => {
    const payload = shoePayload(['39', '40', '41', '42', '43', '44', '45', '46'], ['MEN>SHOES']);
    const result = applyMarketShoeSizes(payload, { market: 'UK' });
    assert.equal(result.applied, true);
    assert.equal(result.gender, 'men');
    assert.equal(payload.shopifyOptions[1].name, 'Size (UK)');
    const labels = payload.shopifyOptions[1].values.map((v) => v.value);
    assert.equal(labels[0], '4');
    assert.ok(labels.includes('9'));
  });
});

describe('shoe chart contrast', () => {
  it('uses class-based table with no inline styles', () => {
    const html = shoeSizeChartHtml({ gender: 'women', market: 'US' });
    assert.doesNotMatch(html, /<details/);
    assert.ok(html.includes('class="shoes-size-chart"'), 'has table class');
    assert.ok(!html.includes('style='), 'no inline styles');
  });
});

describe('vertex retry and shared images', () => {
  it('retries a 404 from Vertex', () => {
    assert.equal(isRetryableModelError(new Error('Model HTTP 404: not found')), true);
    assert.equal(isRetryableModelError(new Error('Model HTTP 429')), true);
    assert.equal(isRetryableModelError(new Error('bad prompt')), false);
  });

  it('runs the scan once for two stores in a group', async () => {
    let calls = 0;
    const run = () => { calls += 1; return Promise.resolve({ ok: true }); };
    const [a, b] = await Promise.all([
      oncePerGroup('ig_test', run),
      oncePerGroup('ig_test', run),
    ]);
    assert.equal(calls, 1);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);
  });

  it('a failed photo step is not kept, so Retry runs it again', async () => {
    let calls = 0;
    const failed = () => { calls += 1; return Promise.resolve({ imageResult: { gallery: [], flags: [{ code: 'image_pipeline_failed' }] }, kieImages: null }); };
    await oncePerGroup('ig_fail', failed);
    await new Promise((r) => setImmediate(r));
    await oncePerGroup('ig_fail', failed);
    assert.equal(calls, 2);

    let kieCalls = 0;
    const kieErr = () => { kieCalls += 1; return Promise.resolve({ imageResult: { gallery: [{}], flags: [] }, kieImages: { urls: [], errors: ['Kie 500'] } }); };
    await oncePerGroup('ig_kie', kieErr);
    await new Promise((r) => setImmediate(r));
    await oncePerGroup('ig_kie', kieErr);
    assert.equal(kieCalls, 2);

    let okCalls = 0;
    const good = () => { okCalls += 1; return Promise.resolve({ imageResult: { gallery: [{}], flags: [] }, kieImages: { urls: ['a'], images: [{}] } }); };
    await oncePerGroup('ig_good', good);
    await new Promise((r) => setImmediate(r));
    await oncePerGroup('ig_good', good);
    assert.equal(okCalls, 1, 'a good result is shared with the sibling store');
  });
});

describe('metafield definition already in use', () => {
  it('treats the in-use error as success', async () => {
    const { metafieldErrorIsIdempotent } = await import('../server/importv2/shopifyPush.js').then((m) => m._test);
    assert.equal(metafieldErrorIsIdempotent([{ message: 'Key is in use for Product metafields on the custom namespace', code: 'TAKEN' }]), true);
    assert.equal(metafieldErrorIsIdempotent([{ message: 'Owner type is invalid' }]), false);
  });
});
