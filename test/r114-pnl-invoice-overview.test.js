// R114 — invoice overview: one supplier bill against its Shopify orders
// (estimated vs true cost, profit before ads, per-product price verdict). No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { createInvoice } from '../server/pnl/desk/invoices.js';
import { buildInvoiceOverview, invoiceOverview, verdictText } from '../server/pnl/desk/invoiceOverview.js';

const slug = 'adler-house';
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r114-')) });

function seed(db) {
  const o = db.prepare(`INSERT INTO pnl_orders (store_slug, order_id, name, name_key, day, created_at, channel, net, total, cancelled_at, fulfilled_at, unit_cost, fees_real, gateway)
    VALUES (?, ?, ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?, ?, 'shopify_payments')`);
  const l = db.prepare('INSERT INTO pnl_order_lines (store_slug, order_id, idx, product_id, product_title, variant_id, qty, gross, unit_cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  // #AH1: shirt 50, Shopify cost 10, billed 20 (cost went up). #AH2: two items. #AH3 cancelled but billed.
  o.run(slug, 'o1', '#AH1', 'AH1', '2026-12-05', '2026-12-05T18:00:00Z', 50, 50, '', '2026-12-06T00:00:00Z', 10, 1.75);
  o.run(slug, 'o2', '#AH2', 'AH2', '2026-12-05', '2026-12-05T19:00:00Z', 120, 120, '', '2026-12-06T00:00:00Z', 30, 3.78);
  o.run(slug, 'o3', '#AH3', 'AH3', '2026-12-06', '2026-12-06T19:00:00Z', 40, 40, '2026-12-06T21:00:00Z', '', 8, 1.46);
  l.run(slug, 'o1', 0, 'gid://shopify/Product/1', 'Linen Shirt', 'v1', 1, 50, 10);
  l.run(slug, 'o2', 0, 'gid://shopify/Product/1', 'Linen Shirt', 'v1', 1, 50, 10);
  l.run(slug, 'o2', 1, 'gid://shopify/Product/2', 'Wool Coat', 'v2', 1, 70, 20);
  l.run(slug, 'o3', 0, 'gid://shopify/Product/3', 'Old Scarf', 'v3', 1, 40, 8);
}

test('invoice overview: estimated vs true cost, profit before ads, price verdicts', () => {
  const db = tempDb();
  seed(db);
  const r = createInvoice(db, slug, {
    ref: 'WW-1', supplier: 'WinWin', currency: 'USD', fx_to_store: 1, invoice_date: '2026-12-08',
    lines: [{ order_name: '#AH1', amount: 20 }, { order_name: '#AH2', amount: 30 }, { order_name: '#AH3', amount: 9 }, { order_name: '#AH999', amount: 5 }],
  });
  assert.ok(r.ok, r.error);
  const ov = invoiceOverview(db, r.invoice.id, { metrics: { roas: 3, fee_pct: 0.035, refund_pct: 0.02, mb_pct: 0.1 } });
  const s = ov.summary;
  assert.equal(s.orders, 3);
  assert.equal(s.unmatched, 1);
  assert.equal(s.unmatched_cost, 5);
  assert.equal(s.cancelled, 1);
  assert.equal(s.revenue, 170);
  assert.equal(s.est_cost, 48); // 10 + 30 + 8 (cancelled but billed → shipped)
  assert.equal(s.true_cost, 59);
  assert.equal(s.diff, 11);
  assert.equal(s.profit_before_ads, 104.01); // 170 − fees 6.99 − 59
  assert.ok(s.be_roas > 1 && s.be_roas < 3);
  assert.match(s.verdict, /ROAS 3 covers/);

  const ah1 = ov.orders.find((x) => x.order === '#AH1');
  assert.equal(ah1.est_cost, 10);
  assert.equal(ah1.true_cost, 20);
  assert.equal(ah1.est_source, 'shopify');
  assert.equal(ah1.cogs_pct, 0.4);
  const ah3 = ov.orders.find((x) => x.order === '#AH3');
  assert.equal(ah3.status, 'cancelled');
  assert.equal(ah3.revenue, 0);
  assert.equal(ah3.profit, -10.46);

  // Shirt: 20 on #AH1 + 30 × 10/30 = 10 on #AH2 → 15 a unit at 50 = 30% → ok.
  const shirt = ov.products.find((p) => p.title === 'Linen Shirt');
  assert.equal(shirt.units, 2);
  assert.equal(shirt.true_unit, 15);
  assert.equal(shirt.est_unit, 10);
  assert.equal(shirt.cost_update, 15);
  // Coat: 20 at 70 = 28.6% → room is under 30%.
  const coat = ov.products.find((p) => p.title === 'Wool Coat');
  assert.equal(coat.verdict, 'room');
  // Cancelled orders don't count toward product prices.
  assert.ok(!ov.products.some((p) => p.title === 'Old Scarf'));
});

test('invoice overview: raise verdict with a charm suggested price', () => {
  const orders = new Map([['AH9', { order_id: 'o9', name: '#AH9', name_key: 'AH9', day: '2026-12-01', net: 40, total: 40, fulfilled_at: 'x', unit_cost: 10, fees_real: 1.5, gateway: 'shopify_payments' }]]);
  const lines = new Map([['o9', [{ product_id: 'p9', product_title: 'Tote', qty: 1, gross: 40, unit_cost: 10 }]]]);
  const ov = buildInvoiceOverview({ invoiceLines: [{ order_name: '#AH9', amount_store: 18 }], orders, lines, settings: { cogs_target_pct: 0.33, cogs_high_pct: 0.33, cogs_low_pct: 0.3 } });
  const p = ov.products[0];
  assert.equal(p.verdict, 'raise');
  assert.ok(p.suggested_price > 40);
  assert.match(String(p.suggested_price), /(4|9)\.99$/);
  assert.equal(ov.summary.raise, 1);
  assert.match(ov.summary.verdict, /above the 33% target/);
  assert.match(ov.summary.verdict, /1 product to raise/);
});

test('verdict text with nothing matched', () => {
  assert.equal(verdictText({ orders: 0 }), 'No Shopify orders matched this bill yet.');
});
