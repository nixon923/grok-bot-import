// R120: one row per person, shipping protection is not a product, the Review page (real words,
// every promise shown) and the low-usage manager check over MCP. Invented data, mock mail only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { boardAnswer, boardCard, boardEdit, boardSend, reviewBoard } from '../server/cs/board.js';
import { listDeskTickets, viewCounts } from '../server/cs/desk.js';
import { supplierMessages } from '../server/cs/deskRoutes.js';
import { askGist, bodyCore, replyGist, stackOf } from '../server/cs/gist.js';
import { arrangeFacts, isServiceItem, sortItems } from '../server/cs/items.js';
import { managerBatch, orderMoney } from '../server/cs/manager.js';
import { csDeskToolDefs } from '../server/cs/mcpDesk.js';
import { caseOf, personKey } from '../server/cs/person.js';
import { qaDraft } from '../server/cs/qa.js';
import { qaSubmit, reviewSheet, sendReviewed } from '../server/cs/review.js';
import { ladderStep } from '../server/cs/revise.js';
import { mountCs } from '../server/cs/routes.js';
import { getCsStore } from '../server/cs/schema.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-27T12:00:00Z');
const DAY = 86400000;
mock.timers.enable({ apis: ['Date'], now: NOW });
const at = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
function tempDb() {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r120-')) });
  db.prepare('UPDATE cs_stores SET pushback_first = 0').run();
  return db;
}
const SIGN = '\n\nWarm regards,\nClara\n*Adler House Customer Support*';
const FACTS = {
  found: true, matched_by: 'order_number', order_id: 'gid://o/1', order_number: '#AH1452', created_at: at(20), financial_status: 'paid',
  fulfillment_status: 'fulfilled', paid_total: 60, currency: 'USD', line_items: [{ title: 'Linen Shirt', variant: 'M', qty: 1, price: 60, image: 'shirt.jpg' }],
  tracking: { number: 'YT2412345678', carrier: 'YunExpress', shipped_at: at(18) }, delivered_at: at(5), refunds: [],
};
let seq = 0;
function add(db, { email, name = 'Sam', subject = 'Order', intent = 'WISMO', facts = FACTS, thread, inbound = ['Where is my order?'], draft = null, qaOk = 1, qaReasons = null, status = 'drafted', last = 1.5, store = 'adler-house', spam = 0 } = {}) {
  seq += 1;
  const from = email || `c${seq}@example.com`;
  const id = Number(db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, intent, status, claude_is_spam, order_number, order_facts_json, created_at, updated_at, last_inbound_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(store, `mock-r120-${seq}`, from, name, subject, intent, status, spam, facts?.order_number || null, facts ? JSON.stringify(facts) : null, at(last + 1), at(last), at(last)).lastInsertRowid);
  const messages = thread || inbound.map((body, i) => ['in', body, last + (inbound.length - 1 - i) * 0.1]);
  for (const [dir, body, ago] of messages) db.prepare(`INSERT INTO cs_messages (ticket_id, direction, from_email, body_text, sent_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(id, dir, dir === 'in' ? from : 'support@adlerhouse.co', body, at(ago), at(ago));
  if (draft) db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, prompt_version, qa_ok, qa_reasons, draft_source, created_at) VALUES (?, 1, ?, 'test', 'v6', ?, ?, 'claude', ?)`).run(id, `${draft}${SIGN}`, qaOk, qaReasons, at(last - 0.5));
  return id;
}
const get = (db, id) => db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id);
const card = (db, id, opts = {}) => boardCard(db, id, { now: NOW, ...opts });
const pick = (c) => ({ ticket_id: c.id, draft_version: c.v, sig: c.sig, no_reply: c.kind === 'noreply' });

