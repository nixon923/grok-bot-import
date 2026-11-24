/**
 * Round 9: SKU read-back matches the inventory item, review media order,
 * GMC stays on Adler House, variant renames and size order.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { deleteImportJob } from '../server/importv2/pipeline.js';
import { skusPresent, buildReviewMediaQueue, _test as pushTest } from '../server/importv2/shopifyPush.js';
import { addOptionValue, renameOptionValue } from '../server/importv2/variantEdit.js';
import { addProductToCollections, clearCollectionCache, gmcCollectionName } from '../server/importv2/shopifyCollections.js';

const { buildProductSetInput } = pushTest;

describe('push SKUs', () => {
  it('writes the same SKU on the variant and the inventory item', () => {
    const { input } = buildProductSetInput({
      cost_cny: 40,
      shopifyOptions: [
        { name: 'Color', values: [{ value: 'Black' }] },
        { name: 'Size', values: [{ value: 'M' }] },
      ],
      variantCombinations: [{ optionValues: ['Black', 'M'], skuId: '5754940085605', label: 'Black / M', price: 40 }],
    }, {}, { title: 'Coat', price: 49.99 }, '899243885022', 'Color', 'Size', {
      name: 'Adler House', market: 'US', currency: 'USD', cny_per_currency: 7.2,
    });
    const variant = input.variants[0];
    assert.equal(variant.sku, '899243885022-5754940085605');
    assert.equal(variant.inventoryItem.sku, variant.sku);
  });

  it('accepts a read-back that only has inventoryItem.sku', () => {
    const expected = ['899243885022-5754940085605', '899243885022-5754940085610'];
    const nodes = expected.map((sku) => ({ sku: null, inventoryItem: { sku } }));
    assert.deepEqual(skusPresent(expected, nodes), []);
    assert.deepEqual(skusPresent(expected, nodes.slice(0, 1)), ['899243885022-5754940085610']);
  });
});

describe('review media order', () => {
  it('queues the cropped generated image before the later gallery shot', () => {
    const queue = buildReviewMediaQueue({
      generated_images: [{
        url: '/m/pipeline/j/crop.jpg?v=3',
        file: '/data/crop.jpg',
        type: 'generated',
        colour: 'Black',
        source_url: '/m/aaaaaaaaaaaaaaaaaaaa',
      }],
      image_pipeline: {
        gallery: [{ id: 'late', url: 'https://cdn.example/b.jpg', file: '/data/b.jpg', type: 'product' }],
      },
    }, 'j');
    assert.deepEqual(queue.map((row) => row.filePath), ['/data/crop.jpg', '/data/b.jpg']);
  });
});

describe('collections', () => {
  it('keeps GMC on Adler House and off Adler Bay', async () => {
    assert.equal(gmcCollectionName('adler-house', 'GMC'), 'GMC');
    assert.equal(gmcCollectionName('adler-bay', 'GMC'), '');
    clearCollectionCache();
    const collections = [{ id: 'gid://shopify/Collection/4', title: 'GMC', handle: 'gmc' }];
    const gql = async (query, vars) => {
      if (String(query).includes('collections(')) {
        return { data: { collections: { pageInfo: { hasNextPage: false }, nodes: collections } } };
      }
      return { data: { collectionAddProducts: { collection: { id: vars.id }, userErrors: [] } } };
    };
    const house = await addProductToCollections(gql, 'adler-house', 'gid://p', { categoryTokens: [], autoGmcCollection: 'GMC' });
    clearCollectionCache();
    const bay = await addProductToCollections(gql, 'adler-bay', 'gid://p', { categoryTokens: [], autoGmcCollection: 'GMC' });
    assert.deepEqual(house.added, ['gid://shopify/Collection/4']);
    assert.deepEqual(bay.added, []);
  });
});

describe('variant names', () => {
  it('renames a colour on every variant and sorts sizes', () => {
    const payload = {
      shopifyOptions: [
        { name: 'Color', values: [{ value: 'Black' }] },
        { name: 'Size', values: [{ value: 'L' }, { value: '2XL' }, { value: 'S' }] },
      ],
      variantCombinations: [
        { optionValues: ['Black', 'L'], label: 'Black / L', skuId: 'black-l' },
        { optionValues: ['Black', '2XL'], label: 'Black / 2XL', skuId: 'black-2xl' },
        { optionValues: ['Black', 'S'], label: 'Black / S', skuId: 'black-s' },
      ],
    };
    addOptionValue(payload, { option: 'size', name: '10.5' });
    assert.deepEqual(payload.shopifyOptions[1].values.map((v) => v.value), ['10.5', 'S', 'L', '2XL']);
    const renamed = renameOptionValue(payload, { option: 'colour', from: 'Black', to: 'Ink' });
    assert.equal(renamed.ok, true);
    assert.ok(payload.variantCombinations.every((c) => c.optionValues[0] === 'Ink'));
    assert.equal(payload.variantCombinations[0].skuId, 'black-l');
  });
});

describe('delete import', () => {
  it('removes the job row', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r9-'));
    const db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    const stamp = new Date().toISOString();
    db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, lane, payload_json, created_at, updated_at)
      VALUES ('ij_del', 'https://example.com/p', 'del', 'adler-house', 'plugin', 'processed', 'ready', '{}', ?, ?)`).run(stamp, stamp);
    assert.equal(deleteImportJob(db, 'ij_del', { dataDir: dir }), true);
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM intake_jobs WHERE id='ij_del'`).get().n, 0);
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
