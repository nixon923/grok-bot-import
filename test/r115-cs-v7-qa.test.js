// R115: support desk v7, the QA manager. Photos count as proof, push back first, "which
// order?" when an email has several, customer trust, signed supplier photo links, and the
// MCP review flow: QA batch → verdicts → one-line sheet → send exactly what the owner saw.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { openDatabase } from '../server/db.js';
import { csDeskToolDefs } from '../server/cs/mcpDesk.js';
import { photoLinksFor, photoToken, verifyPhotoToken } from '../server/cs/photoLinks.js';
import { decide, threadFacts } from '../server/cs/policy.js';
import { matchNote } from '../server/cs/prompts.js';
import { qaDraft } from '../server/cs/qa.js';
import { managerBatch } from '../server/cs/manager.js';
import { answerOwner, qaSubmit, reviewSheet, sendReviewed } from '../server/cs/review.js';
import { getCsStore } from '../server/cs/schema.js';
import { customerTrust } from '../server/cs/trust.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-27T12:00:00Z');
const DAY = 86400000;
mock.timers.enable({ apis: ['Date'], now: NOW });
const at = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r115-')) });

const SIGN = '\n\nClara\n*Adler House Customer Support*';
const FACTS = {
  found: true, matched_by: 'order_number', order_id: 'gid://o/1', order_number: '#AH1452', created_at: at(20), financial_status: 'paid',
  fulfillment_status: 'fulfilled', paid_total: 60, currency: 'USD', line_items: [{ title: 'Linen Shirt', variant: 'M', qty: 1, price: 60 }],
  tracking: { number: 'YT2412345678', carrier: 'YunExpress', shipped_at: at(18) }, delivered_at: at(5), refunds: [],
};

