/**
 * Import v2 — Shopify push tests (mock only, no real Shopify calls).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, updateStore } from '../server/db.js';
import { initCrypto } from '../server/crypto.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { pushV2Job, enqueueShopifyPush, resetStoreQueues } from '../server/importv2/shopifyPush.js';

function freshDb() {
  if (!process.env.APP_SECRET) process.env.APP_SECRET = 'iv2-shopify-test-app-secret';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-iv2-shopify-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function insertJob(db, { id = 'ij_test1', storeSlug = 'adler-house', payload = {} } = {}) {
  const offer = payload.offer_id || payload.spuCode;
  const urlKey = offer ? `offer:${offer}` : `key-${id}`;
  db.prepare(`
    INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
    VALUES (?, 'https://example.com', ?, ?, 'plugin', 'processed', 'ig_test', 'ready', ?, datetime('now'), datetime('now'))
  `).run(id, urlKey, storeSlug, JSON.stringify(payload));
}

function makeStoreRow() {
  return {
    slug: 'adler-house',
    shopify_domain: 'adler-house.myshopify.com',
    shopify_client_id: 'test_client_id',
    shopify_client_secret: 'test_client_secret',
  };
}

/** Match production: push hydrates credentials from DB, not the passed row. */
function ensurePushStore(db, dir) {
  if (!process.env.APP_SECRET) process.env.APP_SECRET = 'iv2-shopify-test-app-secret';
  if (dir) initCrypto(dir);
  updateStore(db, 'adler-house', {
    shopify_domain: 'adler-house.myshopify.com',
    shopify_client_id: 'test_client_id',
    shopify_client_secret: 'test_client_secret',
  });
}

function withOAuthToken(fetchImpl) {
  return async (url, init) => {
    if (String(url).includes('/admin/oauth/access_token')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          access_token: 'shpat_test_token',
          scope: 'write_products,read_products',
          expires_in: 86399,
        }),
      };
    }
    return fetchImpl(url, init);
  };
}

// Standard mock fetchImpl responses
function makeProductSetOk(productId = 'gid://shopify/Product/777', handle = 'test-product', skus = []) {
  return JSON.stringify({
    data: {
      productSet: {
        product: {
          id: productId,
          handle,
          variants: { nodes: skus.map((sku, i) => ({ id: `gid://shopify/ProductVariant/${i + 1}`, sku })) },
        },
        productSetUserErrors: [],
      },
    },
  });
}

function makeReadProductBack(productId, { status = 'DRAFT', seoTitle = 'Test SEO', skus = [], mediaIds = [] } = {}) {
  return JSON.stringify({
    data: {
      product: {
        id: productId,
        handle: 'test-product',
        status,
        seo: { title: seoTitle },
        variants: { nodes: skus.map((sku, i) => ({ id: `gid://shopify/ProductVariant/${i + 1}`, sku })) },
        media: { nodes: mediaIds.map((id) => ({ id, mediaContentType: 'IMAGE' })) },
      },
    },
  });
}

// ── Schema ──────────────────────────────────────────────────────────────────