test('shipping protection is never the product: it goes last, without a picture', () => {
  for (const title of ['Shipping Protection', 'Route Package Protection', 'Navidium Shipping Insurance', 'Gift wrap', 'Tip']) assert.ok(isServiceItem({ title }), title);
  for (const title of ['Linen Shirt', 'Phone protection case', 'Gift Wrap Dress', 'Tipped Collar Polo', 'Sun Protection Hat']) assert.ok(!isServiceItem({ title }), title);
  const items = sortItems([{ title: 'Shipping Protection', price: 3.95, image: 'x.jpg' }, { title: 'Wool Coat', image: 'coat.jpg' }]);
  assert.deepEqual(items.map((i) => i.title), ['Wool Coat', 'Shipping Protection']);
  assert.equal(items[1].image, '');
  assert.equal(items[1].service, true);
  assert.equal(arrangeFacts(FACTS), FACTS, 'nothing to move: the same object');
});

test('one row per person: several emails are one case, the newest carries it', () => {
  assert.equal(personKey('Sam.Lee+shop@googlemail.com'), personKey('samlee@gmail.com'));
  assert.equal(personKey('noreply@shop.example'), '');
  const db = tempDb();
  const a = add(db, { email: 'cara@example.com', inbound: ['Where is it?'], last: 3 });
  const b = add(db, { email: 'cara@example.com', inbound: ['Hello?? Second email'], last: 1 });
  const other = add(db, { email: 'cara@example.com', inbound: ['Return please'], last: 2, facts: { ...FACTS, order_number: '#AH1999' } });
  const bay = add(db, { email: 'cara@example.com', store: 'adler-bay', last: 1.2 });
  const group = caseOf(db, get(db, a), { now: NOW });
  assert.equal(group.primary_id, b);
  assert.deepEqual(caseOf(db, get(db, b), { now: NOW }).covered.map((t) => t.id), [a]);
  assert.deepEqual(caseOf(db, get(db, b), { now: NOW }).others.map((t) => t.id), [other], 'another order is another case');
  const rows = listDeskTickets(db, { view: 'open', now: NOW }).tickets;
  // One line per person in each inbox. The other store keeps its own.
  assert.deepEqual(rows.map((t) => [t.store_slug, t.emails]).sort(), [['adler-bay', 1], ['adler-house', 3]]);
  assert.equal(viewCounts(db, { now: NOW }).open, 2);
  assert.ok(rows.some((t) => t.id === bay));
});

test('one reply answers all their emails; reopen brings them back together', async () => {
  const db = tempDb();
  const old = add(db, { email: 'cara@example.com', inbound: ['Where is it?'], draft: 'Old answer.', last: 3 });
  const main = add(db, { email: 'cara@example.com', inbound: ['Any news about my parcel?'], draft: 'Your order #AH1452 was delivered on Dec 22.', last: 1 });
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountCs(api, db, { random: () => 0.5, now: () => NOW });
  app.use('/api', api);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const call = async (method, url, body) => (await fetch(`http://127.0.0.1:${server.address().port}/api/cs${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
  try {
    const detail = await call('GET', `/desk/tickets/${main}`);
    assert.deepEqual(detail.covers, [old]);
    assert.equal(detail.messages.length, 2, 'both emails in one conversation');
    assert.ok(detail.messages.some((m) => m.other_subject));
    const board = reviewBoard(db, { now: NOW });
    assert.deepEqual(board.cards.map((c) => [c.id, c.emails]), [[main, 2]], 'the old one is not a second card');
    const out = await call('POST', '/board/send', { items: [pick(board.cards[0])] });
    assert.equal(out.sent, 1);
    assert.equal(get(db, main).status, 'sent');
    assert.equal(get(db, old).status, 'closed');
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM cs_messages WHERE direction = 'out'`).get().n, 1, 'one email, not two');
    await call('POST', `/tickets/${main}/reopen`, {});
    assert.equal(get(db, old).status, 'drafted');
    // Undo of Spam puts it back in the inbox too.
    await call('POST', `/tickets/${main}/spam`, {});
    await call('POST', `/tickets/${main}/reopen`, {});
    assert.equal(get(db, main).status, 'drafted');
  } finally { server.close(); }
});

