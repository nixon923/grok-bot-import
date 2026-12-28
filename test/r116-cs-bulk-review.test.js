// R116: Support → Review all. The desk version of the v7 review sheet: one card per open reply,
// grouped Good to go / Needs you / Do in the Inbox, ticked by default only when safe, sent in one
// click with the exact versions the person saw. Works with no AI (code rules) or with Claude QA.
// Mock mail only: nothing is emailed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { boardAnswer, boardEdit, boardSend, parseQuestion, reviewBoard } from '../server/cs/board.js';
import { qaSubmit } from '../server/cs/review.js';
import { mountCs } from '../server/cs/routes.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-27T12:00:00Z');
const DAY = 86400000;
mock.timers.enable({ apis: ['Date'], now: NOW });
const at = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
function tempDb() {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r116-')) });
  db.prepare('UPDATE cs_stores SET pushback_first = 0').run();
  return db;
}

const SIGN = '\n\nClara\n*Adler House Customer Support*';
const FACTS = {
  found: true, matched_by: 'order_number', order_id: 'gid://o/1', order_number: '#AH1452', created_at: at(20), financial_status: 'paid',
  fulfillment_status: 'fulfilled', paid_total: 60, currency: 'USD', line_items: [{ title: 'Linen Shirt', variant: 'M', qty: 1, price: 60 }],
  tracking: { number: 'YT2412345678', carrier: 'YunExpress', shipped_at: at(18) }, delivered_at: at(5), refunds: [],
};

let seq = 0;
function addTicket(db, { email, subject = 'Order', intent = 'WISMO', facts = FACTS, inbound = ['Where is my order?'], draft = null, status = 'drafted', actionType = null, actionJson = null, risk = null, draftAt = at(1) } = {}) {
  seq += 1;
  const id = Number(db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, intent, status, action_type, action_json, risk, order_number, order_facts_json, created_at, updated_at, last_inbound_at)
    VALUES ('adler-house', ?, ?, 'Sam', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(`mock-r116-${seq}`, email || `c${seq}@example.com`, subject, intent, status, actionType, actionJson, risk, facts?.order_number || null, facts ? JSON.stringify(facts) : null, at(2), at(2), at(1.5)).lastInsertRowid);
  inbound.forEach((body, i) => db.prepare(`INSERT INTO cs_messages (ticket_id, direction, from_email, body_text, sent_at, created_at) VALUES (?, 'in', ?, ?, ?, ?)`)
    .run(id, email || `c${seq}@example.com`, body, at(1.5 - i * 0.1), at(1.5 - i * 0.1)));
  if (draft) db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, prompt_version, qa_ok, draft_source, created_at) VALUES (?, 1, ?, 'test', 'v6', 1, 'claude', ?)`).run(id, draft, draftAt);
  return id;
}
const card = (board, id) => board.cards.find((c) => c.id === id);
const status = (db, id) => db.prepare('SELECT status FROM cs_tickets WHERE id = ?').get(id).status;
const OFFER = JSON.stringify({ type: 'offer', pct: 30, amount: 18, currency: 'USD' });

test('questions with options become buttons', () => {
  assert.deepEqual(parseQuestion('2nd refund this year. A) 30% keep it  B) return only'), {
    text: '2nd refund this year.', options: [{ key: 'A', text: '30% keep it' }, { key: 'B', text: 'return only' }],
  });
  assert.deepEqual(parseQuestion('Should we resend it?'), { text: 'Should we resend it?', options: [] });
  assert.equal(parseQuestion(''), null);
});

test('board: no AI needed. Safe replies are ticked by the code rules; money and unread ones wait for a person', () => {
  const db = tempDb();
  const safe = addTicket(db, { draft: `Hi Sam,\n\nYour order #AH1452 was delivered on Dec 22.${SIGN}` });
  const offer = addTicket(db, { intent: 'RETURN_COM', inbound: ['Too small, I want my money back'], actionType: 'offer_partial_refund_30', actionJson: OFFER, draft: `Hi Sam,\n\nKeep it with 30% back ($18.00).${SIGN}` });
  const chargeback = addTicket(db, { facts: { ...FACTS, has_open_dispute: true }, draft: `Hi,\n\nSorry.${SIGN}` });
  const stale = addTicket(db, { inbound: ['Where is it?', 'Hello?? Any news?'], draft: `Hi,\n\nOn its way.${SIGN}`, draftAt: at(1.6) });
  const writing = addTicket(db, {});

  const board = reviewBoard(db, { now: NOW });
  assert.equal(board.total, 5);
  assert.deepEqual(board.counts, { go: 1, you: 2, desk: 2, money: 0 });
  assert.match(board.summary, /5 emails waiting\. 1 looks good and is ticked, 2 need you, 2 must be done in the Inbox\./);
  // Needs you comes first, then Good to go, then the Inbox ones.
  assert.deepEqual([...new Set(board.cards.map((c) => c.group))], ['you', 'go', 'desk']);

  const s = card(board, safe);
  assert.equal(s.group, 'go');
  assert.equal(s.checked_by, 'rules');
  assert.equal(s.ticked, true);
  assert.match(s.order.line, /#AH1452 · \$60\.00 paid · 1x Linen Shirt \(M\) · delivered/);
  assert.equal(s.thread.messages.at(-1).latest, true);
  assert.equal(s.reply.version, 1);
  assert.ok(s.sig);

  const o = card(board, offer);
  assert.equal(o.group, 'you');
  assert.equal(o.kind, 'read');
  assert.equal(o.ticked, false);
  assert.equal(o.can_tick, true);
  assert.equal(o.money.text, 'Offers $18.00 back (30%)');
  assert.equal(o.warnings[0].level, 'money');

  assert.equal(card(board, chargeback).group, 'desk');
  assert.equal(card(board, chargeback).can_tick, false);
  assert.match(card(board, chargeback).todo, /chargeback/);
  assert.equal(card(board, stale).kind, 'stale');
  assert.equal(card(board, stale).can_tick, false);
  assert.equal(card(board, writing).kind, 'writing');
});

