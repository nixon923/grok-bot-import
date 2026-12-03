/**
 * R46: the low-landed retail floor ($29.99 when landed < $12) is USD-only.
 * GBP, EUR and other currencies are not floored. A manual price is never floored.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, createStore } from '../server/db.js';
import { quoteFromCogs, quoteFromCogsV2 } from '../server/pricing.js';
import { applyLowPriceFloor, LOW_PRICE_FLOOR, resolveStoreCurrency } from '../server/charmPricing.js';
import { patchImportItem } from '../server/importv2/editItem.js';

const usd = { currency: 'USD', market: 'US' };
const gbp = { currency: 'GBP', market: 'UK' };
const eur = { currency: 'EUR', market: 'DE' };

describe('R46 low-landed floor is per currency', () => {
  it('keeps the floor table keyed by currency (USD only today)', () => {
    assert.equal(LOW_PRICE_FLOOR.USD.maxLanded, 12);
    assert.equal(LOW_PRICE_FLOOR.USD.price, 29.99);
    assert.equal(LOW_PRICE_FLOOR.GBP, undefined);
    assert.equal(LOW_PRICE_FLOOR.EUR, undefined);
    assert.equal(resolveStoreCurrency({ market: 'UK' }), 'GBP');
    assert.equal(resolveStoreCurrency({ market: 'DE' }), 'EUR');
    assert.equal(resolveStoreCurrency({ market: 'US' }), 'USD');
  });

  it('USD landed under 12 floors to 29.99 (v1 and v2)', () => {
    assert.equal(quoteFromCogsV2(8, usd).price, 29.99);
    assert.equal(quoteFromCogsV2(11.99, usd).price, 29.99);
    assert.equal(quoteFromCogs(8, usd).price, 29.99);
    assert.equal(quoteFromCogs(11.99, {}).price, 29.99); // empty store defaults to USD
  });

  it('GBP and EUR landed under 12 are not floored to 29.99 (v1 and v2)', () => {
    const gbpV2 = quoteFromCogsV2(8, gbp).price;
    const eurV2 = quoteFromCogsV2(8, eur).price;
    const gbpV1 = quoteFromCogs(8, gbp).price;
    const eurV1 = quoteFromCogs(8, eur).price;
    assert.ok(gbpV2 > 0 && gbpV2 < 29.99, `GBP v2 should be charm-priced, got ${gbpV2}`);
    assert.ok(eurV2 > 0 && eurV2 < 29.99, `EUR v2 should be charm-priced, got ${eurV2}`);
    assert.ok(gbpV1 > 0 && gbpV1 < 29.99, `GBP v1 should be charm-priced, got ${gbpV1}`);
    assert.ok(eurV1 > 0 && eurV1 < 29.99, `EUR v1 should be charm-priced, got ${eurV1}`);
    // 8 / 0.34 ≈ 23.53 → 23.99 in v2
    assert.equal(gbpV2, 23.99);
    assert.equal(eurV2, 23.99);
  });

  it('a manual price is never floored', () => {
    assert.equal(applyLowPriceFloor(9.5, 8, usd, { priceManual: true }), 9.5);
    assert.equal(applyLowPriceFloor(9.5, 8, usd, { priceManual: false }), 29.99);
  });
});

describe('R46 manual price survives a requote that would have been floored', () => {
  let db;
  let n = 0;
  before(() => {
    db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r46-')) });
    for (const [slug, market] of [['t-us', 'US'], ['t-uk', 'UK'], ['t-de', 'DE']]) {
      createStore(db, { slug, name: slug, market });
    }
  });
  function seed(store_slug, urlKey, payload = {}) {
    const id = `ij_r46_${++n}`;
    const stamp = new Date().toISOString();
    const base = {
      cost_cny: 40,
      weight_g: 200,
      tags: ['WOMEN', 'CLOTHING'],
      copy: { title: 'T', price: 1, sale_price: 1, compare_tier: 'deep' },
      ...payload,
    };
    db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, shopify_product_id, payload_json, created_at, updated_at)
      VALUES (?, 'https://detail.1688.com/offer/1.html', ?, ?, 'plugin', 'processed', ?, 'check', '', ?, ?, ?)`)
      .run(id, urlKey, store_slug, `ig_${urlKey}`, JSON.stringify(base), stamp, stamp);
    return id;
  }
  const load = (id) => JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(id).payload_json);

  it('a typed UK price under 10 is kept after a weight change (never snapped to 29.99)', () => {
    const uk = seed('t-uk', 'offer:r46m');
    patchImportItem(db, uk, { price: 8.5 });
    assert.equal(load(uk).price_manual, true);
    patchImportItem(db, uk, { weight_g: 80 });
    assert.equal(load(uk).copy.price, 8.5);
    assert.notEqual(load(uk).copy.price, 29.99);
  });

  it('an auto US listing with a low landed cost is floored to 29.99; the UK sibling is not', () => {
    const key = 'offer:r46sib';
    const us = seed('t-us', key);
    const uk = seed('t-uk', key);
    // A very light / cheap item: landed often falls under $12.
    patchImportItem(db, us, { cost_cny: 30, weight_g: 50 });
    const usP = load(us).copy.price;
    const ukP = load(uk).copy.price;
    assert.equal(usP, 29.99);
    assert.ok(ukP > 0 && ukP !== 29.99, `UK sibling must not inherit the USD floor, got ${ukP}`);
  });
});
