// R116: returns & supplier claims. Pure rules (who pays, proof, WhatsApp text, money)
// and the read-only routes. No Shopify, WhatsApp or model call leaves the box.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { ensurePnlDeskSchema } from '../server/pnl/desk/schema.js';
import { mountCs } from '../server/cs/routes.js';
import { supportAllowed } from '../server/deskAuth.js';
import {
  CASES, CASE_BY_KEY, EVIDENCE, caseForIntent, evidenceRequest, moneyOptions, supplierMessage, supplierSetupMessage,
} from '../server/cs/returnCases.js';
import { returnsSummary } from '../server/cs/returnsRoutes.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-29T12:00:00Z');

test('every case: a group, a known icon set of proof, and next steps', () => {
  for (const c of CASES) {
    assert.ok(['supplier', 'customer'].includes(c.group), c.key);
    assert.ok(c.evidence.length >= 1 && c.evidence.every((k) => EVIDENCE[k]), c.key);
    assert.ok(c.evidence.includes('order'), `${c.key} always needs the order number`);
    assert.ok(c.next.length >= 2, c.key);
  }
  assert.equal(caseForIntent('DEFECT'), 'damaged');
  assert.equal(caseForIntent('size'), 'too_small_big');
  assert.equal(caseForIntent('PRESALE'), null);
});

test('supplier message: issue, order, items, photos, the ask, one Chinese line, no customer details', () => {
  const text = supplierMessage({ caseKey: 'damaged', store: 'Adler House', order: '1234', items: '1x Linen shirt (M)', tracking: 'YT123', photos: ['https://x.test/p/1', 'not a link?'], notes: 'seam torn' });
  for (const line of ['【商品到货损坏】Item arrived damaged', 'Store: Adler House', 'Order: #1234', 'Item: 1x Linen shirt (M)', 'Tracking: YT123', 'Details: seam torn', 'https://x.test/p/1', 'Please: Reship, or refund the product cost.', '请重新发货或退款']) {
    assert.ok(text.includes(line), line);
  }
  assert.ok(!/@/.test(text));
  assert.ok(supplierMessage({ caseKey: 'wrong_item', order: '#9' }).includes('Photos: attached below'));
  assert.ok(!supplierMessage({ caseKey: 'lost', order: '9', tracking: 'T1', lastScan: '3 Dec' }).includes('Photos'));
  assert.ok(supplierMessage({ caseKey: 'lost', order: '9', lastScan: '3 Dec, left China' }).includes('Last update: 3 Dec, left China'));
});

test('customer-choice cases send the supplier nothing, except an address fix', () => {
  for (const key of ['too_small_big', 'changed_mind', 'not_like_photos']) assert.equal(supplierMessage({ caseKey: key, order: '1' }), null, key);
  const before = supplierMessage({ caseKey: 'wrong_address', order: '1', address: '1 Main St, Leeds', shipped: false });
  assert.ok(before.includes('NOT shipped yet - URGENT') && before.includes('Correct address: 1 Main St, Leeds') && before.includes('请在发货前修改地址'));
  assert.ok(supplierMessage({ caseKey: 'wrong_address', order: '1', shipped: true }).includes('redirect'));
  assert.equal(supplierMessage({ caseKey: 'nope' }), null);
});

test('evidence request: kind, names the order, asks for the case proof; none for lost parcels', () => {
  const ask = evidenceRequest({ caseKey: 'too_small_big', firstName: 'Ann', order: '77' });
  assert.ok(ask.startsWith('Hi Ann,') && ask.includes('(order #77)') && ask.includes('size label'));
  assert.ok(evidenceRequest({ caseKey: 'damaged' }).includes('so sorry'));
  assert.equal(evidenceRequest({ caseKey: 'lost' }), null);
  assert.ok(supplierSetupMessage('Adler Bay').includes('for Adler Bay'));
});

test('money: customer choice leads with keep-it, China return shown with the postage and the missed cost', () => {
  const m = moneyOptions({ caseKey: 'changed_mind', price: 80, cogs: 28, currency: 'USD', ladder: [30, 50] });
  assert.equal(m.fees, 2.62);
  const by = Object.fromEntries(m.rows.map((r) => [r.key, r]));
  assert.equal(by.keep_30.give, 24);
  assert.equal(by.keep_30.you_net, 25.38); // 80 - 28 - 2.62 - 24
  assert.equal(by.keep_30.best, true);
  assert.equal(by.keep_50.you_net, 9.38);
  assert.equal(by.return_us.you_net, -30.62);
  assert.equal(by.return_china.you_net, -2.62);
  assert.equal(by.return_china.customer_pays, 35);
  assert.equal(m.missed, 28);
  assert.ok(m.rows.filter((r) => r.best).length === 1);
});

test('money: supplier mistake leads with reship; skipping the claim costs the item', () => {
  const m = moneyOptions({ caseKey: 'wrong_item', price: 60, cogs: 20, currency: 'GBP' });
  const by = Object.fromEntries(m.rows.map((r) => [r.key, r]));
  assert.equal(by.reship.best, true);
  assert.equal(by.reship.you_net, 37.96);
  assert.equal(by.refund_claim.you_net, -2.04);
  assert.equal(by.refund_no_claim.you_net, -22.04);
  assert.equal(m.missed, 0);
  assert.equal(moneyOptions({ caseKey: 'damaged', price: 0 }), null);
  assert.equal(moneyOptions({ caseKey: 'too_small_big', price: 50, cogs: 10, currency: 'GBP' }).rows.find((r) => r.key === 'return_china').customer_pays, 28);
});