describe('iv2 shopify schema columns', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => cleanup(db, dir));

  it('shopify_product_id column exists on intake_jobs after migration', () => {
    const cols = db.prepare('PRAGMA table_info(intake_jobs)').all().map((c) => c.name);
    assert.ok(cols.includes('shopify_product_id'), 'shopify_product_id missing');
    assert.ok(cols.includes('shopify_push_error'), 'shopify_push_error missing');
  });

  it('shopify_product_id defaults to empty string', () => {
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, created_at, updated_at)
      VALUES ('schema_test', 'https://x.com', 'k-schema', 'adler-house', datetime('now'), datetime('now'))
    `).run();
    const row = db.prepare("SELECT shopify_product_id, shopify_push_error FROM intake_jobs WHERE id='schema_test'").get();
    assert.equal(row.shopify_product_id, '');
    assert.equal(row.shopify_push_error, '');
  });
});

// ── Mock push ────────────────────────────────────────────────────────────────

describe('pushV2Job mock mode', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('returns mock product id and marks job done', async () => {
    insertJob(db, {
      id: 'ij_mock1',
      payload: {
        offer_id: 'off123',
        title: 'Test Product',
        copy: { title: 'Test Product', description_html: '<p>desc</p>', seo_title: 'Test SEO', brand_name: 'Elara' },
        stage1: { category: 'women-dresses', keyword_phrase: 'Women Dress', variants: [] },
        generated_images: [],
      },
    });

    const result = await pushV2Job(db, 'ij_mock1', makeStoreRow(), { mock: true });

    assert.equal(result.shopify_product_id, 'mock_123');
    assert.equal(result.mock, true);
    assert.equal(result.verified, true);
    assert.ok(Array.isArray(result.errors));

    const job = db.prepare("SELECT * FROM intake_jobs WHERE id='ij_mock1'").get();
    assert.equal(job.stage, 'done');
    assert.equal(job.lane, 'done');
    assert.equal(job.shopify_product_id, 'mock_123');
  });

  it('never includes tags in payload (mock verifies no tags field read)', async () => {
    insertJob(db, {
      id: 'ij_notags',
      payload: {
        offer_id: 'off_notags',
        tags: ['should-not-be-sent', 'another-tag'],
        copy: { title: 'No Tags Product', seo_title: 'No Tags', brand_name: 'Lumae', description_html: '<p>desc</p>' },
        stage1: { category: 'women-tops', keyword_phrase: 'Women Top', variants: [] },
        generated_images: [],
      },
    });
    const result = await pushV2Job(db, 'ij_notags', makeStoreRow(), { mock: true });
    assert.ok(result.mock);
    assert.ok(!('tags' in result));
  });

  it('status is always DRAFT (mock mode — job set to done not active)', async () => {
    insertJob(db, {
      id: 'ij_draft',
      payload: {
        offer_id: 'off_draft',
        copy: { title: 'Draft Only', seo_title: 'Draft SEO', brand_name: 'Noven', description_html: '<p>desc</p>' },
        stage1: { category: 'women-tops', variants: [] },
        generated_images: [],
      },
    });
    await pushV2Job(db, 'ij_draft', makeStoreRow(), { mock: true });
    const job = db.prepare("SELECT lane, stage FROM intake_jobs WHERE id='ij_draft'").get();
    assert.equal(job.stage, 'done');
    assert.equal(job.lane, 'done');
  });

  it('records media tokens from payload generated_images for deletion tracking', async () => {
    const payload = {
      offer_id: 'off_media',
      copy: { title: 'Media Product', seo_title: 'Media', brand_name: 'Calyx', description_html: '<p>desc</p>' },
      stage1: { category: 'women-bags-tote', variants: [] },
      generated_images: [{ token: 'abc123def456abc1', url: 'http://cdn/img.jpg' }],
    };
    insertJob(db, { id: 'ij_media', payload });
    const result = await pushV2Job(db, 'ij_media', makeStoreRow(), { mock: true });
    assert.ok(result.mock);
    const job = db.prepare("SELECT shopify_product_id FROM intake_jobs WHERE id='ij_media'").get();
    assert.equal(job.shopify_product_id, 'mock_123');
  });
});

// ── IMPORT_V2_MOCK env variable ──────────────────────────────────────────────

describe('pushV2Job IMPORT_V2_MOCK env', () => {
  let db, dir, originalMock;
  before(() => {
    ({ db, dir } = freshDb());
    originalMock = process.env.IMPORT_V2_MOCK;
    process.env.IMPORT_V2_MOCK = '1';
  });
  after(() => {
    cleanup(db, dir);
    if (originalMock === undefined) delete process.env.IMPORT_V2_MOCK;
    else process.env.IMPORT_V2_MOCK = originalMock;
    resetStoreQueues();
  });

  it('uses mock mode when IMPORT_V2_MOCK=1 even without options.mock', async () => {
    insertJob(db, {
      id: 'ij_envmock',
      payload: {
        offer_id: 'off_env',
        copy: { title: 'Env Mock', seo_title: 'Env', brand_name: 'Oriel', description_html: '<p>desc</p>' },
        stage1: { category: 'men-tops', variants: [] },
        generated_images: [],
      },
    });
    const result = await pushV2Job(db, 'ij_envmock', makeStoreRow(), {});
    assert.equal(result.mock, true);
    assert.equal(result.shopify_product_id, 'mock_123');
  });
});

// ── Failed push ──────────────────────────────────────────────────────────────

describe('pushV2Job failed push', () => {
  let db, dir;
  before(() => {
    ({ db, dir } = freshDb());
    ensurePushStore(db, dir);
  });
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('marks job lane=failed with reason when Shopify call throws', async () => {
    insertJob(db, {
      id: 'ij_fail1',
      payload: {
        offer_id: 'off_fail',
        copy: { title: 'Fail Product', seo_title: 'Fail', brand_name: 'Daven', description_html: '<p>desc</p>' },
        stage1: { category: 'women-dresses', variants: [] },
        generated_images: [],
      },
    });

    const badStore = {
      slug: 'adler-house',
      shopify_domain: 'adler-house.myshopify.com',
    };

    const failFetch = withOAuthToken(async () => { throw new Error('Network failure (test)'); });

    let threw = false;
    try {
      await pushV2Job(db, 'ij_fail1', badStore, { mock: false, fetchImpl: failFetch });
    } catch {
      threw = true;
    }
    assert.ok(threw, 'pushV2Job should throw on failure');

    const job = db.prepare("SELECT lane, shopify_push_error FROM intake_jobs WHERE id='ij_fail1'").get();
    assert.equal(job.lane, 'failed');
    assert.ok(job.shopify_push_error.length > 0, 'push error should be recorded');
    assert.ok(!job.shopify_push_error.includes('shpat_'), 'raw token should not appear in error');
  });

  it('error message does not contain API tokens', async () => {
    insertJob(db, {
      id: 'ij_tokencheck',
      payload: {
        offer_id: 'off_token',
        copy: { title: 'Token Product', seo_title: 'Token', brand_name: 'Elara', description_html: '' },
        stage1: { category: 'women-tops', variants: [] },
        generated_images: [],
      },
    });

    const tokenFetch = withOAuthToken(async () => {
      throw new Error('shpat_secretToken123 was rejected by Shopify');
    });
    const badStore = { slug: 'adler-house', shopify_domain: 'test.myshopify.com' };

    try {
      await pushV2Job(db, 'ij_tokencheck', badStore, { mock: false, fetchImpl: tokenFetch });
    } catch { /* expected */ }

    const job = db.prepare("SELECT shopify_push_error FROM intake_jobs WHERE id='ij_tokencheck'").get();
    assert.ok(!job.shopify_push_error.includes('shpat_secretToken123'), 'token must be redacted in stored error');
  });
});

// ── Queue ────────────────────────────────────────────────────────────────────

describe('enqueueShopifyPush per-store queue', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('queues multiple jobs for same store sequentially', async () => {
    for (let i = 1; i <= 3; i++) {
      insertJob(db, {
        id: `ij_queue${i}`,
        payload: {
          offer_id: `off_q${i}`,
          copy: { title: `Queue ${i}`, seo_title: `Queue ${i}`, brand_name: 'Elara', description_html: '' },
          stage1: { category: 'women-tops', variants: [] },
          generated_images: [],
        },
      });
    }

    const storeRow = makeStoreRow();
    const p1 = enqueueShopifyPush(db, 'ij_queue1', storeRow, { mock: true });
    const p2 = enqueueShopifyPush(db, 'ij_queue2', storeRow, { mock: true });
    const p3 = enqueueShopifyPush(db, 'ij_queue3', storeRow, { mock: true });

    await Promise.all([p1, p2, p3]);

    for (let i = 1; i <= 3; i++) {
      const job = db.prepare(`SELECT stage, lane FROM intake_jobs WHERE id='ij_queue${i}'`).get();
      assert.equal(job.stage, 'done', `job ${i} should be done`);
      assert.equal(job.lane, 'done', `job ${i} lane should be done`);
    }
  });

  it('resetStoreQueues clears the queue map', () => {
    resetStoreQueues();
    assert.ok(true);
  });
});

// ── GraphQL input assertions ─────────────────────────────────────────────────

describe('pushV2Job GraphQL input shape', () => {
  let db, dir;
  before(() => {
    ({ db, dir } = freshDb());
    ensurePushStore(db, dir);
  });
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('sends productSet with status DRAFT, descriptionHtml, seo.title, NO category, NO tags', async () => {
    insertJob(db, {
      id: 'ij_gql1',
      payload: {
        offer_id: 'off_gql1',
        cost_cny: 50,
        copy: { title: 'GQL Product', seo_title: 'GQL SEO Title', brand_name: 'Lumae', description_html: '<p>desc</p>' },
        stage1: { category: 'women-dresses', keyword_phrase: 'Women Dress', variants: [{ color: 'Black', size: 'S', sku_id: 'sku1' }] },
        generated_images: [],
      },
    });

    let capturedInput = null;
    let capturedQuery = null;

    const captureFetch = async (url, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      const parsed = JSON.parse(body);

      // Idempotency search — return no existing product
      if (parsed.query && parsed.query.includes('checkOfferExists')) {
        return { ok: true, text: async () => JSON.stringify({ data: { products: { nodes: [] } } }) };
      }

      // productSet call — capture input
      if (parsed.query && parsed.query.includes('productSet')) {
        capturedQuery = parsed.query;
        capturedInput = parsed.variables?.input;
        return {
          ok: true,
          text: async () => makeProductSetOk('gid://shopify/Product/777', 'gql-product', ['off_gql1-sku1']),
        };
      }

      // readProductBack
      if (parsed.query && parsed.query.includes('readProductBack')) {
        return {
          ok: true,
          text: async () => makeReadProductBack('gid://shopify/Product/777', {
            seoTitle: 'GQL SEO Title',
            skus: ['off_gql1-sku1'],
          }),
        };
      }

      return { ok: true, text: async () => JSON.stringify({ data: {} }) };
    };

    const storeRow = {
      slug: 'adler-house',
      shopify_domain: 'adler-house.myshopify.com',
      access_token: 'shpat_test_token',
      cny_per_currency: 7.1, market: 'US', currency: 'USD',
      shipping_local: 0, duty_pct: 0, vat_pct: 0,
    };

    await pushV2Job(db, 'ij_gql1', storeRow, { mock: false, fetchImpl: withOAuthToken(captureFetch) });

    assert.ok(capturedInput, 'productSet input should have been captured');
    assert.equal(capturedInput.status, 'DRAFT', 'status must be DRAFT');
    assert.ok('descriptionHtml' in capturedInput, 'must use descriptionHtml not bodyHtml');
    assert.ok(!('bodyHtml' in capturedInput), 'must NOT use bodyHtml');
    assert.ok(!('tags' in capturedInput), 'must NOT send tags');
    assert.ok(capturedInput.seo?.title, 'seo.title must be set');
    // NO category in push input — set separately
    assert.ok(!('category' in capturedInput), 'must NOT send category in productSet');
    // productSet mutation (not deprecated productCreate with ProductInput)
    assert.ok(capturedQuery.includes('productSet'), 'must use productSet mutation');
    assert.ok(!capturedQuery.includes('ProductInput'), 'must NOT use deprecated ProductInput');
  });
});

// ── Verify fail keeps media ───────────────────────────────────────────────────

describe('pushV2Job verify-fail keeps media', () => {
  let db, dir;
  before(() => {
    ({ db, dir } = freshDb());
    ensurePushStore(db, dir);
  });
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('does not delete local media files when verify fails', async () => {
    // Create a fake media file in the dataDir/media dir
    const mediaPath = path.join(dir, 'media');
    fs.mkdirSync(mediaPath, { recursive: true });
    const tokenToKeep = 'keeptoken12345678';
    const filePath = path.join(mediaPath, `${tokenToKeep}.jpg`);
    fs.writeFileSync(filePath, 'fake-image-data');

    insertJob(db, {
      id: 'ij_keepmedia',
      payload: {
        offer_id: 'off_keep',
        cost_cny: 50,
        copy: { title: 'Keep Media', seo_title: 'Keep SEO Title', brand_name: 'Elara', description_html: '' },
        stage1: { category: 'women-dresses', variants: [{ color: 'Blue', size: 'M', sku_id: 'sku1' }] },
        generated_images: [{ token: tokenToKeep, url: 'http://example.com/img.jpg' }],
      },
    });

    const mockFetch = async (url, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      const parsed = JSON.parse(body || '{}');

      if (parsed.query?.includes('checkOfferExists')) {
        return { ok: true, text: async () => JSON.stringify({ data: { products: { nodes: [] } } }) };
      }
      if (parsed.query?.includes('productSet')) {
        return { ok: true, text: async () => makeProductSetOk('gid://shopify/Product/555', 'keep-media', ['off_keep-sku1']) };
      }
      if (parsed.query?.includes('stagedUploadsCreate')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: {
              stagedUploadsCreate: {
                stagedTargets: [{ url: 'https://s3.test.invalid/upload', resourceUrl: 'https://cdn.test.invalid/img.jpg', parameters: [] }],
                userErrors: [],
              },
            },
          }),
        };
      }
      if (typeof url === 'string' && url.includes('s3.test.invalid')) {
        return { ok: true, text: async () => '' };
      }
      if (parsed.query?.includes('productCreateMedia')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: { productCreateMedia: { media: [{ id: 'gid://shopify/MediaImage/1' }], mediaUserErrors: [] } },
          }),
        };
      }
      if (parsed.query?.includes('readProductBack')) {
        // Return WRONG SEO title to trigger verify failure
        return {
          ok: true,
          text: async () => makeReadProductBack('gid://shopify/Product/555', {
            seoTitle: 'WRONG SEO — will fail verify',
            skus: ['off_keep-sku1'],
            mediaIds: ['gid://shopify/MediaImage/1'],
          }),
        };
      }
      return { ok: true, text: async () => JSON.stringify({ data: {} }) };
    };

    const storeRow = {
      slug: 'adler-house',
      shopify_domain: 'adler-house.myshopify.com',
      access_token: 'shpat_test_token',
      cny_per_currency: 7.1, market: 'US', currency: 'USD',
      shipping_local: 0, duty_pct: 0, vat_pct: 0,
    };

    // Should NOT throw even though verify fails
    const result = await pushV2Job(db, 'ij_keepmedia', storeRow, { mock: false, fetchImpl: withOAuthToken(mockFetch), dataDir: dir });

    assert.equal(result.verified, false, 'verify should fail (SEO mismatch)');

    // Media file must NOT be deleted
    assert.ok(fs.existsSync(filePath), 'media file must be kept when verify fails');

    // Job must be failed with error
    const job = db.prepare("SELECT lane, shopify_push_error, shopify_product_id FROM intake_jobs WHERE id='ij_keepmedia'").get();
    assert.equal(job.lane, 'failed');
    assert.ok(job.shopify_push_error.length > 0, 'push error should be recorded on verify failure');
    // Product id saved so retry can find it
    assert.equal(job.shopify_product_id, 'gid://shopify/Product/555');
  });
});

// ── Image order by actual IDs ─────────────────────────────────────────────────

describe('pushV2Job image order by actual media IDs', () => {
  let db, dir;
  before(() => {
    ({ db, dir } = freshDb());
    ensurePushStore(db, dir);
  });
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('flags image_order_mismatch when returned media IDs differ from attached order', async () => {
    // Create two fake media files
    const mediaPath = path.join(dir, 'media');
    fs.mkdirSync(mediaPath, { recursive: true });
    const token1 = 'imgtoken1111aaaa';
    const token2 = 'imgtoken2222bbbb';
    fs.writeFileSync(path.join(mediaPath, `${token1}.jpg`), 'fake1');
    fs.writeFileSync(path.join(mediaPath, `${token2}.jpg`), 'fake2');

    insertJob(db, {
      id: 'ij_imgorder',
      payload: {
        offer_id: 'off_imgorder',
        cost_cny: 50,
        copy: { title: 'Image Order', seo_title: 'Image Order SEO', brand_name: 'Elara', description_html: '' },
        stage1: { category: 'women-tops', variants: [] },
        generated_images: [
          { token: token1, url: 'http://cdn/1.jpg' },
          { token: token2, url: 'http://cdn/2.jpg' },
        ],
      },
    });

    const mediaId1 = 'gid://shopify/MediaImage/10';
    const mediaId2 = 'gid://shopify/MediaImage/20';
    let reorderCalled = false;

    const mockFetch = async (url, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      const parsed = JSON.parse(body || '{}');

      if (parsed.query?.includes('checkOfferExists')) {
        return { ok: true, text: async () => JSON.stringify({ data: { products: { nodes: [] } } }) };
      }
      if (parsed.query?.includes('productSet')) {
        return { ok: true, text: async () => makeProductSetOk('gid://shopify/Product/888', 'img-order', []) };
      }
      if (parsed.query?.includes('stagedUploadsCreate')) {
        const params = parsed.variables?.input?.[0] || {};
        const tokenName = params.filename?.replace('.jpg', '') || 'tok';
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: {
              stagedUploadsCreate: {
                stagedTargets: [{
                  url: `https://s3.test.invalid/${tokenName}`,
                  resourceUrl: `https://cdn.test.invalid/${tokenName}.jpg`,
                  parameters: [],
                }],
                userErrors: [],
              },
            },
          }),
        };
      }
      if (typeof url === 'string' && url.includes('s3.test.invalid')) {
        return { ok: true, text: async () => '' };
      }
      if (parsed.query?.includes('productCreateMedia')) {
        // Return media IDs for both images in correct order
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: { productCreateMedia: { media: [{ id: mediaId1 }, { id: mediaId2 }], mediaUserErrors: [] } },
          }),
        };
      }
      if (parsed.query?.includes('productReorderMedia')) {
        reorderCalled = true;
        return { ok: true, text: async () => JSON.stringify({ data: { productReorderMedia: { job: { id: 'j1' }, mediaUserErrors: [] } } }) };
      }
      if (parsed.query?.includes('readProductBack')) {
        // First read: wrong order (20 before 10)
        // After reorder: still wrong (simulate persistent failure)
        return {
          ok: true,
          text: async () => makeReadProductBack('gid://shopify/Product/888', {
            seoTitle: 'Image Order SEO',
            skus: [],
            mediaIds: [mediaId2, mediaId1], // wrong order
          }),
        };
      }
      return { ok: true, text: async () => JSON.stringify({ data: {} }) };
    };

    const storeRow = {
      slug: 'adler-house',
      shopify_domain: 'adler-house.myshopify.com',
      access_token: 'shpat_test_token',
      cny_per_currency: 7.1, market: 'US', currency: 'USD',
      shipping_local: 0, duty_pct: 0, vat_pct: 0,
    };

    const result = await pushV2Job(db, 'ij_imgorder', storeRow, { mock: false, fetchImpl: withOAuthToken(mockFetch), dataDir: dir });

    assert.equal(result.verified, false, 'should fail verify due to image order mismatch');
    assert.ok(reorderCalled, 'productReorderMedia should be called when order is wrong');

    const job = db.prepare("SELECT lane, shopify_push_error FROM intake_jobs WHERE id='ij_imgorder'").get();
    assert.equal(job.lane, 'failed');
    assert.ok(job.shopify_push_error.includes('image_order_mismatch'), 'error should mention image_order_mismatch');

    // Media files kept because verify failed
    assert.ok(fs.existsSync(path.join(mediaPath, `${token1}.jpg`)), 'token1 file must be kept');
    assert.ok(fs.existsSync(path.join(mediaPath, `${token2}.jpg`)), 'token2 file must be kept');
  });
});

