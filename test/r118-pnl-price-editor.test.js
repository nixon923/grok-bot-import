// R118 — Product prices editor: the desk recomputes cost %, profit, break-even
// ROAS and compare-at while you type, with the same pure maths the server uses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { compareFor, stepCharm, suggestPrice, unitEconomics } from '../server/pnl/desk/priceMath.js';
import * as products from '../server/pnl/desk/products.js';

const slug = 'adler-house';

test('priceMath is the same maths products.js exports', () => {
  assert.equal(products.unitEconomics, unitEconomics);
  assert.equal(products.compareFor, compareFor);
  assert.equal(products.suggestPrice, suggestPrice);
});

test('− / + step to the next charm price', () => {
  assert.equal(stepCharm(49.99, 1), 54.99);
  assert.equal(stepCharm(49.99, -1), 44.99);
  assert.equal(stepCharm(52, 1), 54.99);
  assert.equal(stepCharm(52, -1), 49.99);
  assert.equal(stepCharm(4.99, -1), 4.99);
});

test('a looser cost target gives a lower price, and break-even ROAS follows', () => {
  const cost = 25;
  const at30 = suggestPrice(cost, 0.3);
  const at35 = suggestPrice(cost, 0.35);
  assert.ok(at35 < at30, `${at35} < ${at30}`);
  assert.ok(unitEconomics(at35, cost).be_roas > unitEconomics(at30, cost).be_roas);
});

test('compare-at keeps the % off, goes up only, ≤ 50% off', () => {
  assert.equal(compareFor(54.99, 49.99, 80), 90); // 37.5% off kept, up to the next $5
  assert.equal(compareFor(64.99, 49.99, 100), 129); // 50% cap: whole dollar ending in 9
  assert.equal(compareFor(44.99, 49.99, 80), 80); // a lower price keeps the old compare-at
  assert.equal(compareFor(49.99, 49.99, null), null);
  assert.ok(compareFor(84.99, 49.99, 99) <= 84.99 * 2);
});

test('product rows carry gross_up and compare_at_now for the desk', async () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r118-')) });
  db.prepare(`INSERT INTO pnl_orders (store_slug, order_id, name, name_key, day, created_at, channel, net, total, cancelled_at, fulfilled_at, unit_cost, fees_real, gateway)
    VALUES (?, 'o1', '#AH1', 'AH1', '2026-12-03', '2026-12-03T10:00:00Z', 'online', 50, 60, '', '', 20, 0, 'shopify_payments')`).run(slug);
  db.prepare("INSERT INTO pnl_order_lines (store_slug, order_id, idx, product_id, product_title, variant_id, variant_title, qty, gross, unit_cost) VALUES (?, 'o1', 0, 'gid://shopify/Product/1', 'Shirt', 'v1', 'M', 1, 60, 20)").run(slug);
  const graphql = async (_q, { ids }) => ({ nodes: ids.map((id) => ({ id, title: 'Shirt', status: 'ACTIVE', handle: 's', priceRangeV2: { minVariantPrice: { amount: '59.99' }, maxVariantPrice: { amount: '59.99' } }, compareAtPriceRange: { maxVariantCompareAtPrice: { amount: '120' } }, variantsCount: { count: 1 }, variants: { nodes: [] } })) });
  await products.syncProductCatalog(db, slug, { graphql, nowIso: '2026-12-22T00:00:00Z' });
  const p = products.productCogs(db, slug, '2026-12-01', '2026-12-31').products[0];
  assert.equal(p.compare_at_now, 120);
  assert.equal(p.gross_up, 1.2);
});