let seq = 0;
function addTicket(db, { email = 'sam@example.com', subject = 'Order', intent = 'WISMO', facts = FACTS, inbound = ['Where is it?'], out = [], draft = null, status = 'drafted', attachments = null, actionType = null } = {}) {
  seq += 1;
  const id = Number(db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, intent, status, action_type, order_number, order_facts_json, created_at, updated_at, last_inbound_at)
    VALUES ('adler-house', ?, ?, 'Sam', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(`mock-r115-${seq}`, email, subject, intent, status, actionType, facts?.order_number || null, facts ? JSON.stringify(facts) : null, at(2), at(2), at(1)).lastInsertRowid);
  inbound.forEach((body, i) => db.prepare(`INSERT INTO cs_messages (ticket_id, direction, from_email, body_text, sent_at, created_at, attachments_json) VALUES (?, 'in', ?, ?, ?, ?, ?)`)
    .run(id, email, body, at(1.5 - i * 0.1), at(1.5 - i * 0.1), i === inbound.length - 1 ? attachments : null));
  out.forEach((body) => db.prepare(`INSERT INTO cs_messages (ticket_id, direction, from_email, body_text, sent_at, created_at) VALUES (?, 'out', 'support@adlerhouse.co', ?, ?, ?)`).run(id, body, at(1.8), at(1.8)));
  if (draft) {
    db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, prompt_version, qa_ok, draft_source, created_at) VALUES (?, 1, ?, 'test', 'v6', 1, 'claude', ?)`).run(id, draft, at(1));
  }
  return id;
}

test('photos in the thread count as proof: a fault claim with a photo gets the offer, not "send a photo"', () => {
  const store = { ladder_first_pct: 30, currency: 'USD' };
  const messages = [{ direction: 'in', attachments_json: JSON.stringify([{ filename: 'tear.jpg', mime_type: 'image/jpeg' }]) }];
  assert.equal(threadFacts(FACTS, messages).photo_provided, true);
  assert.equal(decide({ text: 'The seam arrived ripped', facts: FACTS, store }).action_type, 'ask_photo');
  const withPhoto = decide({ text: 'The seam arrived ripped', facts: FACTS, store, messages });
  assert.equal(withPhoto.action_type, 'offer_partial_refund_30');
  assert.equal(withPhoto.action.amount, 18);
});

test('push back first: the first reply to a return asks why + photos, no money; the ladder starts on their answer', () => {
  const store = { ladder_first_pct: 30, ladder_label_pct: 50, currency: 'USD', pushback_first: 1, return_window_days: 30 };
  const first = decide({ text: 'I want to return this shirt for a refund', facts: FACTS, store, messages: [{ direction: 'in' }] });
  assert.equal(first.action_type, 'ask_photo');
  assert.equal(first.template_key, 'return.pushback');
  assert.equal(first.action.amount, undefined);
  const size = decide({ text: 'It is too small', facts: FACTS, store, messages: [{ direction: 'in' }] });
  assert.equal(size.template_key, 'exchange.pushback');
  const second = decide({ text: 'I just want to return it', facts: FACTS, store, messages: [{ direction: 'in' }, { direction: 'out' }, { direction: 'in' }] });
  assert.equal(second.action_type, 'offer_partial_refund_30');
  // Off per store, and outside the window the decline still wins.
  assert.equal(decide({ text: 'return please', facts: FACTS, store: { ...store, pushback_first: 0 }, messages: [{ direction: 'in' }] }).action_type, 'offer_partial_refund_30');
  const late = { ...FACTS, delivered_at: at(60) };
  assert.equal(decide({ text: 'return please', facts: late, store, messages: [{ direction: 'in' }] }).template_key, 'return.outside_window');
});

test('several orders on one email: ask which one before any offer, and QA allows those order numbers', () => {
  const facts = { ...FACTS, matched_by: 'email', email_orders: [{ name: '#AH1452', created_at: at(20), items: ['Linen Shirt'] }, { name: '#AH1460', created_at: at(10), items: ['Wool Coat'] }] };
  const store = { ladder_first_pct: 30, currency: 'USD' };
  const d = decide({ text: 'The item arrived damaged, I want a refund', facts, store });
  assert.equal(d.action_type, 'ask_order_number');
  assert.equal(d.template_key, 'track.which_order');
  assert.deepEqual(d.action.orders, ['#AH1452', '#AH1460']);
  assert.match(matchNote(facts), /2 orders.*ask which one/);
  // Tracking questions are still answered (no money moves).
  assert.notEqual(decide({ text: 'Where is my order?', facts, store }).action_type, 'ask_order_number');
  assert.equal(qaDraft('Is this about AH1452 or AH1460?', { decision: d, facts, store }).ok, true);
});

test('customer trust: repeat refunders and "not received" on a delivered parcel', () => {
  const db = tempDb();
  for (let i = 0; i < 2; i += 1) {
    const old = addTicket(db, { email: 'repeat@example.com', inbound: ['refund please'] });
    db.prepare(`INSERT INTO cs_refunds (ticket_id, store_slug, kind, amount, currency, status, created_at) VALUES (?, 'adler-house', 'partial', 20, 'USD', 'done', ?)`).run(old, at(40));
  }
  const id = addTicket(db, { email: 'repeat@example.com', inbound: ['It never arrived, refund me'] });
  const trust = customerTrust(db, db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id), { facts: FACTS });
  assert.equal(trust.level, 'high');
  assert.match(trust.text, /2 refunds before \(\$40\)/);
  assert.match(trust.text, /carrier shows delivered/);
  const clean = addTicket(db, { email: 'new@example.com', inbound: ['Where is my order?'], facts: { ...FACTS, delivered_at: null } });
  assert.equal(customerTrust(db, db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(clean), { facts: { ...FACTS, delivered_at: null } }).level, 'normal');
});

test('supplier photo links: signed, expire, tamper-proof, images only', () => {
  const db = tempDb();
  const token = photoToken(41, 0, NOW);
  assert.deepEqual(verifyPhotoToken(token, NOW), { messageId: 41, index: 0 });
  assert.equal(verifyPhotoToken(token.replace(/^41/, '42'), NOW), null);
  assert.equal(verifyPhotoToken(token, NOW + 61 * DAY), null);
  const id = addTicket(db, { intent: 'DEFECT', inbound: ['Ripped, see photos'], attachments: JSON.stringify([{ filename: 'a.jpg', mime_type: 'image/jpeg' }, { filename: 'invoice.pdf', mime_type: 'application/pdf' }, { filename: 'b.png' }]) });
  const links = photoLinksFor(db, id, { now: NOW });
  assert.equal(links.length, 2);
  assert.ok(links.every((l) => /^https:\/\/moarbrands\.com\/cs\/photo\/\d+\.\d+\.\d+\.[\w-]{24}$/.test(l)));
});

test('QA flow: batch → verdicts → sheet → send exactly the reviewed versions (gated by CS_MCP_SEND)', async () => {
  const db = tempDb();
  db.prepare('UPDATE cs_stores SET pushback_first = 0').run();
  const ok = addTicket(db, { inbound: ['Where is my order AH1452?'], draft: `Hi Sam,\n\nYour order #AH1452 was delivered.${SIGN}` });
  const ask = addTicket(db, { email: 'b@example.com', intent: 'RETURN_COM', inbound: ['I want a refund and to keep it'], draft: `Hi Sam,\n\nYou can keep it with 30% back ($18.00).${SIGN}`, actionType: 'offer_partial_refund_30' });
  const bad = addTicket(db, { email: 'c@example.com', inbound: ['Where is it?'], draft: `Hi,\n\nTracking soon.${SIGN}` });
  const stale = addTicket(db, { email: 'd@example.com', inbound: ['Where is it?'], draft: `Hi,\n\nOn its way.${SIGN}` });
  const unreviewed = addTicket(db, { email: 'e@example.com', inbound: ['Hello?'], draft: `Hi,\n\nThanks!${SIGN}` });

  const batch = managerBatch(db, { now: NOW });
  assert.equal(batch.count, 5);
  assert.match(batch.text, new RegExp(`== ${ok}v1 · Adler House`));
  assert.match(batch.text, /order: #AH1452 · \$60\.00 paid · 1x Linen Shirt \(M\) · delivered Dec 22/);
  assert.ok(!/PLAYBOOK/.test(batch.text), 'the playbook is only sent when asked for');
  assert.match(managerBatch(db, { now: NOW, includePlaybook: true }).text, /PLAYBOOK/);

  const saved = qaSubmit(db, {
    reviews: [
      { ticket_id: ok, draft_version: 1, verdict: 'ok', line: 'Where is it → delivered Dec 22, check neighbours' },
      { ticket_id: ask, draft_version: 1, verdict: 'ask', line: 'Wants refund + keep it', question: '2nd ask this month. A) 30% keep it  B) return only' },
      { ticket_id: bad, draft_version: 1, verdict: 'fixed', line: 'Where is it → tracking', body: `Hi,\n\nHere is $99.00 for the wait.${SIGN}` },
      { ticket_id: stale, draft_version: 1, verdict: 'ok', line: 'Where is it → on its way' },
      { ticket_id: unreviewed, draft_version: 7, verdict: 'ok', line: 'x' },
    ],
  });
  assert.equal(saved.saved, 4);
  assert.match(saved.results.find((r) => r.ticket_id === unreviewed).error, /draft changed/);
  const fixed = saved.results.find((r) => r.ticket_id === bad);
  assert.equal(fixed.verdict, 'hold', 'a fix that invents money fails the code fact check');
  assert.match(fixed.issues, /amount \$99\.00 is not in the facts/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cs_drafts WHERE ticket_id = ?').get(bad).n, 1, 'the failed fix did not replace the draft');
  // The customer writes again after the draft: never send the old answer.
  db.prepare(`INSERT INTO cs_messages (ticket_id, direction, body_text, sent_at, created_at) VALUES (?, 'in', 'Hello??', ?, ?)`).run(stale, at(0.1), at(0.1));

  const sheet = reviewSheet(db, { now: NOW });
  assert.match(sheet.text, /READY: send as written \(1\)\n 1\. #AH1452 · Where is it → delivered Dec 22, check neighbours\n/);
  assert.match(sheet.text, /ASK YOU.*\n.*\n\s+\? 2nd ask this month\. A\) 30% keep it {2}B\) return only/);
  assert.match(sheet.text, /HOLD.*\n.*your fix failed the code fact check/);
  assert.match(sheet.text, /NOT REVIEWED YET \(1\)/);
  assert.match(sheet.text, /customer wrote again after this draft/);
  assert.equal(sheet.items.length, 5);
  const item = (id) => sheet.items.find((i) => i.ticket_id === id);

  delete process.env.CS_MCP_SEND;
  await assert.rejects(sendReviewed(db, { items: [item(ok)] }), /CS_MCP_SEND=1/);
  process.env.CS_MCP_SEND = '1';
  try {
    const out = await sendReviewed(db, { items: [item(ok), item(ask), item(bad), item(stale), item(unreviewed)].map(({ ticket_id, draft_version }) => ({ ticket_id, draft_version })) });
    assert.equal(out.sent, 1);
    const why = Object.fromEntries(out.results.map((r) => [r.ticket_id, r.skipped || (r.sent ? 'sent' : r.error)]));
    assert.equal(why[ok], 'sent');
    assert.match(why[ask], /review says ask/);
    assert.match(why[bad], /review says hold/);
    assert.match(why[stale], /customer wrote again/);
    assert.equal(why[unreviewed], 'not reviewed');
    assert.equal(db.prepare('SELECT status FROM cs_tickets WHERE id = ?').get(ok).status, 'sent');
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM cs_events WHERE kind = 'mcp_sent'`).get().n, 1);

    // The owner answers the question, the rule is saved, the owner names the line: it sends.
    const answered = answerOwner(db, { ticket_id: ask, answer: 'A, but only once per customer', rule: { title: 'Keep-it refund once', body: 'Offer keep-it partial refunds once per customer per year.' } });
    assert.equal(answered.answered, true);
    assert.ok(answered.rule_saved);
    addTicket(db, { email: 'new@example.com', draft: `Hi,\n\nIt is on its way.${SIGN}` });
    assert.match(managerBatch(db, { now: NOW }).text, /The owner already decided[^]*only once per customer/);
    const named = await sendReviewed(db, { items: [{ ...item(ask), override: true }].map(({ ticket_id, draft_version, override }) => ({ ticket_id, draft_version, override })) });
    assert.equal(named.sent, 1);
    // "offer 50%": the other ladder step passes the fact check only with the amount code worked out.
    const step = addTicket(db, { email: 'g@example.com', intent: 'RETURN_COM', inbound: ['Return it'], out: ['Why?'], draft: `Hi,\n\nKeep it with 30% back ($18.00).${SIGN}`, actionType: 'offer_partial_refund_30' });
    assert.equal(qaSubmit(db, { reviews: [{ ticket_id: step, draft_version: 1, verdict: 'fixed', line: 'x', body: `Hi,\n\nKeep it with 50% back ($30.00).${SIGN}` }] }).results[0].verdict, 'hold');
    assert.equal(qaSubmit(db, { reviews: [{ ticket_id: step, draft_version: 1, verdict: 'fixed', line: 'Return → keep it with 50% ($30.00)', owner_offer_pct: 50, body: `Hi,\n\nKeep it with 50% back ($30.00).${SIGN}` }] }).results[0].verdict, 'fixed');
    assert.match(qaSubmit(db, { reviews: [{ ticket_id: step, draft_version: 2, verdict: 'fixed', line: 'x', owner_offer_pct: 100, body: 'Full refund' }] }).results[0].error, /owner_offer_pct must be one of 30, 50/);
    // Already sent: never twice.
    assert.equal((await sendReviewed(db, { items: [{ ticket_id: ok, draft_version: 1 }] })).results[0].skipped, 'ticket is sent');
  } finally {
    delete process.env.CS_MCP_SEND;
  }
});

test('sheet: Shopify-first tickets stay in the desk; supplier messages are grouped with photo links', () => {
  const db = tempDb();
  db.prepare(`UPDATE cs_stores SET supplier_whatsapp = '+8613800000000' WHERE store_slug = 'adler-house'`).run();
  const notMe = addTicket(db, { intent: 'ORDER_CHECK', inbound: ['Not me, I did not place this'], draft: `Hi,\n\nWe are cancelling.${SIGN}` });
  db.prepare(`UPDATE cs_tickets SET risk = 'fraud' WHERE id = ?`).run(notMe);
  const damaged = addTicket(db, { email: 'f@example.com', intent: 'DEFECT', inbound: ['Ripped on arrival, please send a replacement'], out: ['So sorry! A replacement or money back?'], draft: `Hi,\n\nSorry!${SIGN}`, attachments: JSON.stringify([{ filename: 'rip.jpg', mime_type: 'image/jpeg' }]) });
  // R119: same fault, but we have not replied yet: no supplier message.
  addTicket(db, { email: 'g@example.com', intent: 'DEFECT', inbound: ['Ripped on arrival'], draft: `Hi,\n\nSorry!${SIGN}` });
  const sheet = reviewSheet(db, { now: NOW });
  assert.match(sheet.text, /IN THE DESK.*\n.*not their order: cancel \+ refund in Shopify first/);
  assert.equal(sheet.suppliers.length, 1);
  assert.deepEqual(sheet.suppliers[0].ticket_ids, [damaged]);
  assert.match(sheet.suppliers[0].text, /Photos: https:\/\/moarbrands\.com\/cs\/photo\//);
  assert.match(sheet.suppliers[0].whatsapp_url, /^https:\/\/wa\.me\/8613800000000\?text=/);
  assert.ok(!/sam@example\.com|Sam\b/.test(sheet.suppliers[0].text), 'no customer details to the supplier');
});

test('MCP: the six v7 tools are registered and push back is a per-store setting', async () => {
  const db = tempDb();
  const defs = csDeskToolDefs(db);
  for (const name of ['cs_qa_batch', 'cs_qa_submit', 'cs_review_sheet', 'cs_send_reviewed', 'cs_answer_owner', 'cs_mark_supplier_sent']) assert.ok(defs[name], name);
  assert.equal(getCsStore(db, 'adler-house').pushback_first, 1);
  const out = await defs.cs_update_settings[2]({ store: 'adler-house', changes: { pushback_first: false } });
  assert.ok(!out.isError);
  assert.equal(getCsStore(db, 'adler-house').pushback_first, 0);
  const sent = await defs.cs_send_reviewed[2]({ items: [{ ticket_id: 1, draft_version: 1 }] });
  assert.equal(sent.isError, true);
  assert.match(JSON.parse(sent.content[0].text).error, /CS_MCP_SEND=1/);
});
