/**
 * R20: a thumbnail chosen in the image pipeline is the one pushed to Shopify and linked
 * to that colour, even if an older photo still carries that colour's tag.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pushV2Job, resetStoreQueues, _test } from '../server/importv2/shopifyPush.js';
import { planVariantMedia, sourceKey } from '../server/importv2/colourMatch.js';
import { cleanup, createShopifyMock, freshDb, galleryFile, insertJob, storeRow } from './helpers/shopifyPushHarness.js';

const { buildColourToMediaMap } = _test;
const COPY = { title: 'Dress', description_html: '<p>Silk.</p>', price: '44.99', compare_tier: 'none', seo_title: 'Dress SEO' };
const url = (name) => `https://cbu01.alicdn.com/${name}.jpg`;

function payload(gallery) {
  return {
    offer_id: 'off21',
    shopifyOptions: [
      { name: 'Color', values: [
        { name: 'Red', value: 'Red', imageUrl: url('b') },
        { name: 'Blue', value: 'Blue', imageUrl: url('c') },
      ] },
      { name: 'Size', values: [{ name: 'S', value: 'S' }] },
    ],
    variantCombinations: [
      { optionValues: ['Red', 'S'], skuId: '1', price: 50 },
      { optionValues: ['Blue', 'S'], skuId: '2', price: 50 },
    ],
    images: gallery.map((g) => ({ url: g.url })),
    copy: COPY,
    stage1: {},
    image_pipeline: { shape: '1:1', gallery, image_order: gallery.map((g) => g.id) },
  };
}

describe('planVariantMedia', () => {
  it('matches by source key, not by a stale colour tag on the old thumbnail', () => {
    const p = payload([{ id: 'a', url: url('a'), source_url: url('a'), colour: 'Red' }, { id: 'b', url: url('b'), source_url: url('b') }, { id: 'c', url: url('c'), source_url: url('c') }]);
    const uploaded = [
      { mediaId: 'M_A', colour: 'Red', sourceKey: sourceKey(url('a')) },
      { mediaId: 'M_B', colour: '', sourceKey: sourceKey(url('b')) },
    ];
    const plans = planVariantMedia(p, uploaded);
    const red = plans.find((x) => x.colour === 'Red');
    assert.equal(red.upload, false);
    assert.equal(red.mediaId, 'M_B', 'the newly picked photo, not the tagged old one');
    const blue = plans.find((x) => x.colour === 'Blue');
    assert.equal(blue.upload, true, 'Blue thumbnail was not uploaded yet');
  });

  it('falls back to the colour tag only for uploads that have no key', () => {
    const p = payload([{ id: 'b', url: url('b'), source_url: url('b') }]);
    const plans = planVariantMedia(p, [{ mediaId: 'M_X', colour: 'Red', sourceKey: '' }]);
    assert.equal(plans.find((x) => x.colour === 'Red').mediaId, 'M_X');
  });
});

describe('buildColourToMediaMap', () => {
  it('prefers the explicitly picked thumbnail over a colour tag', () => {
    const p = payload([{ id: 'a', url: url('a'), source_url: url('a'), colour: 'Red' }, { id: 'b', url: url('b'), source_url: url('b') }]);
    const map = buildColourToMediaMap([
      { mediaId: 'M_A', colour: 'Red', sourceKey: sourceKey(url('a')) },
      { mediaId: 'M_B', colour: '', sourceKey: sourceKey(url('b')) },
    ], {}, p);
    assert.equal(map.red, 'M_B');
  });

  it('keeps the tag behaviour when no payload is given', () => {
    const map = buildColourToMediaMap([{ mediaId: 'M_A', colour: 'Red', sourceKey: 'k' }], {});
    assert.equal(map.red, 'M_A');
  });
});

describe('push links the newly chosen thumbnail', () => {
  let db; let dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('Red variant is linked to the photo the person picked, uploaded as its own media', async () => {
    const a = galleryFile(dir, 'ij_tp', 'a.jpg', { colour: 'Red' }); // the old thumbnail, still tagged Red
    const b = galleryFile(dir, 'ij_tp', 'b.jpg');                    // the new thumbnail
    const c = galleryFile(dir, 'ij_tp', 'c.jpg');
    insertJob(db, { id: 'ij_tp', payload: payload([a, b, c]) });
    const mock = createShopifyMock();
    const result = await pushV2Job(db, 'ij_tp', storeRow(), { mock: false, fetchImpl: mock.fetchImpl, dataDir: dir });
    assert.equal(result.errors.length, 0, result.errors.join('; '));
    assert.equal(mock.state.setInput.status, 'DRAFT');

    const mediaFor = (name) => mock.state.mediaBySource.get(name);
    const linkFor = (variantId) => mock.state.appended.find((l) => l.variantId === variantId);
    const variantOf = (colour) => mock.state.variants.find((v) => v.selectedOptions.some((o) => o.name === 'Color' && o.value === colour));
    assert.ok(mediaFor('b.jpg'), 'new thumbnail was uploaded');
    assert.deepEqual(linkFor(variantOf('Red').id)?.mediaIds, [mediaFor('b.jpg')]);
    assert.deepEqual(linkFor(variantOf('Blue').id)?.mediaIds, [mediaFor('c.jpg')]);
  });
});