test('gist: their words and ours, no summary; a promise is never hidden or cut', () => {
  const body = `Hi Sam,\n\nThank you for writing, and I'm so sorry the shirt is not what you hoped for. We know how much a good fit matters and we hear you. Our team looked at your pictures and at the notes on your order again this morning.\n\nHere is what we can do:\n\n1. Keep the shirt and get 30% back ($18.00) to your card.\n2. Return it to us within 30 days for a full refund once it arrives.\n\nWhich one do you prefer?${SIGN}`;
  const g = replyGist(body, { agent: 'Clara' });
  const text = g.parts.map((p) => p.text).join(' ');
  assert.match(text, /30% back \(\$18\.00\)/);
  assert.match(text, /within 30 days for a full refund/);
  assert.ok(!/sorry|Clara|Customer Support|Hi Sam/.test(text));
  assert.ok(g.left > 0, 'what is left out is counted');
  for (const s of ['We will refund you.', 'I will open a claim with the carrier.', 'Use code SORRY10 at checkout.', 'You will hear from us by Friday.', 'We are sending a new one free of charge.', "You don't need to send it back, keep it."]) {
    const long = `${'We understand this is not easy and we appreciate your patience so far. '.repeat(6)}${s}`;
    assert.ok(replyGist(long).parts.some((p) => p.text === s && p.promise), s);
  }
  assert.equal(bodyCore(`Hi Sam,\n\nAll good.\n\nElla\nAdler House Customer Support`), 'All good.');
  assert.equal(replyGist(`I understand you are disappointed and would like a refund. ${'The parcel is moving again and it is with the local carrier. '.repeat(6)}`).parts.some((p) => p.promise), false, 'repeating their wish is not a promise');
  assert.equal(replyGist('I understand, and we will refund you.').parts[0].promise, true);
  assert.equal(askGist([{ direction: 'in', body_text: 'Hi,\nI am wanting to have a status of my\norder please, it has been two weeks.\n\nJo' }]), 'I am wanting to have a status of my order please, it has been two weeks.');
  assert.equal(bodyCore('Hi,\n\nAll good.\n\nClara'), 'All good.');
  assert.equal(replyGist('Your order left on Dec. 22 and arrives soon.').parts.length, 1, '"Dec. 22" is one sentence');
  assert.equal(replyGist('Follow it here: https://t.17track.net/en#nums=YT24. Thanks').parts[0].text, 'Follow it here: t.17track.net.');

  assert.equal(askGist([{ direction: 'in', body_text: "Hi there,\n\nI still haven't received my parcel. It was a gift.\n\nThanks,\nHannah\n\nOn Mon, Dec 1, 2026 at 9:00 AM Clara wrote:\n> We will refund you" }]).includes('refund'), false, 'quoted mail is not theirs');
  assert.match(askGist([{ direction: 'in', body_text: 'Hello, the zip on my jacket broke the second time.' }, { direction: 'out', body_text: 'A photo please?' }, { direction: 'in', body_text: 'Photo attached.' }]), /zip on my jacket broke.*Photo attached/);
  assert.match(askGist([{ direction: 'in', body_text: 'I love the store. The dress is lovely. It is for a wedding in May. If I do not get my money back I will call my bank.' }]), /call my bank/);
  assert.equal(stackOf({ decision: { action_type: 'offer_partial_refund_30' } }), 'Money back');
  assert.equal(stackOf({ decision: { template_key: 'track.overdue' } }), 'Parcel news');
});

