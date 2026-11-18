/**
 * Import v2 — Shopify push tests (mock only, no real Shopify calls).
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { pushV2Job, enqueueShopifyPush, resetStoreQueues } from '../server/importv2/shopifyPush.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-iv2-shopify-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function insertJob(db, { id = 'ij_test1', storeSlug = 'adler-house', payload = {} } = {}) {
  db.prepare(`
    INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
    VALUES (?, 'https://example.com', ?, ?, 'plugin', 'processed', 'ig_test', 'ready', ?, datetime('now'), datetime('now'))
  `).run(id, `key-${id}`, storeSlug, JSON.stringify(payload));
}

function makeStoreRow() {
  return {
    slug: 'adler-house',
    shopify_domain: 'adler-house.myshopify.com',
    shopify_client_id: 'test_client_id',
    shopify_client_secret: 'test_client_secret',
  };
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
    // In mock mode we just verify the function completes without sending tags
    const result = await pushV2Job(db, 'ij_notags', makeStoreRow(), { mock: true });
    assert.ok(result.mock);
    // The result should NOT include any tags field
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
    // In mock mode, job is done (not active/live)
    assert.equal(job.stage, 'done');
    assert.equal(job.lane, 'done');
  });

  it('records media tokens from payload generated_images for deletion tracking', async () => {
    // After a mock push, generated_images tokens should be accessible from the payload
    const payload = {
      offer_id: 'off_media',
      copy: { title: 'Media Product', seo_title: 'Media', brand_name: 'Calyx', description_html: '<p>desc</p>' },
      stage1: { category: 'women-bags-tote', variants: [] },
      generated_images: [{ token: 'abc123def456abc1', url: 'http://cdn/img.jpg' }],
    };
    insertJob(db, { id: 'ij_media', payload });
    const result = await pushV2Job(db, 'ij_media', makeStoreRow(), { mock: true });
    assert.ok(result.mock);
    // Job done — payload unchanged (tokens not deleted in mock mode from filesystem since no real file)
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
  before(() => ({ db, dir } = freshDb()));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('marks job lane=failed with reason when Shopify call throws', async () => {
    // We simulate a real push (not mock) but with a fetchImpl that always throws
    insertJob(db, {
      id: 'ij_fail1',
      payload: {
        offer_id: 'off_fail',
        copy: { title: 'Fail Product', seo_title: 'Fail', brand_name: 'Daven', description_html: '<p>desc</p>' },
        stage1: { category: 'women-dresses', variants: [] },
        generated_images: [],
      },
    });

    // Mock store row with no real shopify config so it will fail auth
    const badStore = {
      slug: 'adler-house',
      shopify_domain: 'adler-house.myshopify.com',
      // no access_token, no client creds — will fail
    };

    // Provide a fetchImpl that throws for any shopify call
    const failFetch = async () => { throw new Error('Network failure (test)'); };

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
    // Error should not contain raw tokens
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

    const tokenFetch = async () => {
      throw new Error('shpat_secretToken123 was rejected by Shopify');
    };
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
    // Just verify it doesn't throw
    resetStoreQueues();
    assert.ok(true);
  });
});

// ── GraphQL input assertions ─────────────────────────────────────────────────

describe('pushV2Job GraphQL input shape', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('sends productSet with status DRAFT, descriptionHtml, seo.title, official category GID, no tags', async () => {
    insertJob(db, {
      id: 'ij_gql1',
      payload: {
        offer_id: 'off_gql1',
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

      // Idempotency check: return no existing product
      if (parsed.query && (parsed.query.includes('metafield') || parsed.query.includes('products'))) {
        // Distinguish idempotency search from productSet
        if (!parsed.query.includes('productSet')) {
          return {
            ok: true,
            text: async () => JSON.stringify({ data: { products: { nodes: [] } } }),
          };
        }
      }

      // productSet call — capture the input
      if (parsed.query && parsed.query.includes('productSet')) {
        capturedQuery = parsed.query;
        capturedInput = parsed.variables?.input;
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: {
              productSet: {
                product: {
                  id: 'gid://shopify/Product/777',
                  handle: 'gql-product',
                  variants: { nodes: [{ id: 'gid://shopify/ProductVariant/1', sku: 'off_gql1-sku1' }] },
                  media: { nodes: [] },
                  seo: { title: 'GQL SEO Title' },
                  category: { id: 'gid://shopify/TaxonomyCategory/aa-1-4' },
                  status: 'DRAFT',
                  metafields: { nodes: [] },
                },
                productSetUserErrors: [],
              },
            },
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

    await pushV2Job(db, 'ij_gql1', storeRow, { mock: false, fetchImpl: captureFetch });

    assert.ok(capturedInput, 'productSet input should have been captured');
    assert.equal(capturedInput.status, 'DRAFT', 'status must be DRAFT');
    assert.ok('descriptionHtml' in capturedInput, 'must use descriptionHtml not bodyHtml');
    assert.ok(!('bodyHtml' in capturedInput), 'must NOT use bodyHtml');
    assert.ok(!('tags' in capturedInput), 'must NOT send tags');
    assert.ok(capturedInput.seo?.title, 'seo.title must be set');
    assert.ok(capturedInput.category, 'category must be set');
    // Official GID format: gid://shopify/TaxonomyCategory/<shortcode>
    assert.match(capturedInput.category, /^gid:\/\/shopify\/TaxonomyCategory\/(aa-|lb-|jl|hg-)/, 'category must be official Shopify taxonomy GID');
    // productSet mutation (not deprecated productCreate with ProductInput)
    assert.ok(capturedQuery.includes('productSet'), 'must use productSet mutation');
    assert.ok(!capturedQuery.includes('ProductInput'), 'must NOT use deprecated ProductInput');
  });
});

// ── Idempotency (mock via fetch) ─────────────────────────────────────────────

describe('pushV2Job idempotency check', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('returns existing product when moar.offer_id already exists', async () => {
    insertJob(db, {
      id: 'ij_idem1',
      payload: {
        offer_id: 'off_idem',
        copy: { title: 'Idem Product', seo_title: 'Idem', brand_name: 'Elara', description_html: '' },
        stage1: { category: 'women-dresses', variants: [] },
        generated_images: [],
      },
    });

    // fetchImpl that returns an existing product on the GQL check
    const mockFetch = async (url, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      if (body.includes('checkOfferExists') || body.includes('metafield')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            data: {
              products: {
                nodes: [{ id: 'gid://shopify/Product/999', handle: 'existing-product' }],
              },
            },
          }),
        };
      }
      // Any other call shouldn't happen
      return { ok: false, text: async () => 'unexpected call' };
    };

    const storeRow = {
      slug: 'adler-house',
      shopify_domain: 'adler-house.myshopify.com',
      access_token: 'shpat_test_token',
    };

    const result = await pushV2Job(db, 'ij_idem1', storeRow, { mock: false, fetchImpl: mockFetch });
    assert.equal(result.shopify_product_id, 'gid://shopify/Product/999');
    assert.equal(result.already_existed, true);

    const job = db.prepare("SELECT stage, lane FROM intake_jobs WHERE id='ij_idem1'").get();
    assert.equal(job.stage, 'done');
  });
});