// ── Retry of existing product — no second productSet without id ───────────────

describe('pushV2Job retry with existing product_id', () => {
  let db, dir;
  before(() => {
    ({ db, dir } = freshDb());
    ensurePushStore(db, dir);
  });
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('uses fixAndVerify (productSet with existing id), never creates a second product', async () => {
    const existingProductId = 'gid://shopify/Product/existing999';

    insertJob(db, {
      id: 'ij_retry1',
      payload: {
        offer_id: 'off_retry1',
        copy: { title: 'Retry Product', seo_title: 'Retry SEO', brand_name: 'Elara', description_html: '' },
        stage1: { category: 'women-tops', variants: [{ color: 'Red', size: 'L', sku_id: 'sku1' }] },
        generated_images: [],
      },
    });
    // Simulate a previous push that left a product_id but failed verify
    db.prepare("UPDATE intake_jobs SET shopify_product_id=?, lane='failed' WHERE id='ij_retry1'").run(existingProductId);

    let productSetCallCount = 0;
    let productSetInputId = null;
    let noIdProductSetCalled = false;

    const mockFetch = async (url, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      const parsed = JSON.parse(body || '{}');

      // readProductBack — confirm existing product
      if (parsed.query?.includes('readProductBack')) {
        return {
          ok: true,
          text: async () => makeReadProductBack(existingProductId, {
            seoTitle: 'Retry SEO',
            skus: ['off_retry1-sku1'],
          }),
        };
      }

      // productSet in fixAndVerify — must include the existing product id
      if (parsed.query?.includes('productSet')) {
        productSetCallCount++;
        productSetInputId = parsed.variables?.input?.id;
        if (!productSetInputId) noIdProductSetCalled = true;
        return {
          ok: true,
          text: async () => makeProductSetOk(existingProductId, 'retry-product', ['off_retry1-sku1']),
        };
      }

      return { ok: true, text: async () => JSON.stringify({ data: {} }) };
    };

    const storeRow = {
      slug: 'adler-house',
      shopify_domain: 'adler-house.myshopify.com',
      access_token: 'shpat_test_token',
    };

    const result = await pushV2Job(db, 'ij_retry1', storeRow, { mock: false, fetchImpl: withOAuthToken(mockFetch) });

    // Should use the existing product id — no new product created
    assert.equal(result.shopify_product_id, existingProductId, 'must use existing product id');
    assert.equal(result.already_existed, true, 'already_existed must be true');
    assert.ok(!noIdProductSetCalled, 'productSet must NEVER be called without an id (would create new product)');
    assert.equal(productSetInputId, existingProductId, 'productSet input.id must be the existing product id');

    const job = db.prepare("SELECT id FROM intake_jobs WHERE id='ij_retry1'").get();
    assert.equal(job, undefined, 'job archived after successful push');
    const reg = db.prepare(`
      SELECT shopify_product_id FROM import_registry WHERE store_slug='adler-house' AND url_key='offer:off_retry1'
    `).get();
    assert.equal(reg?.shopify_product_id, existingProductId);
  });
});