test('money on the page is the money in the email, and it is never ticked by code alone', () => {
  const db = tempDb();
  // The plan was tracking news; the reply offers 50%. The page says 50%.
  const sneaky = add(db, { draft: 'Keep it and we send 50% back ($30.00).', qaOk: 1 });
  const c = card(db, sneaky);
  assert.equal(c.money.amount, 30);
  assert.equal(c.stack, 'Money back');
  assert.equal(c.ticked, false);
  assert.equal(card(db, sneaky, { manager: false }).can_tick, false, 'a VA never sends money');
  // 30% of $60 is $18. An email that says $24 shows $24, says so in red, and is not ticked even when checked.
  const wrong = add(db, { draft: 'Keep it with 30% back ($24.00).' });
  qaSubmit(db, { ok: [`${wrong}v1`] });
  assert.equal(card(db, wrong).money.amount, 24);
  assert.equal(card(db, wrong).care.text, '30% is $18.00, the reply says $24.00');
  assert.equal(card(db, wrong).ticked, false);
  for (const draft of ['We will refund you today.', "I'm arranging a free replacement for you now."]) assert.equal(card(db, add(db, { draft })).ticked, false, draft);
  assert.equal(card(db, add(db, { draft: 'Your order #AH1452 was delivered on Dec 22.' })).ticked, true);
});

