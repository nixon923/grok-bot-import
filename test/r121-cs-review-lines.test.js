// R121: Review all as one short line per email, per store, and the flag that hands one to a person.
// Invented data, mock mail only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { openDatabase } from '../server/db.js';
import { autoSendBlocker } from '../server/cs/autoSend.js';
import { boardCard, boardFlag, boardSend, reviewBoard } from '../server/cs/board.js';
import { answerLine, issueLine } from '../server/cs/brief.js';
import { listDeskTickets } from '../server/cs/desk.js';
import { managerBatch } from '../server/cs/manager.js';
import { qaSubmit, sendReviewed } from '../server/cs/review.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-27T12:00:00Z');
mock.timers.enable({ apis: ['Date'], now: NOW });
const at = (daysAgo) => new Date(NOW - daysAgo * 86400000).toISOString();
const SIGN = '\n\nWarm regards,\nClara\n*Adler House Customer Support*';
const FACTS = {
  found: true, matched_by: 'order_number', order_id: 'gid://o/1', order_number: '#AH1452', created_at: at(20), financial_status: 'paid', fulfillment_status: 'fulfilled',
  paid_total: 60, currency: 'USD', line_items: [{ title: 'Linen Shirt', variant: 'M', qty: 1, price: 60 }],
  tracking: { number: 'YT2412345678', carrier: 'YunExpress', shipped_at: at(18) }, delivered_at: at(5), refunds: [],
};
function tempDb() {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r121-')) });
  db.prepare('UPDATE cs_stores SET pushback_first = 0').run();
  return db;
}
let seq = 0;
function add(db, { email, body = 'Where is my order?', draft = 'Your order #AH1452 was delivered on Dec 22.', last = 1, store = 'adler-house', facts = FACTS } = {}) {
  seq += 1;
  const from = email || `c${seq}@example.com`;
  const id = Number(db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, intent, status, order_number, order_facts_json, created_at, updated_at, last_inbound_at)
    VALUES (?, ?, ?, 'Sam', 'Order', 'WISMO', 'drafted', ?, ?, ?, ?, ?)`).run(store, `mock-r121-${seq}`, from, facts.order_number, JSON.stringify(facts), at(last), at(last), at(last)).lastInsertRowid);
  db.prepare(`INSERT INTO cs_messages (ticket_id, direction, from_email, body_text, sent_at, created_at) VALUES (?, 'in', ?, ?, ?, ?)`).run(id, from, body, at(last), at(last));
  db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, prompt_version, qa_ok, draft_source, created_at) VALUES (?, 1, ?, 'test', 'v6', 1, 'claude', ?)`).run(id, `Hi Sam,\n\n${draft}${SIGN}`, at(last - 0.5));
  return id;
}
const card = (db, id, opts = {}) => boardCard(db, id, { now: NOW, ...opts });
const pick = (c) => ({ ticket_id: c.id, draft_version: c.v, sig: c.sig });
const get = (db, id) => db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id);
const says = (...list) => issueLine(list.map((m) => (Array.isArray(m) ? { direction: m[0], body_text: m[1], attachments_json: m[2] ? '[{"name":"a.jpg"}]' : null } : { direction: 'in', body_text: m })));

test('the issue in a few words, from what they wrote', () => {
  for (const [text, want] of [
    ['Hi, where is my order? Thanks', 'Where is my order'],
    ['The zip on my jacket broke the second time. I want my money back.', 'Broken zip, wants a refund'],
    ['You sent the wrong size, please send a medium', 'Got the wrong size, wants a new one'],
    ['It is too small, can I exchange it for a bigger size?', 'Too small, wants another size'],
    ['Please send me a prepaid return label', 'Wants a return label'],
    ['Would you do 50% refund instead?', 'Wants 50% back'],
    ['Cancel my order please', 'Cancel the order'],
    ['If I do not get a refund I will call my bank', 'Threatens a chargeback, wants a refund'],
    ["I didn't open a chargeback. Please refund me.", 'Wants a refund'],
    ["I don't want a refund, please send a replacement", 'Wants a new one'],
    ['Tracking says delivered but there is nothing here', 'Says delivered, not there'],
    ['I still have not got my refund', 'Where is my refund'],
    ['I ordered it with my old address, can you change the address?', 'Change the address'],
  ]) assert.equal(says(text), want, text);
  assert.equal(says('The zip on my jacket broke.', ['out', 'A photo please?'], ['in', 'Photo attached.', true]), 'Broken zip, sent photos');
  assert.equal(says('It is too small.', ['out', '1. 30% back 2. return'], ['in', 'Option 1 please']), 'Picked option 1 (too small)');
  assert.equal(says('Do you sell gift boxes in blue'), 'Do you sell gift boxes in blue', 'no rule fits: their own words');
});

