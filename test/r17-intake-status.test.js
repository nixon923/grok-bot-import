import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lookupOfferStores, _test } from '../server/importv2/importRegistry.js';

const { upsertImportRegistry, lookupImportedProduct } = _test;

describe('intake status: lookupOfferStores', () => {
  // Create a minimal in-memory DB mock
  function mockDb() {
    const jobs = [];
    const regs = [];
    return {
      prepare(sql) {
        return {
          all(...args) {
            if (sql.includes('intake_jobs')) {
              return jobs.filter((j) => args.some((a) => j.url_key === a || j.store_slug === a));
            }
            if (sql.includes('import_registry')) {
              return regs.filter((r) => args.some((a) => r.url_key === a || r.offer_id === a));
            }
            return [];
          },
          get(...args) {
            if (sql.includes('intake_jobs')) {
              return jobs.find((j) => args.some((a) => j.url_key === a || j.store_slug === a));
            }
            if (sql.includes('import_registry')) {
              return regs.find((r) => r.store_slug === args[0] && r.url_key === args[1]);
            }
            return null;
          },
          run() {},
        };
      },
      _jobs: jobs,
      _regs: regs,
    };
  }

  it('returns empty when offer not found', () => {
    const db = mockDb();
    const result = lookupOfferStores(db, '999');
    assert.deepEqual(result, []);
  });

  it('returns imported job info', () => {
    const db = mockDb();
    db._jobs.push({ store_slug: 'adler-house', lane: 'check', shopify_product_id: '', url_key: 'offer:123' });
    const result = lookupOfferStores(db, '123');
    assert.equal(result.length, 1);
    assert.equal(result[0].store_slug, 'adler-house');
    assert.equal(result[0].lane, 'check');
  });

  it('returns pushed status when shopify_product_id exists', () => {
    const db = mockDb();
    db._regs.push({ store_slug: 'adler-house', shopify_product_id: 'gid://shopify/Product/999', url_key: 'offer:456', offer_id: '456' });
    const result = lookupOfferStores(db, '456');
    assert.equal(result.length, 1);
    assert.ok(result[0].shopify_product_id);
  });

  it('merges registry and job data for same store', () => {
    const db = mockDb();
    db._jobs.push({ store_slug: 'adler-bay', lane: 'done', shopify_product_id: 'gid://123', url_key: 'offer:789' });
    db._regs.push({ store_slug: 'adler-bay', shopify_product_id: 'gid://123', url_key: 'offer:789', offer_id: '789' });
    const result = lookupOfferStores(db, '789');
    assert.equal(result.length, 1);
    assert.equal(result[0].store_slug, 'adler-bay');
    assert.ok(result[0].shopify_product_id);
  });

  it('returns multiple stores when product imported to both', () => {
    const db = mockDb();
    db._jobs.push({ store_slug: 'adler-house', lane: 'check', shopify_product_id: '', url_key: 'offer:100' });
    db._jobs.push({ store_slug: 'adler-bay', lane: 'done', shopify_product_id: 'gid://456', url_key: 'offer:100' });
    const result = lookupOfferStores(db, '100');
    assert.equal(result.length, 2);
    const slugs = result.map((r) => r.store_slug).sort();
    assert.deepEqual(slugs, ['adler-bay', 'adler-house']);
  });
});