test('board with Claude QA: ok lines go, questions ask, flags need a look; answering unlocks it', () => {
  const db = tempDb();
  const ok = addTicket(db, { draft: `Hi Sam,\n\nYour order #AH1452 was delivered.${SIGN}` });
  const ask = addTicket(db, { intent: 'RETURN_COM', inbound: ['Refund and I keep it'], actionType: 'offer_partial_refund_30', actionJson: OFFER, draft: `Hi Sam,\n\nKeep it with 30% back ($18.00).${SIGN}` });
  const hold = addTicket(db, { draft: `Hi,\n\nSoon.${SIGN}` });
  qaSubmit(db, { reviews: [
    { ticket_id: ok, draft_version: 1, verdict: 'ok', line: 'Where is it → delivered Dec 22, check neighbours' },
    { ticket_id: ask, draft_version: 1, verdict: 'ask', line: 'Wants refund + keep it', question: '2nd ask this month. A) 30% keep it  B) return only' },
    { ticket_id: hold, draft_version: 1, verdict: 'hold', line: 'Where is it → vague', issues: 'no tracking in the reply' },
  ], now: NOW });

  const board = reviewBoard(db, { now: NOW });
  assert.equal(card(board, ok).checked_by, 'Claude');
  assert.equal(card(board, ok).headline, 'Where is it → delivered Dec 22, check neighbours');
  const a = card(board, ask);
  assert.equal(a.kind, 'ask');
  assert.equal(a.can_tick, false);
  assert.deepEqual(a.question.options.map((x) => x.key), ['A', 'B']);
  assert.equal(card(board, hold).kind, 'flagged');
  assert.match(card(board, hold).todo, /Claude flagged it: no tracking/);

  const answered = boardAnswer(db, { ticket_id: ask, answer: 'A) 30% keep it', remember: true, now: NOW });
  assert.equal(answered.card.kind, 'answered');
  assert.equal(answered.card.can_tick, true);
  assert.equal(answered.rule_saved, true);
  assert.ok(db.prepare(`SELECT 1 FROM cs_playbook_rules WHERE body LIKE '%Do: A) 30% keep it%'`).get(), 'saved as a playbook rule');
});

test('edits: the code fact check runs; a clean edit counts as checked by you, an invented amount cannot go', () => {
  const db = tempDb();
  const id = addTicket(db, { inbound: ['Where is it?', 'Still nothing'], draft: `Hi,\n\nOn its way.${SIGN}`, draftAt: at(1.6) });
  assert.equal(card(reviewBoard(db, { now: NOW }), id).kind, 'stale');

  const bad = boardEdit(db, { ticket_id: id, draft_version: 1, body: `Hi Sam,\n\nHere is $99.00 for the wait.${SIGN}`, now: NOW });
  assert.equal(bad.facts_ok, false);
  assert.equal(bad.card.kind, 'fix');
  assert.equal(bad.card.can_tick, false);
  assert.match(bad.card.todo, /\$99\.00/);

  assert.throws(() => boardEdit(db, { ticket_id: id, draft_version: 1, body: 'x', now: NOW }), /changed while you were editing/);
  const good = boardEdit(db, { ticket_id: id, draft_version: 2, body: `Hi Sam,\n\nOrder #AH1452 was delivered on Dec 22. Please check with neighbours.${SIGN}`, now: NOW });
  assert.equal(good.facts_ok, true);
  assert.equal(good.card.group, 'go');
  assert.equal(good.card.checked_by, 'you');
  assert.equal(good.card.reply.version, 3);
});

