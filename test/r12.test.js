/**
 * Round 12: English send names, colour words, tray vs gallery, tab counts, offer badge.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { englishizeListing } from '../server/importv2/listingText.js';
import { deriveSupplierTray, currentImageUrl, stampColourPicks } from '../server/importv2/colourMatch.js';
import { jobTab } from '../server/importv2/reviewQueue.js';
import { lookupOfferStores } from '../server/importv2/importRegistry.js';
import { laneCountsV2 } from '../server/importv2/pipeline.js';

describe('round 12 names and tray', () => {
  it('maps Coffee color to Brown and drops a Chinese option the dictionary cannot translate', () => {
    const payload = englishizeListing({
      title: 'Coat',
      shopifyOptions: [{
        name: 'Color',
        values: [
          { value: 'Coffee color', display: 'Coffee color' },
          { value: '未译色号甲', raw: '未译色号甲' },
        ],
      }],
      variantCombinations: [
        { optionValues: ['Coffee color'], skuId: 'a' },
        { optionValues: ['未译色号甲'], skuId: 'b' },
      ],
    });
    const names = payload.shopifyOptions[0].values.map((v) => v.value);
    assert.deepEqual(names, ['Brown']);
    assert.equal(payload.variantCombinations.length, 1);
    assert.equal(payload.variantCombinations[0].optionValues[0], 'Brown');
  });

  it('keeps an English display name ahead of the Chinese raw value', () => {
    const payload = englishizeListing({
      title: 'Coat',
      shopifyOptions: [{ name: '颜色', values: [{ value: '酒红', raw: '酒红', display: 'Wine' }] }],
      variantCombinations: [{ optionValues: ['酒红'], skuId: '1' }],
    });
    assert.equal(payload.shopifyOptions[0].values[0].value, 'Burgundy');
    assert.equal(payload.variantCombinations[0].optionValues[0], 'Burgundy');
  });

  it('hides a supplier image once the gallery holds the same source', () => {
    const tray = deriveSupplierTray(
      [{ id: 'a', url: 'https://cbu01.alicdn.com/img/O1CN01ABCDEF.jpg' }, { id: 'b', url: 'https://cbu01.alicdn.com/img/O1CN02ZZZZZZ.jpg' }],
      [{ id: 'a', url: '/m/pipeline/job/a.jpg', source_url: 'https://cbu01.alicdn.com/img/O1CN01ABCDEF.jpg' }],
    );
    assert.deepEqual(tray.map((img) => img.id), ['b']);
  });

  it('resolves a colour thumbnail from the cropped gallery copy', () => {
    const payload = {
      shopifyOptions: [{ name: 'Color', values: [{ value: 'Brown', imageUrl: 'https://cbu01.alicdn.com/img/O1CN01ABCDEF.jpg' }] }],
      image_pipeline: {
        gallery: [{
          id: 'g1',
          url: '/m/pipeline/job/g1.jpg',
          pipeline_url: '/m/pipeline/job/g1.jpg',
          source_url: 'https://cbu01.alicdn.com/img/O1CN01ABCDEF.jpg',
        }],
      },
    };
    stampColourPicks(payload);
    assert.equal(payload.image_pipeline.gallery[0].colour, 'Brown');
    assert.equal(currentImageUrl('https://cbu01.alicdn.com/img/O1CN01ABCDEF.jpg', payload), '/m/pipeline/job/g1.jpg');
  });
});

describe('round 12 counts and offer lookup', () => {
  it('puts flagged review jobs in In Progress, matching the list', () => {
    assert.equal(jobTab({ lane: 'ready', flags_json: '[]' }), 'review');
    assert.equal(jobTab({ lane: 'ready', flags_json: '[{"type":"soft","code":"few_images"}]' }), 'progress');
    assert.equal(jobTab({ lane: 'failed', flags_json: '[]' }), 'progress');
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE intake_jobs (
      id TEXT, url TEXT, url_key TEXT, store_slug TEXT, source TEXT, stage TEXT, lane TEXT,
      payload_json TEXT, flags_json TEXT, created_at TEXT, updated_at TEXT
    )`);
    const stamp = '2026-01-01T00:00:00.000Z';
    const insert = db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, lane, payload_json, flags_json, created_at, updated_at)
      VALUES (?, ?, ?, 'adler-house', 'plugin', 'processed', ?, '{}', ?, ?, ?)`);
    insert.run('clean', 'https://t/1', 'a', 'ready', '[]', stamp, stamp);
    insert.run('flagged', 'https://t/2', 'b', 'ready', '[{"type":"soft"}]', stamp, stamp);
    const counts = laneCountsV2(db, 'adler-house');
    assert.equal(counts.review, 1);
    assert.equal(counts.in_progress, 1);
  });

  it('lists pushed stores for an offer id', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE intake_jobs (
      id TEXT, store_slug TEXT, lane TEXT, shopify_product_id TEXT, url_key TEXT
    )`);
    db.exec(`CREATE TABLE import_registry (
      store_slug TEXT, url_key TEXT, offer_id TEXT, shopify_product_id TEXT, source_url TEXT, updated_at TEXT
    )`);
    db.prepare(`INSERT INTO intake_jobs (id, store_slug, lane, shopify_product_id, url_key) VALUES ('j', 'adler-house', 'done', 'gid://shopify/Product/9', 'offer:1089')`).run();
    const rows = lookupOfferStores(db, '1089');
    assert.equal(rows[0].store_slug, 'adler-house');
    assert.equal(rows[0].shopify_product_id, 'gid://shopify/Product/9');
  });
});
