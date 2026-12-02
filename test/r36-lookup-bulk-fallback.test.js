import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ensureLookupSchema } from '../server/lookup/schema.js';
import {
  isBulkAccessDenied,
  throttleWaitMs,
  runFullSync,
  getSyncState,
} from '../server/lookup/sync.js';

process.env.NODE_ENV = 'test';

const PROD_BULK_ERROR = 'GraphQL error: Access denied for bulkOperationRunQuery field. Required access: see https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries#enabling-access-to-bulk-operations.';

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS stores (
      slug TEXT PRIMARY KEY, name TEXT DEFAULT '', shopify_domain TEXT DEFAULT '',
      access_token_enc TEXT DEFAULT '', shopify_client_id_enc TEXT DEFAULT '',
      shopify_client_secret_enc TEXT DEFAULT '', shopify_scopes TEXT DEFAULT '',
      market TEXT DEFAULT 'US', language TEXT DEFAULT 'en',
      currency TEXT DEFAULT 'USD', currency_symbol TEXT DEFAULT '$',
      created_at TEXT DEFAULT '', updated_at TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS candidates (
      id TEXT PRIMARY KEY, store_slug TEXT DEFAULT '',
      supplier_url TEXT DEFAULT '', keyword_title TEXT DEFAULT '',
      status TEXT DEFAULT 'candidate', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, candidate_id TEXT DEFAULT '',
      store_slug TEXT DEFAULT '', status TEXT DEFAULT '',
      shopify_product_id TEXT DEFAULT '',
      created_at TEXT DEFAULT '', updated_at TEXT DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS import_registry (
      id INTEGER PRIMARY KEY,
      store_slug TEXT DEFAULT '', url_key TEXT DEFAULT '',
      source_url TEXT DEFAULT '', offer_id TEXT DEFAULT '',
      shopify_product_id TEXT DEFAULT '',
      created_at TEXT DEFAULT '', updated_at TEXT DEFAULT ''
    );
  `);
  ensureLookupSchema(db);
  return db;
}

function fakeStore(slug = 'adler-bay') {
  return { slug, shopify_domain: 'dbsn1p-tm.myshopify.com', access_token: 'shpua_test' };
}

function productPage({ hasNextPage = false, endCursor = null, id = '111', title = 'Wool Coat' } = {}) {
  return {
    data: {
      products: {
        pageInfo: { hasNextPage, endCursor },
        edges: [{
          node: {
            id: `gid://shopify/Product/${id}`,
            handle: 'wool-coat',
            title,
            status: 'ACTIVE',
            vendor: 'Adler Bay',
            updatedAt: '2026-12-01T00:00:00Z',
            featuredImage: { url: 'https://cdn.example/a.jpg' },
            variants: { edges: [{ node: { sku: 'SKU1' } }] },
            metafields: { edges: [] },
          },
        }],
      },
    },
    extensions: {
      cost: {
        requestedQueryCost: 20,
        throttleStatus: { currentlyAvailable: 1000, restoreRate: 50, maximumAvailable: 1000 },
      },
    },
  };
}

describe('isBulkAccessDenied', () => {
  it('matches the exact production error text', () => {
    assert.equal(isBulkAccessDenied(new Error(PROD_BULK_ERROR)), true);
  });

  it('matches a bare Access denied bulkOperationRunQuery message', () => {
    assert.equal(isBulkAccessDenied('Access denied for bulkOperationRunQuery field.'), true);
  });

  it('is false for unrelated GraphQL errors', () => {
    assert.equal(isBulkAccessDenied(new Error('GraphQL error: Throttled')), false);
    assert.equal(isBulkAccessDenied(new Error('Store is not connected to Shopify')), false);
  });
});

describe('throttleWaitMs', () => {
  it('returns 0 when enough points are available', () => {
    assert.equal(throttleWaitMs({ currentlyAvailable: 200, restoreRate: 50 }, 20), 0);
  });

  it('waits until requested cost plus a small buffer can restore', () => {
    const ms = throttleWaitMs({ currentlyAvailable: 10, restoreRate: 50 }, 100);
    // need 100, short 90, 90/50 s = 1800ms + 50 buffer
    assert.equal(ms, 1850);
  });

  it('returns 0 when throttle info is missing', () => {
    assert.equal(throttleWaitMs(null, 100), 0);
  });
});

describe('runFullSync falls back when bulk queries are denied', () => {
  it('pages products via normal GraphQL and indexes them', async () => {
    const db = makeDb();
    const queries = [];
    const mockFetch = async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : {};
      const q = String(body.query || '');
      queries.push(q);
      if (q.includes('bulkOperationRunQuery')) {
        return {
          ok: true,
          text: async () => JSON.stringify({
            errors: [{
              message: 'Access denied for bulkOperationRunQuery field. Required access: see https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries#enabling-access-to-bulk-operations.',
            }],
          }),
        };
      }
      if (q.includes('products(')) {
        const first = !queries.some((prev, i) => i < queries.length - 1 && prev.includes('products('));
        if (first) return { ok: true, text: async () => JSON.stringify(productPage({ hasNextPage: true, endCursor: 'c1', id: '111', title: 'Wool Coat' })) };
        return { ok: true, text: async () => JSON.stringify(productPage({ hasNextPage: false, id: '222', title: 'Linen Shirt' })) };
      }
      throw new Error(`unexpected query: ${q.slice(0, 120)}`);
    };

    const result = await runFullSync(db, 'adler-bay', fakeStore(), mockFetch);
    assert.equal(result.method, 'paged');
    assert.ok(queries.some((q) => q.includes('bulkOperationRunQuery')));
    assert.equal(queries.filter((q) => q.includes('products(')).length, 2);
    assert.ok(queries.some((q) => q.includes('first: 250')));
    assert.ok(!queries.some((q) => q.includes('currentBulkOperation')));

    const rows = db.prepare('SELECT shopify_product_id, title FROM product_link_index WHERE store_slug = ? ORDER BY shopify_product_id').all('adler-bay');
    assert.equal(rows.length, 2);
    assert.equal(rows[0].shopify_product_id, '111');
    assert.equal(rows[1].title, 'Linen Shirt');

    const state = getSyncState(db, 'adler-bay');
    assert.ok(state.last_sync_at);
    assert.equal(state.sync_error, '');
    assert.equal(state.product_count, 2);
  });

  it('does not fall back on unrelated GraphQL errors', async () => {
    const db = makeDb();
    let paged = 0;
    const mockFetch = async (url, init = {}) => {
      const q = String(JSON.parse(init.body || '{}').query || '');
      if (q.includes('bulkOperationRunQuery')) {
        return { ok: true, text: async () => JSON.stringify({ errors: [{ message: 'Internal error' }] }) };
      }
      if (q.includes('products(')) paged++;
      return { ok: true, text: async () => JSON.stringify({ data: {} }) };
    };
    await assert.rejects(
      () => runFullSync(db, 'adler-bay', fakeStore(), mockFetch),
      /Internal error/,
    );
    assert.equal(paged, 0);
  });
});
