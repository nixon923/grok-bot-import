// R115 — invoice summary + product prices, made plain: per-sale profit and
// break-even ROAS on the owner's unit-economics formula, estimated vs actual cost
// per order (newest first), and product photos. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { createInvoice } from '../server/pnl/desk/invoices.js';
import { invoiceOverview } from '../server/pnl/desk/invoiceOverview.js';
import { invoiceMatch } from '../server/pnl/desk/match.js';
import { productCogs, syncProductCatalog, unitEconomics } from '../server/pnl/desk/products.js';
import { saveSettings } from '../server/pnl/desk/settings.js';

const slug = 'adler-house';
const NOW = '2026-12-22T20:00:00Z';
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r115-')) });

function seed(db) {
  const o = db.prepare(`INSERT INTO pnl_orders (store_slug, order_id, name, name_key, day, created_at, channel, net, total, cancelled_at, fulfilled_at, unit_cost, fees_real, gateway)
    VALUES (?, ?, ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?, 0, 'shopify_payments')`);
  const l = db.prepare('INSERT INTO pnl_order_lines (store_slug, order_id, idx, product_id, product_title, variant_id, variant_title, qty, gross, unit_cost) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?)');
  o.run(slug, 'o1', '#AH1', 'AH1', '2026-12-03', '2026-12-03T10:00:00Z', 60, 60, '', '2026-12-04T00:00:00Z', 21.25);
  o.run(slug, 'o2', '#AH2', 'AH2', '2026-12-09', '2026-12-09T10:00:00Z', 60, 60, '', '2026-12-10T00:00:00Z', 21.25);
  o.run(slug, 'o3', '#AH3', 'AH3', '2026-12-09', '2026-12-09T15:00:00Z', 50, 50, '', '2026-12-10T00:00:00Z', null);
  o.run(slug, 'o4', '#AH4', 'AH4', '2026-12-12', '2026-12-12T10:00:00Z', 60, 60, '', '', 21.25);
  l.run(slug, 'o1', 'gid://shopify/Product/1', 'Linen Shirt', 'v1', 'M', 1, 60, 21.25);
  l.run(slug, 'o2', 'gid://shopify/Product/1', 'Linen Shirt', 'v1', 'L', 1, 60, 21.25);
  l.run(slug, 'o3', 'gid://shopify/Product/2', 'Wool Coat', 'v2', '', 1, 50, null);
  l.run(slug, 'o4', 'gid://shopify/Product/1', 'Linen Shirt', 'v1', 'S', 1, 60, 21.25);
}

test('unit economics match the owner formula (reference check)', () => {
  const u = unitEconomics(64.99, 20.95);
  assert.equal(u.net, 62.81);
  assert.equal(u.profit, 41.86);
  assert.equal(u.cogs_pct, 0.3224);
  assert.equal(u.be_roas, 1.5);
  assert.equal(unitEconomics(10, 12).be_roas, null); // loses money before ads
  assert.equal(unitEconomics(0, 5), null);
});

test('orders vs invoices: estimated vs actual per order, + means paid more, newest first', () => {
  const db = tempDb();
  saveSettings(db, slug, { cogs_target_pct: 0.3 });
  seed(db);
  createInvoice(db, slug, { ref: 'WW-1', currency: 'USD', invoice_date: '2026-12-12', lines: [{ order_name: '#AH1', amount: 34 }, { order_name: '#AH2', amount: 20 }, { order_name: '#AH3', amount: 12 }] });
  const m = invoiceMatch(db, slug, '2026-12');
  assert.deepEqual(m.orders.map((o) => o.name), ['#AH4', '#AH3', '#AH2', '#AH1']);
  const by = Object.fromEntries(m.orders.map((o) => [o.name, o]));
  assert.equal(by['#AH1'].est_cost, 21.25);
  assert.equal(by['#AH1'].invoice, 34);
  assert.equal(by['#AH1'].diff, 12.75); // paid $12.75 more than estimated
  assert.equal(by['#AH2'].diff, -1.25); // saved
  assert.equal(by['#AH3'].est_source, 'est'); // no Shopify cost → 30% of 50
  assert.equal(by['#AH3'].est_cost, 15);
  assert.equal(by['#AH4'].diff, null); // not billed yet
  assert.equal(by['#AH4'].est_cost, 21.25);
  assert.equal(m.summary.billed_est, 57.5);
  assert.equal(m.summary.billed_actual, 66);
  assert.equal(m.summary.billed_diff, 8.5);
  assert.equal(m.summary.over, 1);
  assert.equal(m.summary.under, 2);
});

test('invoice summary: newest order first, items carry the product photo', () => {
  const db = tempDb();
  saveSettings(db, slug, { cogs_target_pct: 0.3 });
  seed(db);
  db.prepare("INSERT INTO pnl_products (store_slug, product_id, title, status, price_max, unit_cost, image) VALUES (?, 'gid://shopify/Product/1', 'Linen Shirt', 'ACTIVE', 59.99, 21.25, 'https://cdn.shopify.com/shirt.jpg')").run(slug);
  const r = createInvoice(db, slug, { ref: 'WW-2', currency: 'USD', invoice_date: '2026-12-12', lines: [{ order_name: '#AH1', amount: 34 }, { order_name: '#AH2', amount: 20 }] });
  const ov = invoiceOverview(db, r.invoice.id);
  assert.deepEqual(ov.orders.map((o) => o.order), ['#AH2', '#AH1']);
  assert.equal(ov.orders[1].diff, 12.75);
  assert.equal(ov.orders[1].items[0].image, 'https://cdn.shopify.com/shirt.jpg');
  assert.equal(ov.orders[1].items[0].variant, 'M');
  assert.equal(ov.summary.over, 1);
  assert.equal(ov.summary.under, 1);
});

test('catalog sync keeps the product photo; lookup index fills the gaps', async () => {
  const db = tempDb();
  seed(db);
  const graphql = async (_q, { ids }) => ({ nodes: ids.map((id) => (id.endsWith('/1')
    ? { id, title: 'Linen Shirt', status: 'ACTIVE', handle: 'shirt', featuredImage: { url: 'https://cdn.shopify.com/shirt.jpg' }, priceRangeV2: { minVariantPrice: { amount: '59.99' }, maxVariantPrice: { amount: '59.99' } }, variantsCount: { count: 3 }, variants: { nodes: [{ inventoryItem: { unitCost: { amount: '21.25' } } }] } }
    : { id, title: 'Wool Coat', status: 'ACTIVE', handle: 'coat', priceRangeV2: { minVariantPrice: { amount: '49.99' }, maxVariantPrice: { amount: '49.99' } }, variantsCount: { count: 1 }, variants: { nodes: [] } })) });
  await syncProductCatalog(db, slug, { graphql, nowIso: NOW });
  db.prepare("INSERT INTO product_link_index (store_slug, shopify_product_id, title, image_url) VALUES (?, '2', 'Wool Coat', 'https://cdn.shopify.com/coat.jpg')").run(slug);
  createInvoice(db, slug, { ref: 'WW-3', currency: 'USD', invoice_date: '2026-12-12', lines: [{ order_name: '#AH1', amount: 34 }] });
  const pc = productCogs(db, slug, '2026-12-01', '2026-12-31');
  const shirt = pc.products.find((p) => p.title === 'Linen Shirt');
  const coat = pc.products.find((p) => p.title === 'Wool Coat');
  assert.equal(shirt.image, 'https://cdn.shopify.com/shirt.jpg');
  assert.equal(coat.image, 'https://cdn.shopify.com/coat.jpg');
  assert.equal(shirt.units, 3);
});
