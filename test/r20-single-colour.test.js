/**
 * R20: a single-colour product is sold by size only, and every variant shows the
 * first image.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pushV2Job, resetStoreQueues, dropSingleColourOption, _test } from '../server/importv2/shopifyPush.js';
import { cleanup, createShopifyMock, freshDb, galleryFile, insertJob, storeRow } from './helpers/shopifyPushHarness.js';

const STORE = { market: 'US', name: 'Adler House' };
const COPY = { title: 'Coat', description_html: '<p>Wool.</p>', price: '44.99', compare_tier: 'none', seo_title: 'Coat SEO' };

function payload({ colours, sizes }) {
  const combos = [];
  let n = 0;
  for (const c of colours) for (const s of sizes) combos.push({ optionValues: s ? [c, s] : [c], skuId: String(++n), price: 50 });
  return {
    offer_id: 'off20',
    shopifyOptions: [
      { name: 'Color', values: colours.map((c) => ({ name: c, value: c, imageUrl: `https://cbu01.alicdn.com/${c}.jpg` })) },
      ...(sizes[0] ? [{ name: 'Size', values: sizes.map((s) => ({ name: s, value: s })) }] : []),
    ],
    variantCombinations: combos,
    images: [{ url: 'https://cbu01.alicdn.com/first.jpg' }, { url: 'https://cbu01.alicdn.com/second.jpg' }],
  };
}

describe('single-colour options', () => {
  it('one colour plus sizes leaves the Size option only', () => {
    const { input, singleColour } = _test.buildProductSetInput(payload({ colours: ['Black'], sizes: ['S', 'M', 'L'] }), {}, COPY, 'off20', 'Color', 'Size', STORE);
    assert.equal(singleColour, true);
    assert.deepEqual(input.productOptions.map((o) => o.name), ['Size']);
    for (const v of input.variants) assert.deepEqual(v.optionValues.map((o) => o.optionName), ['Size']);
  });

  it('several colours keep the Color option', () => {
    const { input, singleColour } = _test.buildProductSetInput(payload({ colours: ['Black', 'Red'], sizes: ['S', 'M'] }), {}, COPY, 'off20', 'Color', 'Size', STORE);
    assert.equal(singleColour, false);
    assert.deepEqual(input.productOptions.map((o) => o.name), ['Color', 'Size']);
  });

  it('keeps a lone colour only when it is the one thing separating several variants', () => {
    assert.equal(dropSingleColourOption(['Black'], [], 3), false);
    assert.equal(dropSingleColourOption(['Black'], [], 1), true);
    assert.equal(dropSingleColourOption(['Black'], ['S'], 3), true);
    assert.equal(dropSingleColourOption(['Black', 'Red'], ['S'], 4), false);
  });

  it('with supplier files, every variant points at the first image', () => {
    const { input } = _test.buildProductSetInput(payload({ colours: ['Black'], sizes: ['S', 'M'] }), {}, COPY, 'off20', 'Color', 'Size', STORE, { withFiles: true });
    for (const v of input.variants) assert.equal(v.file.originalSource, 'https://cbu01.alicdn.com/first.jpg');
  });
});

describe('single-colour push links the first image to every variant', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('appends the first uploaded image to each variant and no colour option is sent', async () => {
    const first = galleryFile(dir, 'ij_sc', 'one.jpg');
    const second = galleryFile(dir, 'ij_sc', 'two.jpg');
    const base = payload({ colours: ['Black'], sizes: ['S', 'M', 'L'] });
    insertJob(db, {
      id: 'ij_sc',
      payload: {
        ...base,
        copy: COPY,
        stage1: {},
        image_pipeline: { shape: '1:1', gallery: [first, second], image_order: ['one', 'two'] },
      },
    });
    const mock = createShopifyMock();
    const result = await pushV2Job(db, 'ij_sc', storeRow(), { mock: false, fetchImpl: mock.fetchImpl, dataDir: dir });
    assert.equal(result.errors.length, 0, result.errors.join('; '));
    assert.equal(mock.state.setInput.status, 'DRAFT');
    const names = mock.state.setInput.productOptions.map((o) => o.name);
    assert.equal(names.length, 1);
    assert.match(names[0], /^size/i);
    const firstMedia = mock.state.mediaOrder[0];
    assert.equal(mock.state.appended.length, 3);
    for (const link of mock.state.appended) assert.deepEqual(link.mediaIds, [firstMedia]);
  });
});
