// R117: one ready supplier WhatsApp message per order, from what the customer wrote.
// Cases are real desk threads (names, emails and addresses replaced).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { mountCs } from '../server/cs/routes.js';
import { edgeFlags } from '../server/cs/desk.js';
import { chargebackRisk } from '../server/cs/approach.js';
import { buildSupplierMessage, customerQuote, customerText, problemOf, supplierNeeded } from '../server/cs/supplierText.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-29T12:00:00Z');
const DAY = 86400000;
const inbound = (...bodies) => bodies.map((body_text) => ({ direction: 'in', body_text }));
const facts = (extra = {}) => ({
  found: true, order_number: '#AH1367', fulfillment_status: 'fulfilled',
  line_items: [{ title: 'Shipping Protection', qty: 1 }, { title: 'Plaid Maxi Skirt', variant: 'Khaki / M', qty: 1 }],
  tracking: { number: 'GFUS01', shipped_at: new Date(NOW - 24 * DAY).toISOString() },
  ...extra,
});

const WAIST = inbound('Hello Adler House,\nI need to return the items from order AH1367. The waist is too small for me to even put on my body.\n\nPlease let me know what steps I need to take.\n\nThank you,\nCara B\ncara@example.com\n515.291.8617');

test('the bug: a too-small item 24 days after shipping is a size problem, not a stuck parcel', () => {
  const ticket = { intent: 'SIZE', subject: 'Return for order AH1367', order_number: '#AH1367' };
  assert.equal(supplierNeeded({ ticket, facts: facts(), messages: WAIST, now: NOW }), 'too_small');
  const msg = buildSupplierMessage({ ticket, facts: facts(), storeName: 'Adler House', messages: WAIST, now: NOW });
  assert.equal(msg.text, [
    'Order #AH1367 · Adler House',
    'Item: Plaid Maxi Skirt (Khaki / M)',
    'Problem: Size too small',
    'Customer says: "The waist is too small for me to even put on my body."',
    'Tracking: GFUS01',
    'Please: exchange for a bigger size, or refund.',
    '【尺码偏小】请换大一码或退款，谢谢！',
  ].join('\n'));
  assert.ok(!/cara|@|515/i.test(msg.text), 'no customer name, email or phone');
  assert.ok(!edgeFlags({ ticket, facts: facts(), messages: WAIST, now: NOW }).some((f) => f.key === 'stuck'), 'no stuck flag');
  const risk = chargebackRisk({ ticket, facts: facts(), messages: WAIST, now: NOW });
  assert.ok(!(risk.reasons || []).some((r) => /In transit/.test(r)), 'no "in transit" chargeback reason');
});

test('each problem, read from the customer words (latest wins over a stale intent)', () => {
  const p = (intent, ...bodies) => problemOf({ intent, texts: customerText(inbound(...bodies)) });
  assert.equal(p('SIZE', 'I received my order today but you have sent the wrong size. You sent a 36.'), 'wrong_size');
  assert.equal(p('RETURN_COM', 'I received my order and it is too large and I need to return it.'), 'too_big');
  assert.equal(p('RETURN_COM', 'Considering its quality, the product is overpriced.'), 'quality');
  assert.equal(p('SIZE', 'I received the jacket and it does not fit my son.'), 'fit');
  assert.equal(p('DEFECT', 'The shoe is very tight; size 12 is too small. The external box was also damaged during shipping.'), 'too_small');
  assert.equal(p('', 'The zipper is broken and there is a hole in the sleeve.'), 'damaged');
  assert.equal(p('', 'This is not what I ordered, wrong colour.'), 'wrong_item');
  assert.equal(p('', 'One item is missing from the parcel.'), 'missing');
  assert.equal(p('RETURN_COM', 'Please send me the return label.'), 'return');
  assert.equal(p('RETURN_COM', 'It still says in transit, I want a refund.'), null, 'not received is not a return');
  assert.equal(p('SIZE', 'They fit more like a size 11. There is no chance I could walk in them.'), 'too_small');
});

