/**
 * Import v2 — Catalog, triage, and AI Picks distribution tests.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import {
  upsertOffers, triageOffers, distributePicksFromTriage,
  listSupplierOffers, offerCounts,
} from '../server/importv2/catalog.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-iv2-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

const MOCK_OFFERS = [
  { offer_id: 'o1', supplier_url: 'https://1688.com/shop/1', title: '夏季连衣裙', title_en: 'Summer Floral Dress', image_url: 'https://img.com/1.jpg', price_cny: 68, sold: 500 },
  { offer_id: 'o2', supplier_url: 'https://1688.com/shop/1', title: '皮革手提包', title_en: 'Leather Tote Bag', image_url: 'https://img.com/2.jpg', price_cny: 120, sold: 200 },
  { offer_id: 'o3', supplier_url: 'https://1688.com/shop/2', title: '男士夹克', title_en: 'Winter Jacket for Men', image_url: 'https://img.com/3.jpg', price_cny: 150, sold: 80 },
  { offer_id: 'o4', supplier_url: 'https://1688.com/shop/2', title: '运动鞋', title_en: 'Running Sneakers', image_url: 'https://img.com/4.jpg', price_cny: 95, sold: 1200 },
  { offer_id: 'o5', supplier_url: 'https://1688.com/shop/3', title: '银色项链', title_en: 'Silver Necklace Pendant', image_url: 'https://img.com/5.jpg', price_cny: 25, sold: 50 },
];

describe('upsertOffers', () => {
  let db, dir;

  before(() => { ({ db, dir } = freshDb()); });
  after(() => cleanup(db, dir));

  it('inserts new offers', () => {
    const result = upsertOffers(db, MOCK_OFFERS);
    assert.equal(result.inserted, 5);
    assert.equal(result.updated, 0);
  });

  it('updates existing offers on re-upsert', () => {
    const result = upsertOffers(db, [{ ...MOCK_OFFERS[0], sold: 600 }]);
    assert.equal(result.updated, 1);
    assert.equal(result.inserted, 0);

    const offer = db.prepare('SELECT * FROM supplier_offers WHERE offer_id = ?').get('o1');
    assert.equal(offer.sold, 600);
  });

  it('marks already-imported offers', () => {
    // Simulate an existing import
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, created_at, updated_at)
      VALUES ('j_imported', 'https://1688.com', 'offer:o2', 'adler-house', '2024-01-01', '2024-01-01')
    `).run();

    const result = upsertOffers(db, [MOCK_OFFERS[1]]);
    assert.equal(result.imported, 1);

    const offer = db.prepare('SELECT * FROM supplier_offers WHERE offer_id = ?').get('o2');
    assert.equal(offer.status, 'imported');
  });
});

describe('triageOffers', () => {
  it('classifies department and season', () => {
    const stores = [{ slug: 'adler-house' }, { slug: 'adler-bay' }];
    const triaged = triageOffers(MOCK_OFFERS, stores);

    assert.equal(triaged.length, 5);

    // Dress → women
    const dress = triaged.find((t) => t.offer_id === 'o1');
    assert.equal(dress.department, 'women');
    assert.equal(dress.season, 'summer');

    // Bag → bags
    const bag = triaged.find((t) => t.offer_id === 'o2');
    assert.equal(bag.department, 'bags');

    // Jacket → men
    const jacket = triaged.find((t) => t.offer_id === 'o3');
    assert.equal(jacket.department, 'men');
    assert.equal(jacket.season, 'winter');

    // Sneakers → shoes
    const shoe = triaged.find((t) => t.offer_id === 'o4');
    assert.equal(shoe.department, 'shoes');

    // Necklace → jewelry
    const necklace = triaged.find((t) => t.offer_id === 'o5');
    assert.equal(necklace.department, 'jewelry');

    // Each has scores per store
    for (const t of triaged) {
      assert.ok(typeof t.scores['adler-house'] === 'number');
      assert.ok(typeof t.scores['adler-bay'] === 'number');
      assert.ok(t.scores['adler-house'] >= 0 && t.scores['adler-house'] <= 1);
    }
  });
});

describe('distributePicksFromTriage', () => {
  let db, dir;

  before(() => {
    ({ db, dir } = freshDb());
    upsertOffers(db, MOCK_OFFERS);
  });
  after(() => cleanup(db, dir));

  it('distributes picks per store', () => {
    const stores = [{ slug: 'adler-house' }, { slug: 'adler-bay' }];
    const triaged = triageOffers(MOCK_OFFERS, stores);

    const storeRules = {
      'adler-house': { picks_per_week: 3 },
      'adler-bay': { picks_per_week: 2 },
    };

    const { distributed } = distributePicksFromTriage(db, triaged, storeRules);
    assert.ok(distributed['adler-house'] <= 3);
    assert.ok(distributed['adler-bay'] <= 2);
    assert.ok(distributed['adler-house'] > 0);
  });
});

describe('listSupplierOffers', () => {
  let db, dir;

  before(() => {
    ({ db, dir } = freshDb());
    upsertOffers(db, MOCK_OFFERS);
  });
  after(() => cleanup(db, dir));

  it('lists all offers', () => {
    const offers = listSupplierOffers(db);
    assert.equal(offers.length, 5);
  });

  it('filters by status', () => {
    const offers = listSupplierOffers(db, { status: 'new' });
    assert.ok(offers.every((o) => o.status === 'new'));
  });

  it('respects limit', () => {
    const offers = listSupplierOffers(db, { limit: 2 });
    assert.equal(offers.length, 2);
  });
});

describe('offerCounts', () => {
  let db, dir;

  before(() => {
    ({ db, dir } = freshDb());
    upsertOffers(db, MOCK_OFFERS);
  });
  after(() => cleanup(db, dir));

  it('returns counts by status', () => {
    const counts = offerCounts(db);
    assert.ok(counts.new >= 5);
  });
});

describe('mock scan fixture', () => {
  it('fixture data has required fields', () => {
    for (const offer of MOCK_OFFERS) {
      assert.ok(offer.offer_id, 'offer_id required');
      assert.ok(offer.title, 'title required');
      assert.ok(typeof offer.price_cny === 'number');
    }
  });
});