test('send: only what can go, exactly the version seen; VAs never send money', async () => {
  const db = tempDb();
  const safe = addTicket(db, { draft: `Hi Sam,\n\nYour order #AH1452 was delivered.${SIGN}` });
  const offer = addTicket(db, { intent: 'RETURN_COM', inbound: ['Too small'], actionType: 'offer_partial_refund_30', actionJson: OFFER, draft: `Hi Sam,\n\nKeep it with 30% back ($18.00).${SIGN}` });
  const changed = addTicket(db, { draft: `Hi,\n\nDelivered.${SIGN}` });
  const blocked = addTicket(db, { facts: { ...FACTS, has_open_dispute: true }, draft: `Hi,\n\nSorry.${SIGN}` });
  const board = reviewBoard(db, { now: NOW });
  const pick = (id) => ({ ticket_id: id, draft_version: card(board, id).v, sig: card(board, id).sig });

  // Someone edits #changed after the board loaded.
  boardEdit(db, { ticket_id: changed, draft_version: 1, body: `Hi Sam,\n\nOrder #AH1452 was delivered.${SIGN}`, now: NOW });

  // A VA: money is manager work, the safe one goes (no spot-check sample with random 0.99).
  const va = await boardSend(db, { items: [pick(safe), pick(offer)], manager: false, random: () => 0.99, now: NOW });
  assert.equal(va.sent, 1);
  assert.match(va.results.find((r) => r.ticket_id === offer).reason, /A manager sends replies that offer money/);
  assert.equal(status(db, safe), 'sent');

  // The owner: the offer goes, the changed one and the chargeback do not.
  const out = await boardSend(db, { items: [pick(offer), pick(changed), pick(blocked), pick(safe)], now: NOW });
  assert.equal(out.sent, 1);
  const why = Object.fromEntries(out.results.map((r) => [r.ticket_id, r.reason]));
  assert.equal(status(db, offer), 'sent');
  assert.match(why[changed], /changed since you looked/);
  assert.match(why[blocked], /chargeback/);
  assert.match(why[safe], /Already sent/);
  assert.ok(db.prepare(`SELECT 1 FROM cs_events WHERE kind = 'board_sent' AND ticket_id = ?`).get(offer));
});

test('a VA approval can be picked for a manager spot check instead of sending', async () => {
  const db = tempDb();
  const id = addTicket(db, { draft: `Hi Sam,\n\nYour order #AH1452 was delivered.${SIGN}` });
  const c = card(reviewBoard(db, { now: NOW, manager: false }), id);
  const out = await boardSend(db, { items: [{ ticket_id: id, draft_version: c.v, sig: c.sig }], manager: false, random: () => 0, now: NOW });
  assert.equal(out.sent, 0);
  assert.equal(out.results[0].held, true);
  assert.equal(status(db, id), 'qa_hold');
});

test('HTTP: GET /cs/board, POST /cs/board/send and /edit', async () => {
  const db = tempDb();
  const id = addTicket(db, { draft: `Hi Sam,\n\nYour order #AH1452 was delivered.${SIGN}` });
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountCs(api, db, { random: () => 0.5, now: () => NOW });
  app.use('/api', api);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, pathname, body) => {
    const r = await fetch(base + pathname, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  try {
    const board = await call('GET', '/api/cs/board');
    assert.equal(board.status, 200);
    const c = board.body.cards.find((x) => x.id === id);
    assert.equal(c.ticked, true);
    assert.equal((await call('GET', `/api/cs/board/${id}`)).body.card.id, id);
    assert.equal((await call('GET', '/api/cs/board?store=nope')).status, 404);
    const edit = await call('POST', `/api/cs/board/${id}/edit`, { draft_version: c.v, body: '' });
    assert.equal(edit.status, 400);
    const sent = await call('POST', '/api/cs/board/send', { items: [{ ticket_id: id, draft_version: c.v, sig: c.sig }] });
    assert.equal(sent.body.sent, 1);
    assert.equal(sent.body.results[0].mock, true);
  } finally {
    server.close();
  }
});