test('lost parcel only when they have not got it', () => {
  const ticket = { intent: 'WISMO', subject: 'Where is my order' };
  const late = facts({ tracking: { number: 'YT9', shipped_at: new Date(NOW - 30 * DAY).toISOString() } });
  const m = buildSupplierMessage({ ticket, facts: late, storeName: 'Adler Bay', messages: inbound('It has not arrived yet.'), now: NOW });
  assert.equal(m.reason, 'lost');
  assert.match(m.text, /Problem: Parcel not delivered/);
  assert.match(m.text, /Shipped: \d{4}-\d{2}-\d{2}, no delivery since/);
  assert.equal(supplierNeeded({ ticket, facts: facts({ tracking: { number: 'YT9', shipped_at: new Date(NOW - 9 * DAY).toISOString() } }), messages: inbound('Where is it?'), now: NOW }), null, 'not 21 days yet');
  assert.equal(supplierNeeded({ ticket: { intent: 'PRESALE' }, facts: late, messages: inbound('Do you have this in blue?'), now: NOW }), null);
});

test('past the return window: no supplier message for a fit return, faults still go', () => {
  const old = facts({ delivered_at: new Date(NOW - 45 * DAY).toISOString() });
  assert.equal(supplierNeeded({ ticket: { intent: 'SIZE' }, facts: old, messages: inbound('It is too small.'), now: NOW }), null);
  assert.equal(supplierNeeded({ ticket: { intent: 'RETURN_COM' }, facts: old, messages: inbound('I want to return it.'), now: NOW }), null);
  assert.equal(supplierNeeded({ ticket: { intent: 'DEFECT' }, facts: old, messages: inbound('The heel is broken.'), now: NOW }), 'damaged');
});

test('quote: the problem sentence only, quoted replies and contact details cut', () => {
  const texts = customerText(inbound('Hi Clara,\n\nI would like to return these because the shoe is very\ntight; size 12, which I normally wear, is too small.\n\nOn Thu, Dec 24, 2026 at 5:52 PM Clara <support@adlerhouse.co>\nwrote:\n> old text too small'));
  assert.equal(customerQuote(texts, 'too_small'), 'I would like to return these because the shoe is very tight; size 12, which I normally wear, is too small.');
});

test('GET /cs/desk/supplier-messages: one message per open order, copy-all text, sent ones drop off', async () => {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r117-')) });
  const at = new Date(NOW).toISOString();
  const add = (thread, intent, subject, body, f) => {
    const id = db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, subject, intent, order_number, order_facts_json, status, created_at, updated_at, last_inbound_at)
      VALUES ('adler-house', ?, ?, ?, ?, ?, 'drafted', ?, ?, ?)`).run(thread, subject, intent, f?.order_number || null, f ? JSON.stringify(f) : null, at, at, at).lastInsertRowid;
    db.prepare(`INSERT INTO cs_messages (ticket_id, gmail_message_id, direction, body_text, sent_at, created_at) VALUES (?, ?, 'in', ?, ?, ?)`).run(id, `${thread}-m`, body, at, at);
    return id;
  };
  const a = add('t-a', 'SIZE', 'Return', 'The waist is too small for me.', facts());
  add('t-b', 'PRESALE', 'Question', 'Do you ship to Canada?', null);
  const c = add('t-c', 'DEFECT', 'Broken', 'The heel is broken.', facts({ order_number: '#AH2000' }));
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountCs(api, db, { now: () => NOW });
  app.use('/api', api);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let body = await (await fetch(`${base}/api/cs/desk/supplier-messages`)).json();
    assert.deepEqual(body.messages.map((m) => m.ticket_id).sort(), [a, c].sort());
    assert.equal(body.messages.find((m) => m.ticket_id === a).problem, 'Size too small');
    assert.equal(body.messages.find((m) => m.ticket_id === c).problem, 'Damaged / faulty');
    assert.ok(body.all_text.includes('Order #AH1367') && body.all_text.includes('Order #AH2000'));
    await fetch(`${base}/api/cs/tickets/${a}/supplier`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sent: true }) });
    body = await (await fetch(`${base}/api/cs/desk/supplier-messages`)).json();
    assert.deepEqual(body.messages.map((m) => m.ticket_id), [c]);
  } finally {
    server.close();
  }
});
