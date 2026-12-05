/**
 * R59 — Variant images: supplier thumbs on Shopify drafts
 *
 * Bug 1: alicdn fetch without Referer → 403 → silent warning → variant has no photo.
 * Bug 2: proxied /img?u= and /m/pipeline/ URLs not resolved → fetchUrl = '' → skipped.
 * Bug 3: colour-name mismatch (Chinese → translated) + verify never checked variant media.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveVariantMedia } from '../server/importv2/colourMatch.js';
import { pushV2Job, resetStoreQueues, _test } from '../server/importv2/shopifyPush.js';
import {
  freshDb, cleanup, createShopifyMock, galleryFile, insertJob, storeRow,
} from './helpers/shopifyPushHarness.js';

const { buildColourToMediaMap } = _test;

// ── helpers ──────────────────────────────────────────────────────────────────

const COPY = {
  title: 'T-Shirt',
  description_html: '<p>Cotton.</p>',
  price: '34.99',
  compare_tier: 'none',
  seo_title: 'T-Shirt SEO',
};

const ALICDN = 'https://cbu01.alicdn.com/img/ibank/O1CN01abc123_!!0-item_pic.jpg';
const ALICDN2 = 'https://cbu01.alicdn.com/img/ibank/O1CN01def456_!!0-item_pic.jpg';

function basePayload(overrides = {}) {
  return {
    offer_id: 'off_r59',
    shopifyOptions: [
      {
        name: 'Color',
        values: [
          { name: 'Red', value: 'Red', imageUrl: ALICDN },
          { name: 'Blue', value: 'Blue', imageUrl: ALICDN2 },
        ],
      },
    ],
    variantCombinations: [
      { optionValues: ['Red', 'S'], skuId: '1', price: 50 },
      { optionValues: ['Blue', 'S'], skuId: '2', price: 50 },
    ],
    copy: COPY,
    stage1: {},
    image_pipeline: { gallery: [], variantImages: {} },
    ...overrides,
  };
}

// ── Step 1: resolveVariantMedia unit tests ──────────────────────────────────

describe('resolveVariantMedia — Bug 2 fixes', () => {
  it('unwraps /img?u= proxy URL and returns the real alicdn URL as fetchUrl', () => {
    const proxied = `/img?u=${encodeURIComponent(ALICDN)}`;
    const payload = {
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Red', value: 'Red', imageUrl: proxied }] },
      ],
      image_pipeline: { gallery: [], variantImages: {} },
    };
    const result = resolveVariantMedia(payload, 'Red');
    assert.ok(result, 'should resolve, not return null');
    assert.equal(result.fetchUrl, ALICDN, 'fetchUrl should be the unwrapped alicdn URL');
    assert.ok(result.sourceKey, 'sourceKey should be set');
  });

  it('returns pipelineUrl for a /m/pipeline/ imageUrl with no local file', () => {
    const pipeUrl = '/m/pipeline/job123/red.jpg';
    const payload = {
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Red', value: 'Red', imageUrl: pipeUrl }] },
      ],
      image_pipeline: {
        gallery: [{
          id: 'red',
          url: `https://cdn.example.com/red.jpg`,
          source_url: `https://cdn.example.com/red.jpg`,
          pipeline_url: pipeUrl,
          filename: 'red.jpg',
        }],
        variantImages: {},
      },
    };
    const result = resolveVariantMedia(payload, 'Red');
    assert.ok(result, 'should resolve');
    assert.ok(result.pipelineUrl || result.filePath, 'should have pipelineUrl or filePath');
  });
});

// ── Step 1: readImageBytesForPush — Referer test ──────────────────────────────

describe('readImageBytesForPush — Bug 1: alicdn gets 1688 Referer', () => {
  it('fetches alicdn URL through readSupplierImage (which sends 1688 Referer)', async () => {
    // We test this via pushV2Job: when the colour imageUrl is a raw alicdn URL
    // and there is no gallery file, the push should upload it successfully.
    const { db, dir } = freshDb('moar-r59-referer-');
    try {
      const capturedHeaders = [];
      const fakeBytes = Buffer.from('\xff\xd8\xff\xe0fake-jpeg');
      const mock = createShopifyMock();
      const origFetch = mock.fetchImpl;
      const wrappedFetch = async (url, init) => {
        // Intercept alicdn calls and record headers
        if (String(url).includes('alicdn.com')) {
          capturedHeaders.push(init?.headers || {});
          return {
            ok: true,
            status: 200,
            headers: { get: () => 'image/jpeg' },
            body: {
              getReader: () => {
                let done = false;
                return {
                  read: async () => {
                    if (done) return { done: true, value: undefined };
                    done = true;
                    return { done: false, value: new Uint8Array(fakeBytes) };
                  },
                  cancel: async () => {},
                };
              },
            },
          };
        }
        return origFetch(url, init);
      };

      const payload = basePayload();
      insertJob(db, { id: 'ij_r59_ref', payload });

      const result = await pushV2Job(db, 'ij_r59_ref', storeRow(), {
        mock: false, fetchImpl: wrappedFetch, dataDir: dir,
      });

      assert.ok(capturedHeaders.length > 0, 'should have fetched alicdn at least once');
      const referer = capturedHeaders[0]?.Referer || capturedHeaders[0]?.referer || '';
      assert.ok(referer.includes('1688.com'), `Referer should include 1688.com; got: ${referer}`);
      assert.equal(result.errors.length, 0, `push errors: ${result.errors.join('; ')}`);
    } finally {
      cleanup(db, dir);
      resetStoreQueues();
    }
  });
});

// ── Step 2: supplier-only thumbs, no generated images ────────────────────────

describe('pushV2Job — supplier thumbs linked to variants (Bug 1 + 2 integrated)', () => {
  let db; let dir;
  before(() => ({ db, dir } = freshDb('moar-r59-supplier-')));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('Red and Blue get their supplier photos linked when imageUrl is a raw alicdn URL', async () => {
    const fakeJpeg = Buffer.from('\xff\xd8\xff\xe0fake-jpeg');
    const mock = createShopifyMock();
    const origFetch = mock.fetchImpl;
    const wrappedFetch = async (url, init) => {
      if (String(url).includes('alicdn.com')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'image/jpeg' },
          body: {
            getReader: () => {
              let done = false;
              return {
                read: async () => {
                  if (done) return { done: true, value: undefined };
                  done = true;
                  return { done: false, value: new Uint8Array(fakeJpeg) };
                },
                cancel: async () => {},
              };
            },
          },
        };
      }
      return origFetch(url, init);
    };

    const payload = basePayload();
    insertJob(db, { id: 'ij_r59_sup', payload });

    const result = await pushV2Job(db, 'ij_r59_sup', storeRow(), {
      mock: false, fetchImpl: wrappedFetch, dataDir: dir,
    });

    assert.equal(result.errors.length, 0, result.errors.join('; '));
    const variantOf = (colour) => mock.state.variants.find((v) =>
      v.selectedOptions.some((o) => o.name === 'Color' && o.value === colour));
    const linkFor = (variantId) => mock.state.appended.find((l) => l.variantId === variantId);

    assert.ok(linkFor(variantOf('Red')?.id)?.mediaIds?.length, 'Red variant should be linked to media');
    assert.ok(linkFor(variantOf('Blue')?.id)?.mediaIds?.length, 'Blue variant should be linked to media');
  });

  it('Red and Blue get their supplier photos linked when imageUrl is a proxied /img?u= URL', async () => {
    const fakeJpeg = Buffer.from('\xff\xd8\xff\xe0fake-jpeg-2');
    const mock = createShopifyMock();
    const origFetch = mock.fetchImpl;
    const wrappedFetch = async (url, init) => {
      if (String(url).includes('alicdn.com')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'image/jpeg' },
          body: {
            getReader: () => {
              let done = false;
              return {
                read: async () => {
                  if (done) return { done: true, value: undefined };
                  done = true;
                  return { done: false, value: new Uint8Array(fakeJpeg) };
                },
                cancel: async () => {},
              };
            },
          },
        };
      }
      return origFetch(url, init);
    };

    const proxied1 = `/img?u=${encodeURIComponent(ALICDN)}`;
    const proxied2 = `/img?u=${encodeURIComponent(ALICDN2)}`;
    const payload = basePayload({
      offer_id: 'off_r59_prox',
      shopifyOptions: [
        {
          name: 'Color',
          values: [
            { name: 'Red', value: 'Red', imageUrl: proxied1 },
            { name: 'Blue', value: 'Blue', imageUrl: proxied2 },
          ],
        },
      ],
    });
    insertJob(db, { id: 'ij_r59_prox', payload });

    const result = await pushV2Job(db, 'ij_r59_prox', storeRow(), {
      mock: false, fetchImpl: wrappedFetch, dataDir: dir,
    });

    assert.equal(result.errors.length, 0, result.errors.join('; '));
    const variantOf = (colour) => mock.state.variants.find((v) =>
      v.selectedOptions.some((o) => o.name === 'Color' && o.value === colour));
    const linkFor = (variantId) => mock.state.appended.find((l) => l.variantId === variantId);

    assert.ok(linkFor(variantOf('Red')?.id)?.mediaIds?.length, 'Red linked (proxied URL)');
    assert.ok(linkFor(variantOf('Blue')?.id)?.mediaIds?.length, 'Blue linked (proxied URL)');
  });
});

// ── Step 2: Chinese option name → translated Shopify variant (Bug 3) ──────────

describe('pushV2Job — Chinese colour name maps to translated Shopify variant', () => {
  let db; let dir;
  before(() => ({ db, dir } = freshDb('moar-r59-cn-')));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('黑色 option maps to Black Shopify variant after translateVariant', async () => {
    const fakeJpeg = Buffer.from('\xff\xd8\xff\xe0fake-cn');
    const mock = createShopifyMock();
    const origFetch = mock.fetchImpl;
    const wrappedFetch = async (url, init) => {
      if (String(url).includes('alicdn.com')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'image/jpeg' },
          body: {
            getReader: () => {
              let done = false;
              return {
                read: async () => {
                  if (done) return { done: true, value: undefined };
                  done = true;
                  return { done: false, value: new Uint8Array(fakeJpeg) };
                },
                cancel: async () => {},
              };
            },
          },
        };
      }
      return origFetch(url, init);
    };

    // Two Chinese colours so dropSingleColourOption doesn't remove the Color option
    const cnPayload = {
      offer_id: 'off_r59_cn',
      shopifyOptions: [
        {
          name: 'Color',
          values: [
            { name: '黑色', value: '黑色', imageUrl: ALICDN },
            { name: '白色', value: '白色', imageUrl: ALICDN2 },
          ],
        },
      ],
      variantCombinations: [
        { optionValues: ['黑色'], skuId: '1', price: 50 },
        { optionValues: ['白色'], skuId: '2', price: 50 },
      ],
      copy: COPY,
      stage1: {},
      image_pipeline: { gallery: [], variantImages: {} },
    };
    insertJob(db, { id: 'ij_r59_cn', payload: cnPayload });

    const result = await pushV2Job(db, 'ij_r59_cn', storeRow(), {
      mock: false, fetchImpl: wrappedFetch, dataDir: dir,
    });

    // Variants should be translated (黑色 → Black, 白色 → White)
    const blackVariant = mock.state.variants.find((v) =>
      v.selectedOptions.some((o) => o.name === 'Color' && o.value === 'Black'));
    assert.ok(blackVariant, `Shopify variant should be named Black after translation; variants: ${JSON.stringify(mock.state.variants.map((v) => v.selectedOptions))}`);
    const linkFor = (variantId) => mock.state.appended.find((l) => l.variantId === variantId);
    assert.ok(linkFor(blackVariant.id)?.mediaIds?.length, 'Black variant should be linked to media');

    // No verify errors from missing variant image
    assert.equal(result.errors.filter((e) => e.includes('Variant image missing')).length, 0,
      `Should have no variant image errors; got: ${result.errors.join('; ')}`);
  });
});

// ── Step 3: verify fails when link step uploads media but doesn't link ────────

describe('verifyProduct — Bug 3: missing variant thumb fails verify', () => {
  let db; let dir;
  before(() => ({ db, dir } = freshDb('moar-r59-verify-')));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('push fails verify when media is uploaded but productVariantAppendMedia never runs', async () => {
    // Simulate a mock that returns media but never appends it to variants
    const fakeJpeg = Buffer.from('\xff\xd8\xff\xe0fake-verify');
    const mock = createShopifyMock();
    const origFetch = mock.fetchImpl;

    // Track whether append was called; we'll block it to simulate the bug
    let appendBlocked = true;
    const wrappedFetch = async (url, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch {}
      const q = String(parsed.query || '');

      if (q.includes('productVariantAppendMedia') && appendBlocked) {
        // Return a user error so the link throws, which should fail verify
        return {
          ok: true, status: 200,
          text: async () => JSON.stringify({
            data: {
              productVariantAppendMedia: {
                productVariants: [],
                userErrors: [{ field: 'variantId', message: 'simulated link failure' }],
              },
            },
          }),
        };
      }
      if (String(url).includes('alicdn.com')) {
        return {
          ok: true, status: 200,
          headers: { get: () => 'image/jpeg' },
          body: {
            getReader: () => {
              let done = false;
              return {
                read: async () => {
                  if (done) return { done: true, value: undefined };
                  done = true;
                  return { done: false, value: new Uint8Array(fakeJpeg) };
                },
                cancel: async () => {},
              };
            },
          },
        };
      }
      return origFetch(url, init);
    };

    const payload = basePayload({ offer_id: 'off_r59_vfy' });
    insertJob(db, { id: 'ij_r59_vfy', payload });

    let threw = false;
    let thrownError = null;
    try {
      await pushV2Job(db, 'ij_r59_vfy', storeRow(), {
        mock: false, fetchImpl: wrappedFetch, dataDir: dir,
      });
    } catch (err) {
      threw = true;
      thrownError = err;
    }

    // The push should fail (either throw or return errors) because link step errored
    const jobRow = db.prepare('SELECT lane, shopify_push_error FROM intake_jobs WHERE id=?').get('ij_r59_vfy');
    assert.equal(jobRow.lane, 'failed', `job should be in failed lane; push error: ${jobRow.shopify_push_error}`);
  });

  it('push succeeds and verifies when all variant media is properly linked', async () => {
    const fakeJpeg = Buffer.from('\xff\xd8\xff\xe0fake-ok');
    const mock = createShopifyMock();
    const origFetch = mock.fetchImpl;
    const wrappedFetch = async (url, init) => {
      if (String(url).includes('alicdn.com')) {
        return {
          ok: true, status: 200,
          headers: { get: () => 'image/jpeg' },
          body: {
            getReader: () => {
              let done = false;
              return {
                read: async () => {
                  if (done) return { done: true, value: undefined };
                  done = true;
                  return { done: false, value: new Uint8Array(fakeJpeg) };
                },
                cancel: async () => {},
              };
            },
          },
        };
      }
      return origFetch(url, init);
    };

    const payload = basePayload({ offer_id: 'off_r59_ok' });
    insertJob(db, { id: 'ij_r59_ok', payload });

    const result = await pushV2Job(db, 'ij_r59_ok', storeRow(), {
      mock: false, fetchImpl: wrappedFetch, dataDir: dir,
    });

    assert.equal(result.errors.length, 0, `should verify clean; errors: ${result.errors.join('; ')}`);
    assert.equal(result.verified, true, 'should be verified');
  });
});

// ── R20 regression: changing thumbnail still links the new photo ──────────────
// (kept here as a quick smoke; the full suite lives in r20-thumb-push.test.js)

describe('R20 regression — newly chosen thumbnail still wins over stale tag', () => {
  let db; let dir;
  before(() => ({ db, dir } = freshDb('moar-r59-r20-')));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('Red variant is linked to the newly picked file, not the stale tagged one', async () => {
    const a = galleryFile(dir, 'ij_r59r20', 'a.jpg', { colour: 'Red' }); // stale tagged
    const b = galleryFile(dir, 'ij_r59r20', 'b.jpg');                    // newly picked
    const c = galleryFile(dir, 'ij_r59r20', 'c.jpg');

    const payload = {
      offer_id: 'off_r59r20',
      shopifyOptions: [
        { name: 'Color', values: [
          { name: 'Red', value: 'Red', imageUrl: `https://cbu01.alicdn.com/b.jpg` },
          { name: 'Blue', value: 'Blue', imageUrl: `https://cbu01.alicdn.com/c.jpg` },
        ] },
        { name: 'Size', values: [{ name: 'S', value: 'S' }] },
      ],
      variantCombinations: [
        { optionValues: ['Red', 'S'], skuId: '1', price: 50 },
        { optionValues: ['Blue', 'S'], skuId: '2', price: 50 },
      ],
      images: [{ url: a.url }, { url: b.url }, { url: c.url }],
      copy: COPY,
      stage1: {},
      image_pipeline: {
        gallery: [
          { ...a, source_url: `https://cbu01.alicdn.com/a.jpg` },
          { ...b, source_url: `https://cbu01.alicdn.com/b.jpg` },
          { ...c, source_url: `https://cbu01.alicdn.com/c.jpg` },
        ],
      },
    };
    insertJob(db, { id: 'ij_r59r20', payload });

    const mock = createShopifyMock();
    const result = await pushV2Job(db, 'ij_r59r20', storeRow(), {
      mock: false, fetchImpl: mock.fetchImpl, dataDir: dir,
    });

    assert.equal(result.errors.length, 0, result.errors.join('; '));
    const variantOf = (colour) => mock.state.variants.find((v) =>
      v.selectedOptions.some((o) => o.name === 'Color' && o.value === colour));
    const linkFor = (variantId) => mock.state.appended.find((l) => l.variantId === variantId);

    const mediaFor = (name) => mock.state.mediaBySource.get(name);
    assert.ok(mediaFor('b.jpg'), 'new thumbnail b.jpg uploaded');
    assert.deepEqual(linkFor(variantOf('Red').id)?.mediaIds, [mediaFor('b.jpg')],
      'Red linked to b.jpg (newly picked), not a.jpg (stale tag)');
    assert.deepEqual(linkFor(variantOf('Blue').id)?.mediaIds, [mediaFor('c.jpg')]);
  });
});