test('the answer in a few words, from the reply itself', () => {
  for (const [text, want] of [
    ['You have three options: keep it with a 30% refund ($18.00); exchange it; or return it for a full refund once we receive it.', 'Offered 30% back, exchange or return'],
    ['Your order is on its way. Follow it here: https://t.17track.net/en#nums=YT2412345678.', 'Sent tracking link'],
    ["We can't send a prepaid return label, but you can keep it and get 50% back ($30.00).", 'No free label · 50% back'],
    ["I'm arranging a free replacement for you now, and you don't need to send anything back.", 'Sending a new one'],
    ['Could you send a photo of the zip?', 'Asked for photos'],
    ['It has already shipped, so we cannot cancel it.', 'Already shipped, too late'],
    ['Here is the link to your parcel tracking: https://x.co/1. Use code SORRY15 next time.', 'Sent tracking link · code SORRY15'],
    ['Your order has not shipped yet. We will email you within 24 hours.', 'Not shipped yet · update within 24 hours'],
  ]) assert.equal(answerLine(`Hi Sam,\n\n${text}${SIGN}`, { agent: 'Clara' }), want, text);
});

test('whatever costs us is always in the line', () => {
  const pad = 'Thank you for writing and for your patience. We looked at your order with our team. ';
  const COST = /back|refund|new one|credit|code|money/i;
  for (const text of ['We will refund you today.', "I've refunded your order in full.", "We'll send you $20.00 back.", 'You get your money back.', 'Keep it, and 30% goes back to your card.', 'We will reship it.', 'We are sending you a new one free of charge.',
    'We added store credit to your account.', 'Here is a code: THANKS15OFF.', "Although we can't send a label, we'll refund 50%.", "We'll issue a full refund, no need to return it.", 'A refund of $60.00 was issued.']) assert.match(answerLine(`${pad}${text}`), COST, text);
  // The page adds a word of its own when the line missed it.
  const db = tempDb();
  for (const draft of ['We can gladly reimburse you.', 'We will refund you today.']) assert.match(card(db, add(db, { draft })).answer, COST);
});

test('riskiest first, then what needs a person, then what can go; the flagged ones last', () => {
  const db = tempDb();
  const go = add(db, { last: 4 });
  const flagged = add(db, { last: 5 });
  const money = add(db, { last: 3, draft: 'Keep it with 30% back ($18.00).' });
  const dispute = add(db, { last: 1, facts: { ...FACTS, has_open_dispute: true } });
  const ask = add(db, { last: 2 });
  qaSubmit(db, { ask: [{ id: `${ask}v1`, question: 'A) 30%  B) return' }] });
  boardFlag(db, { ticket_id: flagged, now: NOW });
  assert.deepEqual(reviewBoard(db, { now: NOW }).cards.map((c) => c.id), [dispute, ask, money, go, flagged]);
});

test('the flag: nothing sends it until a person does', async () => {
  const db = tempDb();
  const id = add(db);
  qaSubmit(db, { ok: [`${id}v1`] });
  const before = card(db, id);
  assert.equal(before.ticked, true);
  const { card: c } = boardFlag(db, { ticket_id: id, now: NOW });
  assert.deepEqual([c.place, c.can_tick, c.ticked], ['flag', false, false]);
  assert.equal((await boardSend(db, { items: [pick(before)], now: NOW })).sent, 0, 'an old page cannot send it');
  process.env.CS_MCP_SEND = '1';
  try { assert.equal((await sendReviewed(db, { items: [{ ticket_id: id, draft_version: 1 }], now: NOW })).sent, 0); } finally { delete process.env.CS_MCP_SEND; }
  assert.ok(autoSendBlocker(db, get(db, id), { now: NOW, allowMock: true }));
  assert.equal(managerBatch(db, { now: NOW, includeReviewed: true }).count, 0, 'no tokens spent on it');
  assert.equal(listDeskTickets(db, { view: 'open', now: NOW }).tickets[0].flagged, true);
  assert.equal(get(db, id).status, 'escalated');
  assert.throws(() => boardFlag(db, { ticket_id: id, on: false, manager: false, actorId: 7, now: NOW }), /manager/);
  const off = boardFlag(db, { ticket_id: id, on: false, now: NOW }).card;
  assert.deepEqual([off.place, off.ticked], ['send', true], 'back as it was');
  assert.equal((await boardSend(db, { items: [pick(off)], now: NOW })).sent, 1);
});

test('a flag stays when they write again in another email, and is gone once answered', async () => {
  const db = tempDb();
  const old = add(db, { email: 'cara@example.com', last: 3 });
  boardFlag(db, { ticket_id: old, now: NOW });
  const newer = add(db, { email: 'cara@example.com', body: 'Hello? Where is it?', last: 1 });
  assert.equal(card(db, newer).place, 'flag');
  assert.equal(listDeskTickets(db, { view: 'open', now: NOW }).tickets[0].flagged, true);
  const off = boardFlag(db, { ticket_id: newer, on: false, now: NOW }).card;
  assert.equal(off.place, 'send');
  assert.equal((await boardSend(db, { items: [pick(off)], now: NOW })).sent, 1);
  assert.deepEqual([get(db, old).manager_escalated, get(db, newer).manager_escalated], [0, 0]);
});

test('500 open emails load in one go', () => {
  const db = tempDb();
  for (let i = 0; i < 500; i += 1) add(db, { store: i % 2 ? 'adler-house' : 'adler-bay' });
  const t0 = process.hrtime.bigint();
  assert.equal(reviewBoard(db, { now: NOW }).cards.length, 500);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`# board of 500: ${Math.round(ms)} ms`);
  assert.ok(ms < 15000);
});