test('Review: no reply needed closes without an email, and only when it was shown that way', async () => {
  const db = tempDb();
  const pitch = add(db, { inbound: ['We sell dresses wholesale, interested?'], facts: null, draft: 'Thanks for your offer.' });
  const flagged = add(db, { inbound: ['Best supplier prices'], facts: null, draft: 'No thanks.', spam: 1 });
  qaSubmit(db, { no_reply: [`${pitch}v1`] });
  const c = card(db, pitch);
  assert.deepEqual([c.kind, c.stack, c.ticked, c.say], ['noreply', 'No reply needed', true, null]);
  assert.equal(card(db, flagged).ticked, false, 'the writer thinks it is spam: a person ticks it');
  const out = await boardSend(db, { items: [{ ...pick(c), no_reply: false }], now: NOW });
  assert.equal(out.closed, 0);
  assert.equal(get(db, pitch).status, 'drafted');
  const ok = await boardSend(db, { items: [pick(c)], now: NOW });
  assert.deepEqual([ok.sent, ok.closed, ok.not_sent], [0, 1, 0]);
  assert.equal(get(db, pitch).status, 'closed');
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM cs_messages WHERE direction = 'out'`).get().n, 0);
});

test('BBB notices are done by hand', () => {
  const db = tempDb();
  const bbb = add(db, { email: 'case@mail.bbb.org', draft: 'Hello.', facts: null });
  assert.match(card(db, bbb).todo, /bbb\.org/);
  assert.equal(card(db, bbb).place, 'desk');
});

test('an answered question becomes the plan: the other ladder step passes the fact check', () => {
  const db = tempDb();
  const id = add(db, { intent: 'RETURN_COM', inbound: ['I want my money back'], draft: 'Keep it with 30% back ($18.00).' });
  qaSubmit(db, { ask: [{ id: `${id}v1`, question: '2nd ask. A) 50% keep it  B) return only' }] });
  assert.equal(card(db, id).place, 'ask');
  assert.deepEqual(card(db, id).question.options.map((o) => o.text), ['50% keep it', 'return only']);
  assert.equal(boardAnswer(db, { ticket_id: id, answer: 'A) 50% keep it', now: NOW }).card.can_tick, true);
  const step = ladderStep({ action_type: 'x', action: {} }, { ...FACTS, refunds: [{ amount: 10 }] }, getCsStore(db, 'adler-house'), 50);
  assert.equal(step.action.amount, 25, 'on what is still paid');
});

test('fact check: what was already said in the thread is not invented', () => {
  const store = { store_slug: 'adler-house', display_name: 'Adler House', currency: 'USD', locale: 'en-US' };
  const base = { decision: { action: {} }, facts: { found: true, currency: 'USD', paid_total: 60 }, store };
  const thread = [{ direction: 'in', body_text: 'My tracking is LX123456789CN. Give me 70% back.' }, { direction: 'out', body_text: 'We offered 30% ($18.00).' }];
  assert.equal(qaDraft('We see LX123456789CN.', base).ok, false);
  assert.equal(qaDraft('We see LX123456789CN.', { ...base, thread }).ok, true);
  assert.equal(qaDraft('The 30% ($18.00) still stands.', { ...base, thread }).ok, true);
  assert.equal(qaDraft('Here is 70% back.', { ...base, thread }).ok, false, 'a customer asking for it does not make it ours');
  for (const no of ["We're unable to send prepaid return labels.", 'Unfortunately we do not offer prepaid labels.', "We can't provide a prepaid shipping label."]) assert.equal(qaDraft(no, base).ok, true, no);
  for (const yes of ['No problem, here is your prepaid label.', "If it does not fit, we'll send a prepaid label.", 'We will not leave you waiting: we will email a prepaid label.']) assert.equal(qaDraft(yes, base).ok, false, yes);
});

test('a draft that failed the fact check is checked again with today\'s facts', () => {
  const db = tempDb();
  const id = add(db, { draft: 'Your parcel YT2412345678 was delivered.', qaOk: 0, qaReasons: 'code or tracking YT2412345678 is not in the facts' });
  assert.equal(card(db, id).place, 'send');
  const bad = add(db, { draft: 'Here is $99.00.', qaOk: 0, qaReasons: 'amount $99.00 is not in the facts' });
  assert.equal(card(db, bad).place, 'rewrite');
});

test('manager check: short text, only what is new, answers by exception', async () => {
  const db = tempDb();
  const quoted = '\n\nOn Mon, Dec 1, 2026 at 9:00 AM Clara wrote:\n> blah blah old mail'.repeat(1);
  const ids = Array.from({ length: 10 }, (_, i) => add(db, { inbound: [`Hi, I still have no parcel after three weeks, where is it? Number ${i}.${quoted}`], draft: `Your order #AH1452 was delivered on Dec 22. Please check with your neighbours, and tell me if it is not there number ${i}.` }));
  const [ok, fix, twice, missing, hold, ask, pitch] = ids;
  const batch = managerBatch(db, { now: NOW });
  assert.equal(batch.count, 10);
  assert.ok(!/blah blah|Warm regards|Hi Sam/.test(batch.text));
  // Rough tokens (4 characters each): about 130 an email plus the rules once.
  assert.ok(batch.text.length / 4 < 10 * 180 + 700, `${Math.round(batch.text.length / 4)} tokens`);

  const out = qaSubmit(db, {
    ok: [`${ok}v1`, `${ok}v9`, 'nonsense'],
    fix: [{ id: `${fix}v1`, find: 'Please check with your neighbours', replace: 'Please check your letterbox and neighbours', why: 'letterbox first' }, { id: `${twice}v1`, find: 'e', replace: 'x' }, { id: `${missing}v1`, find: 'not in there', replace: 'x' }],
    hold: [{ id: `${hold}v1`, why: 'contradicts the last reply' }],
    ask: [{ id: `${ask}v1`, question: 'A) resend  B) wait' }],
    no_reply: [`${pitch}v1`],
  });
  assert.equal(out.saved, 5);
  const errors = out.results.filter((r) => r.error).map((r) => r.error).join('\n');
  assert.match(errors, /draft changed/);
  assert.match(errors, /not a reply id/);
  assert.match(errors, /times: use a longer piece/);
  assert.match(errors, /is not in the reply/);
  const fixed = card(db, fix);
  assert.match(fixed.reply.body, /letterbox and neighbours[^]*Warm regards,\nClara/);
  assert.deepEqual([fixed.v, fixed.ticked, fixed.checked_by], [2, true, 'Claude']);
  assert.equal(card(db, hold).ticked, false);
  assert.match(card(db, hold).todo, /contradicts/);
  // Checked ones never come back.
  assert.equal(managerBatch(db, { now: NOW }).count, 5);
  qaSubmit(db, { ok: [...ids.slice(7), twice, missing].map((id) => `${id}v1`), reviewer: 'grok' });
  assert.equal(managerBatch(db, { now: NOW }).text, 'Nothing to check.');
  assert.equal(card(db, twice).checked_by, 'Grok');

  // An edit that invents money becomes a hold and the old reply stays.
  const more = add(db, { draft: 'It is on its way.' });
  const r = qaSubmit(db, { fix: [{ id: `${more}v1`, find: 'It is on its way.', replace: 'Here is $40.00.' }] });
  assert.equal(r.results[0].verdict, 'hold');
  assert.equal(card(db, more).v, 1);

  // In chat: "send all" closes the no-reply ones too.
  const sheet = reviewSheet(db, { now: NOW });
  assert.match(sheet.text, /NO REPLY NEEDED/);
  process.env.CS_MCP_SEND = '1';
  try {
    const sent = await sendReviewed(db, { items: [{ ticket_id: pitch, draft_version: 1 }] });
    assert.deepEqual([sent.sent, sent.closed], [0, 1]);
  } finally { delete process.env.CS_MCP_SEND; }
});

