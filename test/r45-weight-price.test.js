/**
 * R45: weight change re-quotes this listing + every synced sibling (own store currency);
 * a price the user typed is a manual override that survives weight changes and sibling syncs.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, createStore } from '../server/db.js';
import { patchImportItem } from '../server/importv2/editItem.js';

let db;
let n = 0;

before(() => {
  db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r45-')) });
  for (const [slug, market] of [['t-us', 'US'], ['t-uk', 'UK'], ['t-de', 'DE']]) {
    createStore(db, { slug, name: slug, market });
  }
});

function seed(store_slug, urlKey, { payload = {}, lane = 'check', pushed = '' } = {}) {
  const id = `ij_r45_${++n}`;
  const stamp = new Date().toISOString();
  const base = {
    cost_cny: 100,
    weight_g: 300,
    tags: ['WOMEN', 'CLOTHING'],
    copy: { title: 'T', price: 1, sale_price: 1, compare_tier: 'deep' },
    ...payload,
  };
  db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, shopify_product_id, payload_json, created_at, updated_at)
    VALUES (?, 'https://detail.1688.com/offer/1.html', ?, ?, 'plugin', 'processed', ?, ?, ?, ?, ?, ?)`)
    .run(id, urlKey, store_slug, `ig_${urlKey}`, lane, pushed, JSON.stringify(base), stamp, stamp);
  return id;
}

const load = (id) => JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(id).payload_json);

describe('R45 weight → price', () => {
  it('weight change re-quotes self and every sibling, each in its own store currency', () => {
    const key = 'offer:r45a';
    const us = seed('t-us', key);
    const uk = seed('t-uk', key);
    const de = seed('t-de', key);
    const r = patchImportItem(db, us, { weight_g: 100 });
    assert.ok(r.ok);
    const light = { us: load(us), uk: load(uk), de: load(de) };
    for (const k of Object.keys(light)) assert.equal(light[k].weight_g, 100);
    assert.ok(light.us.copy.price > 1 && light.uk.copy.price > 1 && light.de.copy.price > 1, 'prices re-quoted');
    assert.ok(light.us.copy.compare_at > light.us.copy.price, 'compare-at re-derived');
    assert.ok(light.uk.copy.compare_at > light.uk.copy.price);

    patchImportItem(db, us, { weight_g: 2000 });
    const heavy = { us: load(us), uk: load(uk), de: load(de) };
    for (const k of Object.keys(heavy)) {
      assert.ok(heavy[k].copy.price > light[k].copy.price, `${k} price rises with weight`);
    }
    // Different currencies → different numbers (UK/DE are not a copy of the US price)
    assert.notEqual(heavy.uk.copy.price, heavy.us.copy.price);
    assert.notEqual(heavy.de.copy.price, heavy.us.copy.price);
  });

  it('weight change moves grouped variant prices even when combos carry supplier weights', () => {
    const key = 'offer:r45b';
    const combos = [
      { skuId: 'a', label: 'S', price: 100, weight: 250 },
      { skuId: 'b', label: 'M', price: 140, weight: 250 },
    ];
    const us = seed('t-us', key, { payload: { variantCombinations: combos } });
    patchImportItem(db, us, { weight_g: 300 }); // builds groups
    const before = load(us).variant_pricing;
    assert.ok(before?.groups?.length >= 2, 'grouped mode');
    patchImportItem(db, us, { weight_g: 1500 });
    const after = load(us).variant_pricing;
    assert.equal(after.groups.length, before.groups.length);
    after.groups.forEach((g, i) => {
      assert.equal(g.weight_g, 1500);
      assert.ok(g.price > before.groups[i].price, 'group price follows the new weight');
    });
  });
});

describe('R45 manual price wins', () => {
  it('typed price survives a weight change (self) and a sibling weight sync', () => {
    const key = 'offer:r45c';
    const us = seed('t-us', key);
    const uk = seed('t-uk', key);
    patchImportItem(db, uk, { price: 44.5 });
    assert.equal(load(uk).price_manual, true);

    // Weight changed on the US listing → UK sibling keeps its typed price, still gets the weight
    patchImportItem(db, us, { weight_g: 1200 });
    const sib = load(uk);
    assert.equal(sib.copy.price, 44.5);
    assert.equal(sib.weight_g, 1200);
    assert.ok(load(us).copy.price !== 44.5 && load(us).copy.price > 1, 'non-manual self still recalcs');

    // Weight changed on the manual listing itself → price stays
    patchImportItem(db, uk, { weight_g: 50 });
    assert.equal(load(uk).copy.price, 44.5);
    assert.equal(load(uk).weight_g, 50);
    // and a cost change doesn't clobber it either
    patchImportItem(db, uk, { cost_cny: 400 });
    assert.equal(load(uk).copy.price, 44.5);
    // unrelated edit (rebuilds variant pricing) doesn't clobber it
    patchImportItem(db, uk, { title: 'New title' });
    assert.equal(load(uk).copy.price, 44.5);
    for (const g of load(uk).variant_pricing?.groups || []) assert.equal(g.price, 44.5);
  });

  it('typed price overrides a recalculated one and a later weight change keeps it (single listing, grouped)', () => {
    const combos = [
      { skuId: 'a', label: 'S', price: 100, weight: 250 },
      { skuId: 'b', label: 'M', price: 140, weight: 250 },
    ];
    const us = seed('t-us', 'offer:r45d', { payload: { variantCombinations: combos } });
    patchImportItem(db, us, { weight_g: 300 });
    patchImportItem(db, us, { price: 39.99 });
    patchImportItem(db, us, { weight_g: 900 });
    const p = load(us);
    assert.equal(p.copy.price, 39.99);
    for (const g of p.variant_pricing.groups) {
      assert.equal(g.price, 39.99);
      assert.equal(g.weight_g, 900);
    }
  });

  it('a single group price typed in the group table is kept on weight change; other groups recalc', () => {
    const combos = [
      { skuId: 'a', label: 'S', price: 100, weight: 250 },
      { skuId: 'b', label: 'M', price: 140, weight: 250 },
    ];
    const us = seed('t-us', 'offer:r45e', { payload: { variantCombinations: combos } });
    patchImportItem(db, us, { weight_g: 300 });
    const g0 = load(us).variant_pricing.groups[0];
    const g1before = load(us).variant_pricing.groups[1].price;
    patchImportItem(db, us, { variant_group: { id: g0.id, price: 77.77 } });
    patchImportItem(db, us, { weight_g: 1800 });
    const groups = load(us).variant_pricing.groups;
    const kept = groups.find((g) => g.id === g0.id);
    assert.equal(kept.price, 77.77);
    assert.ok(groups.find((g) => g.id !== g0.id).price > g1before, 'other group recalculated');
  });

  it('Apply-to-all marks every group manual; weight change keeps them', () => {
    const combos = [
      { skuId: 'a', label: 'S', price: 100, weight: 250 },
      { skuId: 'b', label: 'M', price: 140, weight: 250 },
    ];
    const us = seed('t-us', 'offer:r45f', { payload: { variantCombinations: combos } });
    patchImportItem(db, us, { weight_g: 300 });
    patchImportItem(db, us, { variant_group_all: { price: 29 } });
    assert.equal(load(us).price_manual, true);
    patchImportItem(db, us, { weight_g: 1000 });
    for (const g of load(us).variant_pricing.groups) assert.equal(g.price, 29.99);
  });

  it('price_manual:false returns the listing to auto pricing', () => {
    const us = seed('t-us', 'offer:r45g');
    patchImportItem(db, us, { price: 12.34 });
    patchImportItem(db, us, { price_manual: false });
    const p = load(us);
    assert.equal(p.price_manual, false);
    assert.notEqual(p.copy.price, 12.34);
    patchImportItem(db, us, { weight_g: 700 });
    assert.ok(load(us).copy.price > 1);
  });

  it('pushed siblings are never touched by the weight sync', () => {
    const key = 'offer:r45h';
    const us = seed('t-us', key);
    const uk = seed('t-uk', key, { pushed: 'gid://shopify/Product/1', lane: 'done' });
    patchImportItem(db, us, { weight_g: 800 });
    const p = load(uk);
    assert.equal(p.weight_g, 300);
    assert.equal(p.copy.price, 1);
  });
});

describe('R45 current listing always re-quotes unless the user typed a price', () => {
  it('the listing being edited re-quotes on a weight change (no price_manual)', () => {
    const uk = seed('t-uk', 'offer:r45self');
    patchImportItem(db, uk, { weight_g: 300 });
    const mid = load(uk);
    assert.notEqual(mid.price_manual, true);
    const midPrice = mid.copy.price;
    assert.ok(midPrice > 1);
    patchImportItem(db, uk, { weight_g: 2000 });
    const after = load(uk);
    assert.ok(after.copy.price > midPrice, `self should re-quote, was ${midPrice} now ${after.copy.price}`);
    assert.notEqual(after.price_manual, true);
  });

  it('posting the same price (blur with no edit) does not set price_manual, so a later weight change still re-quotes', () => {
    const uk = seed('t-uk', 'offer:r45blur');
    patchImportItem(db, uk, { weight_g: 400 });
    const before = load(uk).copy.price;
    const r = patchImportItem(db, uk, { price: before });
    assert.ok(r.ok);
    assert.notEqual(load(uk).price_manual, true, 'same-price save must not lock the price');
    patchImportItem(db, uk, { weight_g: 1800 });
    assert.ok(load(uk).copy.price !== before, 'weight change still re-quotes after a no-op price save');
  });

  it('compare-tier buttons (49/30/10/None) do not set price_manual and do not block a later weight re-quote', () => {
    const uk = seed('t-uk', 'offer:r45tier');
    patchImportItem(db, uk, { weight_g: 400 });
    const before = load(uk).copy.price;
    for (const tier of ['mid', 'light', 'none', 'deep']) {
      patchImportItem(db, uk, { compare_tier: tier });
      assert.notEqual(load(uk).price_manual, true, `compare_tier=${tier} must not set price_manual`);
    }
    patchImportItem(db, uk, { weight_g: 1800 });
    assert.ok(load(uk).copy.price !== before, 'weight change still re-quotes after a compare-tier click');
  });
});