function seedPnl(db) {
  ensurePnlDeskSchema(db);
  const order = db.prepare('INSERT INTO pnl_orders (store_slug, order_id, name, name_key, day, total, unit_cost, fulfilled_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  const refund = db.prepare('INSERT INTO pnl_order_refunds (store_slug, refund_id, order_id, day, amount, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  for (let i = 1; i <= 10; i += 1) order.run('adler-house', `o${i}`, `#AH${1000 + i}`, `AH${1000 + i}`, '2026-10-01', 100, 30, i <= 9 ? '2026-10-02' : '');
  refund.run('adler-house', 'r1', 'o1', '2026-10-20', 100, '2026-10-20');   // full, after shipping
  refund.run('adler-house', 'r2', 'o2', '2026-10-20', 100, '2026-10-20');   // full, after shipping
  refund.run('adler-house', 'r3', 'o3', '2026-10-20', 30, '2026-10-20');    // partial
  refund.run('adler-house', 'r4', 'o10', '2026-10-03', 100, '2026-10-03');  // before shipping
}

test('summary: shipped full refunds, item cost at stake, keep-it saving', () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r116-')) });
  seedPnl(db);
  const s = returnsSummary(db, { days: 180, now: NOW }).stores.find((r) => r.store_slug === 'adler-house');
  assert.equal(s.orders, 10);
  assert.equal(s.refunds_after_ship, 2);
  assert.equal(s.refunded_after_ship, 200);
  assert.equal(s.cost_at_stake, 60);
  assert.equal(s.partial_refunds, 1);
  assert.equal(s.refunds_before_ship, 1);
  assert.equal(s.return_rate_pct, 20);
  assert.equal(s.keep_it_saving, 140);
  assert.ok(s.cost_at_stake_month > 0);
});

test('routes: order lookup fills the form with price and P&L cost; ticket prefill; summary owner only', async () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r116-')) });
  seedPnl(db);
  const facts = {
    found: true, order_number: '#AH1001', paid_total: 100, currency: 'USD', customer_first_name: 'Jo', customer_email: 'jo@example.com',
    shipping_address: { address1: '1 Secret Lane' }, fulfillment_status: 'fulfilled',
    line_items: [{ title: 'Linen shirt', variant: 'M / White', qty: 1, image: 'https://cdn.test/a.jpg' }],
    tracking: { number: 'YT1', url: '', shipped_at: '2026-10-02T00:00:00Z' },
  };
  const lookupFor = () => async ({ orderNumber }) => (orderNumber === '#AH1001' ? facts : { found: false });
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountCs(api, db, { random: () => 0.99, now: () => NOW, lookupFor });
  app.use('/api', api);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };
  try {
    let r = await get('/api/cs/returns/order?store=adler-house&order=AH1001');
    assert.equal(r.status, 200);
    assert.equal(r.body.found, true);
    assert.equal(r.body.order.items, 'Linen shirt (M / White)');
    assert.equal(r.body.order.cost, 30);
    assert.equal(r.body.order.price, 100);
    assert.equal(r.body.order.shipped, true);
    assert.ok(r.body.order.tracking_url.includes('17track'));
    assert.ok(!JSON.stringify(r.body).includes('jo@example.com') && !JSON.stringify(r.body).includes('Secret Lane'), 'no email or address');
    r = await get('/api/cs/returns/order?store=adler-house&order=NOPE');
    assert.equal(r.body.found, false);
    r = await get('/api/cs/returns/order?store=adler-house&order=');
    assert.equal(r.status, 400);
    r = await get('/api/cs/returns/order?store=nope&order=1');
    assert.equal(r.status, 404);

    const ins = db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, subject, intent, order_number, order_facts_json, status, created_at, updated_at, last_inbound_at)
      VALUES ('adler-house', 'thr-r116', 'Wrong item', 'WRONG_ITEM', '#AH1001', ?, 'drafted', ?, ?, ?)`).run(JSON.stringify(facts), new Date(NOW).toISOString(), new Date(NOW).toISOString(), new Date(NOW).toISOString());
    r = await get(`/api/cs/returns/ticket/${ins.lastInsertRowid}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.case, 'wrong_item');
    assert.equal(CASE_BY_KEY[r.body.case].group, 'supplier');
    assert.equal(r.body.order.order_number, '#AH1001');
    assert.equal(r.body.order.cost, 30);
    assert.equal(r.body.store.store_slug, 'adler-house');
    r = await get('/api/cs/returns/ticket/999999');
    assert.equal(r.status, 404);

    r = await get('/api/cs/returns/summary');
    assert.equal(r.status, 200);
    assert.ok(r.body.stores.some((s) => s.store_slug === 'adler-house'));
  } finally {
    server.close();
  }
  assert.equal(supportAllowed('GET', '/cs/returns/order'), true);
  assert.equal(supportAllowed('GET', '/cs/returns/ticket/4'), true);
  assert.equal(supportAllowed('GET', '/cs/returns/summary'), false);
});