test('manager check: what the order earned, from the supplier invoice, and what the offer leaves', async () => {
  const db = tempDb();
  assert.equal(orderMoney(db, 'adler-house', FACTS).cost, null);
  const id = add(db, { intent: 'RETURN_COM', inbound: ['It is too thin, I want my money back'], draft: 'Keep it with 30% back ($18.00).' });
  db.exec('PRAGMA foreign_keys = OFF');
  db.prepare(`INSERT INTO pnl_cogs_invoice_lines (invoice_id, store_slug, order_name, amount_store) VALUES (1, 'adler-house', '#AH1452', 21.5)`).run();
  assert.deepEqual(orderMoney(db, 'adler-house', { ...FACTS, refunds: [{ amount: 10 }] }), { paid: 60, refunded: 10, cost: 21.5, left: 28.5 });
  const tool = csDeskToolDefs(db).cs_qa_batch;
  const { content } = await tool[2]({});
  assert.match(content[0].text, /^You are the customer service manager/, 'plain text, not JSON');
  assert.match(content[0].text, new RegExp(`== ${id}v1 · Adler House · Money back\\n.*\\nmoney: cost us \\$21\\.50, \\$38\\.50 left before ads · \\$20\\.50 after this offer`));
  const saved = JSON.parse((await csDeskToolDefs(db).cs_qa_submit[2]({ ok: [`${id}v1`], agent: 'grok' })).content[0].text);
  assert.deepEqual(saved, { saved: 1 });
});

test('the supplier message stays on the list after the customer got their answer', async () => {
  const db = tempDb();
  const id = add(db, { intent: 'WRONG_ITEM', thread: [['in', 'You sent the wrong size, I got an XL', 3], ['out', 'So sorry! A replacement, or your money back?', 2.5], ['in', 'Please send a replacement in M', 1]], draft: 'Thank you, the right size is being prepared.' });
  assert.equal(supplierMessages(db, { now: NOW }).messages.length, 1);
  assert.equal((await boardSend(db, { items: [pick(card(db, id))], now: NOW })).sent, 1);
  assert.deepEqual(supplierMessages(db, { now: NOW }).messages.map((m) => m.ticket_id), [id]);
  assert.equal(supplierMessages(db, { now: NOW + 4 * DAY }).messages.length, 0);
});

test('an edit on the Review page is saved, checked and ticked as yours', () => {
  const db = tempDb();
  const id = add(db, { draft: 'Soon.' });
  const out = boardEdit(db, { ticket_id: id, draft_version: 1, body: `Your order #AH1452 was delivered on Dec 22.${SIGN}`, now: NOW });
  assert.deepEqual([out.facts_ok, out.card.ticked, out.card.checked_by], [true, true, 'you']);
  // A manager may type the store's own step, with the right amount. A VA may not, and 40% is nobody's.
  const step = (v, text, manager = true) => boardEdit(db, { ticket_id: id, draft_version: v, body: `${text}${SIGN}`, manager, now: NOW }).facts_ok;
  assert.equal(step(2, 'Keep it with 30% back ($18.00).'), true);
  assert.equal(step(3, 'Keep it with 30% back ($24.00).'), false);
  assert.equal(step(4, 'Keep it with 40% back ($24.00).'), false);
  assert.equal(step(5, 'Keep it with 30% back, $18.00.', false), false);
});