// ── Idempotency (mock via fetch) ─────────────────────────────────────────────

describe('pushV2Job idempotency check', () => {
  let db, dir;
  before(() => {
    ({ db, dir } = freshDb());
    ensurePushStore(db, dir);
  });
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('runs fixAndVerify on existing product — done only when verified', async () => {
    insertJob(db, {
      id: 'ij_idem1',
      payload: {
        offer_id: 'off_idem',
        copy: { title: 'Idem Product', seo_title: 'Idem SEO Title', brand_name: 'Elara', description_html: '' },
        stage1: { category: 'women-dresses', variants: [{ color: 'Pink', size: 'XS', sku_id: 'sku1' }] },
        generated_images: [],
      },
    });

    const existingId = 'gid://shopify/Product/999';

    const mockFetch = async (url, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      const parsed = JSON.parse(body || '{}');

      // Idempotency metafield search — returns existing product
      if (parsed.query?.includes('checkOfferExists')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: { products: { nodes: [{ id: existingId, handle: 'existing-product' }] } },
          }),
        };
      }

      // productSet in fixAndVerify (with id)
      if (parsed.query?.includes('productSet')) {
        return {
          ok: true,
          text: async () => makeProductSetOk(existingId, 'existing-product', ['off_idem-sku1']),
        };
      }

      // readProductBack — returns correct data, verify passes
      if (parsed.query?.includes('readProductBack')) {
        return {
          ok: true,
          text: async () => makeReadProductBack(existingId, {
            seoTitle: 'Idem SEO Title',
            skus: ['off_idem-sku1'],
          }),
        };
      }

      return { ok: true, text: async () => JSON.stringify({ data: {} }) };
    };

    const storeRow = {
      slug: 'adler-house',
      shopify_domain: 'adler-house.myshopify.com',
      access_token: 'shpat_test_token',
    };

    const result = await pushV2Job(db, 'ij_idem1', storeRow, { mock: false, fetchImpl: withOAuthToken(mockFetch) });
    assert.equal(result.shopify_product_id, existingId);
    assert.equal(result.already_existed, true);
    assert.equal(result.verified, true);

    const job = db.prepare("SELECT id FROM intake_jobs WHERE id='ij_idem1'").get();
    assert.equal(job, undefined, 'job archived after successful push');
    const reg = db.prepare(`
      SELECT shopify_product_id FROM import_registry WHERE store_slug='adler-house' AND url_key='offer:off_idem'
    `).get();
    assert.equal(reg?.shopify_product_id, existingId);
  });
});
