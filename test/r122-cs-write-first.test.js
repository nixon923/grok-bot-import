// R122: replacements are not free and an exchange is one of three options; the medium-risk order
// email is our proof for a dispute; Claude or Grok can open a case and write first over MCP.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { openDatabase } from '../server/db.js';
import { answerLine } from '../server/cs/brief.js';
import { ensurePlaybookSeeded, listChanges, playbookText } from '../server/cs/deskSettings.js';
import { deskTicket } from '../server/cs/deskRoutes.js';
import { buildMime } from '../server/cs/gmail.js';
import { csDeskToolDefs, csGetTicket } from '../server/cs/mcpDesk.js';
import { activeOrderCheck, orderCheckEmail, orderCheckEvidence, orderCheckForOrder, recordOrderCheckReply, scanOrderChecks } from '../server/cs/orderCheck.js';
import { findCase, writeCase } from '../server/cs/outreach.js';
import { EXCHANGE_MACRO_R122, PLAYBOOK_R122 } from '../server/cs/playbookR122.js';
import { classifyOrderCheckReply, decide, replyOnly } from '../server/cs/policy.js';
import { STYLE_RULES, TEMPLATES, renderFallback, stripQuoted } from '../server/cs/prompts.js';
import { WORKER_INSTRUCTIONS } from '../server/cs/claudeQueue.js';
import { qaDraft } from '../server/cs/qa.js';
import { reviewBoard } from '../server/cs/board.js';
import { managerBatch } from '../server/cs/manager.js';
import { reviewSheet, sendReviewed } from '../server/cs/review.js';
import { redraftTicket, resweepOpenNoise, runStore } from '../server/cs/run.js';
import { getCsStore, SEED_MACROS } from '../server/cs/schema.js';
import { supplierMessageFor } from '../server/cs/supplierText.js';
import { sendTicket } from '../server/cs/send.js';
import { encrypt } from '../server/crypto.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-29T12:00:00Z');
const DAY = 86400000;
mock.timers.enable({ apis: ['Date'], now: NOW });
const iso = (ms) => new Date(ms).toISOString();
const at = (daysAgo) => iso(NOW - daysAgo * DAY);
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r122-')) });
const SIGN = '\n\nWarm regards,\nClara\n*Adler House Customer Support*';

const ORDER = {
  found: true, matched_by: 'order_number', order_id: 'gid://shopify/Order/1', order_number: '#AH1495', created_at: at(6),
  financial_status: 'paid', fulfillment_status: 'unfulfilled', paid_total: 60, currency: 'USD', customer_first_name: 'Cara', customer_email: 'cara@example.com',
  shipping_address: { name: 'Cara Bell', address1: '12 Oak Street', zip: '90210', city: 'Los Angeles' },
  line_items: [{ title: 'Plaid Maxi Skirt', variant: 'M', qty: 1, price: 60 }], tracking: null, delivered_at: null, refunds: [],
};
// Shopify, as the lookup answers it: by number, else by email.
const lookupFor = (slug) => async ({ orderNumber, email }) => {
  if (slug !== 'adler-house') return { found: false };
  if (String(orderNumber || '').replace(/\D/g, '') === '1495') return { ...ORDER };
  if (String(email || '').toLowerCase() === 'cara@example.com') return { ...ORDER, matched_by: 'email' };
  return { found: false };
};
const shipped = { ...ORDER, fulfillment_status: 'fulfilled', tracking: { number: 'YT100200300', url: 'https://t.17track.net/en#nums=YT100200300', shipped_at: at(12), events: [] }, delivered_at: at(3) };

// ------------------------------------------------------------ A. replacement and exchange
test('a replacement is never called free, and no default text offers one for a size or return', () => {
  const texts = { ...TEMPLATES, style: STYLE_RULES.replace(/Never call a replacement[^\n]*/, ''), macros: JSON.stringify(SEED_MACROS) };
  for (const [key, text] of Object.entries(texts)) assert.doesNotMatch(text, /free (?:replacement|exchange)|at no cost|free of charge/i, key);
  assert.doesNotMatch(WORKER_INSTRUCTIONS, /free replacement/i);
  assert.doesNotMatch(playbookText(tempDb()).replace(/Never write "free replacement"[^\n]*/, ''), /free replacement/i);
  for (const key of ['return.standard', 'exchange.wrong_size']) {
    assert.doesNotMatch(TEMPLATES[key], /replacement/i, key);
    assert.match(TEMPLATES[key], /1\. Keep it[^]*2\. Exchange it\. The fastest way is to return it and place a new order[^]*once your return arrives[^]*3\. Return it for a refund/, key);
  }
  for (const key of ['fault.photo', 'fault.options', 'track.lost']) assert.match(TEMPLATES[key], /a replacement/, key);
});

test('the three options reach the reply, with the amount, and pass our own checks', () => {
  const store = { ...getCsStore(tempDb(), 'adler-house'), agent_name: 'Clara', signature: 'Clara\n*Adler House Customer Support*' };
  const messages = [{ direction: 'in', body_text: 'The skirt is too small' }, { direction: 'out', body_text: 'Could you tell me more?' }, { direction: 'in', body_text: 'It is too small, I want to exchange it.' }];
  const decision = decide({ text: messages[2].body_text, facts: shipped, store, now: NOW, messages });
  assert.equal(decision.template_key, 'exchange.wrong_size');
  const body = renderFallback({ decision, facts: shipped, store });
  assert.match(body, /30% back \(\$18\.00\)/);
  assert.deepEqual(qaDraft(body, { decision, facts: shipped, store }), { ok: true, reasons: [] });
  assert.match(answerLine(body), /30% back, exchange or return/);
});

test('fact check: "free" and a replacement for the wrong reason are stopped, the right wording passes', () => {
  const store = { currency: 'USD', ladder_first_pct: 30 };
  const why = (body, key) => qaDraft(body, { decision: { template_key: key }, facts: shipped, store }).reasons;
  assert.deepEqual(why('We can send you a free replacement.', 'fault.options'), ['calls a replacement free']);
  assert.deepEqual(why('We will send a replacement at no extra cost.', 'fault.options'), ['calls a replacement free']);
  assert.deepEqual(why('We will send you a replacement in size M.', 'return.standard'), ['offers a replacement for a size or change-of-mind request']);
  assert.deepEqual(why('We will send a replacement and the new tracking number.', 'fault.replace'), []);
  assert.deepEqual(why("We're not able to send a free replacement for a size change.", 'return.standard'), []);
  assert.deepEqual(why("Send it back and we'll ship the replacement once your return has arrived.", 'return.standard'), []);
});

test('live playbook and saved reply: updated once, logged, custom text left alone', () => {
  const db = tempDb();
  let old = fs.readFileSync(new URL('../docs/cs/PLAYBOOK.md', import.meta.url), 'utf8');
  for (const [from, to] of PLAYBOOK_R122) { assert.ok(old.includes(to), to.slice(0, 60)); old = old.replace(to, () => from); }
  assert.match(old, /a free replacement or money back/);
  ensurePlaybookSeeded(db, { text: old.replace('- **Never provide prepaid return labels.**', '- Labels: my own words.'), now: NOW });
  db.prepare('UPDATE cs_macros SET body = ? WHERE title = ?').run(EXCHANGE_MACRO_R122[0], 'Exchange (return & reorder)');
  const text = playbookText(db);
  assert.doesNotMatch(text, /free replacement/);
  assert.match(text, /- Labels: my own words\./);
  assert.match(text, /we ship the new size once the return has arrived/);
  assert.equal(db.prepare('SELECT body FROM cs_macros WHERE title = ?').get('Exchange (return & reorder)').body, EXCHANGE_MACRO_R122[1]);
  const logged = () => listChanges(db, { entity: 'rule' }).filter((c) => c.actor === 'update R122');
  assert.equal(logged().length, 2);
  // The whole old text is in the log, so an undo brings all of it back.
  for (const c of logged()) assert.ok(old.includes(c.old_value.slice(-200)), 'not cut');
  playbookText(db);
  assert.equal(logged().length, 2, 'only once');
  // A new desk starts from the current file: nothing to update, nothing twice.
  const fresh = tempDb();
  assert.equal(playbookText(fresh).split('The three options, in this order').length, 2);
  assert.equal(listChanges(fresh, { entity: 'rule' }).length, 0);
});

// ------------------------------------------------------------ C. the medium-risk order email
const CHECK = { order_number: '#AH1495', first_name: 'Cara', risk_level: 'medium', total: 60, currency: 'USD', order_created_at: '2026-12-25T18:00:00Z', items: [{ title: 'Plaid Maxi Skirt', variant: 'M', qty: 1 }] };
const quoted = (reply, email) => [
  reply,
  `${reply}\n\nOn Fri, Dec 25, 2026 at 9:00 AM Clara | Adler House <support@adler.house>\nwrote:\n\n> ${email.split('\n').join('\n> ')}`,
  `${reply}\n\n________________________________\nFrom: Clara <support@adler.house>\nSent: Friday\n\n${email}`,
  `${reply}\n\n${email}`,
];

test('order email: received, the details, and "tell us if you did not place it"; nothing waits for an answer', () => {
  const { subject, body } = orderCheckEmail(getCsStore(tempDb(), 'adler-house'), CHECK);
  assert.equal(subject, "We've received your order #AH1495");
  assert.match(body, /Order: #AH1495, placed on December 25, 2026\nItems: 1x Plaid Maxi Skirt \(M\)\nTotal: \$60\.00/);
  assert.match(body, /nothing you need to do/);
  assert.match(body, /If you did NOT place this order, please reply/);
  assert.doesNotMatch(body, /risk|flagged|as soon as we hear|not charged/i);
});

test('bug: "Yes, it was me" above our quoted email is a yes, not fraud', () => {
  const { body } = orderCheckEmail(getCsStore(tempDb(), 'adler-house'), CHECK);
  const cases = { confirmed: ['Yes it was me', 'Yes', 'Thanks!', 'Yes I placed this order, it is not fraud'], denied: ['I did not place this order', "This wasn't me", 'I didn’t order this', 'Yes I did not place this order'], unclear: ['No', 'Who is this?'] };
  for (const [want, replies] of Object.entries(cases)) for (const reply of replies) for (const text of quoted(reply, body)) assert.equal(classifyOrderCheckReply(text), want, text.slice(0, 80));
  assert.equal(classifyOrderCheckReply(quoted('No', body)[1], { asked: true }), 'denied', 'a bare no after we asked again');
  assert.equal(replyOnly(`> ${body.split('\n').join('\n> ')}\n\nYes, it was me`), 'Yes, it was me', 'typed below the quote');
  assert.equal(stripQuoted(quoted('Yes please', body)[1]), 'Yes please');
  assert.match(stripQuoted('FYI\n\n---------- Forwarded message ---------\nFrom: x\nWhere is my order?'), /Where is my order/, 'a forward keeps its mail');
});

test('order email answers: a question in the answer is answered, a shipped order is not "cancelled"', () => {
  const store = { currency: 'USD', cancel_window_hours: 3 };
  const ask = (text, facts = ORDER) => decide({ text, facts, store, now: NOW, orderCheck: { order_number: '#AH1495' }, messages: [{ direction: 'out', body_text: 'x' }, { direction: 'in', body_text: text }] });
  assert.equal(ask('Yes it was me').template_key, 'order_check.confirmed');
  assert.equal(ask('Yes it was me', shipped).template_key, 'order_check.confirmed_shipped');
  const cancel = ask('Yes it was me, but please cancel my order');
  assert.deepEqual([cancel.intent, cancel.order_check], ['CANCEL', 'confirmed']);
  const fraud = ask('I did not place this order');
  assert.deepEqual([fraud.action_type, fraud.risk, fraud.escalate], ['cancel_order', 'fraud', true]);
  const late = ask('I did not place this order', shipped);
  assert.deepEqual([late.action_type, late.template_key, late.risk], ['escalate_other', 'order_check.denied_shipped', 'fraud']);
});

const risky = (extra = {}) => ({ order_id: 'gid://shopify/Order/1', order_number: '#AH1495', created_at: iso(NOW + 60000), email: 'cara@example.com', first_name: 'Cara', total: 60, currency: 'USD', fulfilled: false, cancelled: false, level: 'medium', facts: [], items: CHECK.items, ...extra });
const only = (orders) => async (slug) => (slug === 'adler-house' ? orders : []);

test('order email: proof for a dispute, with and without an answer, on every ticket of that order', async () => {
  const db = tempDb();
  await scanOrderChecks(db, { now: NOW, mock: true, ordersFor: only([]) });
  await scanOrderChecks(db, { now: NOW + 120000, mock: true, ordersFor: only([risky()]) });
  const check = orderCheckForOrder(db, 'adler-house', '#AH1495');
  const silent = orderCheckEvidence(db, check, { now: NOW + 3 * DAY });
  assert.match(silent, /Email sent: 2026-12-29 12:02 UTC, to cara@example\.com/);
  assert.match(silent, /No reply or objection received as of 2027-01-01 12:00 UTC/);
  assert.match(silent, /If you did NOT place this order/, 'the email itself is in it');
  db.prepare(`INSERT INTO cs_messages (ticket_id, direction, from_email, body_text, sent_at, created_at) VALUES (?, 'in', 'cara@example.com', 'Yes, it was me', ?, ?)`).run(check.ticket_id, iso(NOW + DAY), iso(NOW + DAY));
  assert.match(orderCheckEvidence(db, check), /Customer replied:\n2026-12-30 12:00 UTC, from cara@example\.com: "Yes, it was me"/);
  // Another ticket about the same order shows it too.
  const other = Number(db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, subject, status, order_number, created_at, updated_at) VALUES ('adler-house', 'mock-other', 'x@example.com', 'Hi', 'drafted', '#AH1495', ?, ?)`).run(at(0), at(0)).lastInsertRowid);
  assert.match(deskTicket(db, other).order_check.evidence, /Yes, it was me/);
  assert.match(csGetTicket(db, other).order_email.proof_for_a_dispute, /Yes, it was me/);
});

test('order email: unclear then "no" is read as an answer; later mail is a normal ticket', async () => {
  const db = tempDb();
  await scanOrderChecks(db, { now: NOW, mock: true, ordersFor: only([]) });
  await scanOrderChecks(db, { now: NOW + 120000, mock: true, ordersFor: only([risky()]) });
  const { ticket_id: id } = orderCheckForOrder(db, 'adler-house', '#AH1495');
  const reply = (text, h) => { db.prepare(`INSERT INTO cs_messages (ticket_id, direction, from_email, body_text, sent_at, created_at) VALUES (?, 'in', 'cara@example.com', ?, ?, ?)`).run(id, text, iso(NOW + h * 3600000), iso(NOW + h * 3600000)); return activeOrderCheck(db, id); };
  assert.equal(recordOrderCheckReply(db, reply('Who is this?', 1), 'Who is this?'), 'unclear');
  const second = reply('No', 2);
  assert.equal(second.round, 2);
  assert.equal(recordOrderCheckReply(db, second, 'No'), 'denied');
  assert.equal(reply('Where is my refund?', 3), null);
});

test('order email: a failed send is tried again (3 times), and a silent stop is logged once a day', async () => {
  const db = tempDb();
  process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);
  const stamp = iso(NOW);
  db.prepare(`INSERT INTO cs_gmail_accounts (store_slug, email, refresh_token_enc, connected_at) VALUES ('adler-house', 'support@adler.house', ?, ?)`).run(encrypt('token'), stamp);
  await scanOrderChecks(db, { now: NOW, mock: false, ordersFor: only([]) });
  let tries = 0;
  const calls = [];
  const adapterFor = () => ({ send: async (mail) => { tries += 1; if (tries < 3) throw new Error('Gmail is down'); calls.push(mail); return { id: 'm1', threadId: 't1' }; } });
  for (let i = 1; i <= 5; i += 1) await scanOrderChecks(db, { now: NOW + i * 900000, mock: false, adapterFor, ordersFor: only([risky()]) });
  assert.equal(tries, 3, 'two failures, one success, then never again');
  assert.equal(calls[0].newThread, true);
  assert.equal(orderCheckForOrder(db, 'adler-house', '#AH1495').status, 'sent');
  const broken = async () => { throw new Error('Shopify said no'); };
  for (const h of [2, 3, 30]) await scanOrderChecks(db, { now: NOW + h * 3600000, mock: false, adapterFor, ordersFor: broken });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM cs_events WHERE kind = 'order_check_scan_error' AND store_slug = 'adler-house'`).get().n, 2);
});

test('a new email has no "Re:", a reply still does', () => {
  const mail = { to: 'a@b.co', subject: "We've received your order", body: 'x', fromEmail: 's@b.co' };
  assert.match(buildMime({ ...mail, newThread: true }), /\r\nSubject: We've received your order\r\n/);
  assert.match(buildMime(mail), /\r\nSubject: Re: We've received your order\r\n/);
});

// ------------------------------------------------------------ B. we write first
const BODY = `Hi Cara,\n\nThank you for your order #AH1495. While packing it we noticed the skirt is out of stock in your size.\n\nWould you like to wait, or shall we refund it?${SIGN}`;

test('cs_find_case: by number or email, the live order and their tickets; a wrong number finds nothing', async () => {
  const db = tempDb();
  const byNumber = await findCase(db, { order_number: '1495', lookupFor });
  assert.equal(byNumber.matches.length, 1);
  assert.equal(byNumber.matches[0].store, 'adler-house');
  assert.equal(byNumber.matches[0].customer.email, 'cara@example.com');
  assert.match(byNumber.matches[0].write_as.sign_off, /^Warm regards,/);
  assert.equal((await findCase(db, { email: 'Cara@Example.com', lookupFor })).matches[0].order.order_number, '#AH1495');
  // The number is unknown, the email has another order: do not pass that one off as it.
  assert.equal((await findCase(db, { order_number: '#AH9999', email: 'cara@example.com', store: 'adler-house', lookupFor })).matches.length, 0);
  await assert.rejects(findCase(db, { lookupFor }), /order number, an email or a full name/);
  await assert.rejects(findCase(db, { order_number: '1', store: 'urban-parker', lookupFor }), /not set up in Support/);
});

test('cs_write_email: opens a case with a draft and the supplier message, and sends nothing', async () => {
  const db = tempDb();
  db.prepare(`UPDATE cs_stores SET supplier_whatsapp = '+8613800000000', agent_name = 'Clara', signature = 'Clara\n*Adler House Customer Support*' WHERE store_slug = 'adler-house'`).run();
  const out = await writeCase(db, {
    store: 'adler-house', order_number: '1495', body: BODY, reason: 'Out of stock', now: NOW, lookupFor,
    supplier: { problem: 'other', details: 'Cara Bell, 12 Oak Street, cara@example.com: is size M back in stock this week?' },
  });
  assert.deepEqual([out.sent, out.case, out.checks], [false, 'new case', 'facts ok']);
  assert.deepEqual([out.preview.to, out.preview.subject, out.preview.new_thread], ['cara@example.com', 'About your order #AH1495', true]);
  assert.match(out.supplier.text, /^Order #AH1495 · Adler House\nItem: Plaid Maxi Skirt \(M\)\nMessage: /);
  assert.match(out.supplier.text, /is size M back in stock this week\?/);
  assert.doesNotMatch(out.supplier.text, /Cara|Bell|Oak|@/, 'nothing about the customer');
  assert.match(out.supplier.whatsapp_url, /^https:\/\/wa\.me\/8613800000000\?text=/);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM cs_messages`).get().n, 0);

  // It is a normal open ticket: in the desk, on the sheet, and not a question to answer.
  const desk = deskTicket(db, out.ticket_id);
  assert.equal(desk.gmail_url, null);
  assert.equal(desk.supplier.text, out.supplier.text);
  assert.equal(desk.ticket.intent_plain, 'We write first');
  const line = reviewSheet(db, { now: NOW }).items.find((i) => i.ticket_id === out.ticket_id);
  assert.deepEqual([line.lane, line.draft_version], ['ours', 1]);
  assert.equal(managerBatch(db, { now: NOW }).count, 0, 'not for the manager check: nobody wrote to us');
  const card = reviewBoard(db, { now: NOW }).cards.find((c) => c.id === out.ticket_id);
  assert.ok(card, 'in Review all too');
  assert.equal(resweepOpenNoise(db, ['adler-house'], NOW), 0);
  await assert.rejects(redraftTicket(db, out.ticket_id, { lookup: lookupFor('adler-house'), now: NOW }), /our own email/);

  // Again for the same order: the same case, a new version, never a second email.
  const again = await writeCase(db, { store: 'adler-house', order_number: '#AH1495', subject: 'Your skirt', body: BODY.replace('noticed', 'saw'), now: NOW + 1000, lookupFor });
  assert.deepEqual([again.ticket_id, again.draft_version, again.preview.subject], [out.ticket_id, 2, 'Your skirt']);
});

test('cs_write_email: what it refuses leaves nothing behind', async () => {
  const db = tempDb();
  const base = { store: 'adler-house', order_number: '1495', body: BODY, lookupFor, now: NOW };
  await assert.rejects(writeCase(db, { ...base, order_number: '9999' }), /#?9999 was not found in adler-house/);
  await assert.rejects(writeCase(db, { ...base, email: 'someone@else.com' }), /another email address/);
  await assert.rejects(writeCase(db, { ...base, body: 'Hi [Name], hello' }), /placeholder/);
  await assert.rejects(writeCase(db, { ...base, supplier: { problem: 'other' } }), /details is needed/);
  await assert.rejects(writeCase(db, { ...base, supplier: { problem: 'missing', details: '缺少一件' } }), /English/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cs_tickets').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cs_drafts').get().n, 0);
  // A made-up amount is saved for the owner to see, but cannot be sent.
  const bad = await writeCase(db, { ...base, body: BODY.replace('refund it', 'refund $12.34') });
  assert.match(bad.checks, /amount \$12\.34 is not in the facts/);
});

test('cs_write_email: their open ticket is used, with a warning that it has a question', async () => {
  const db = tempDb();
  const id = Number(db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, intent, status, draft_status, order_number, order_facts_json, created_at, updated_at, last_inbound_at)
    VALUES ('adler-house', 'mock-x1', 'cara@example.com', 'Cara Bell', 'Where is my order', 'WISMO', 'new', 'pending_claude', '#AH1495', ?, ?, ?, ?)`).run(JSON.stringify(ORDER), at(1), at(1), at(1)).lastInsertRowid);
  db.prepare(`INSERT INTO cs_messages (ticket_id, direction, from_email, body_text, sent_at, created_at) VALUES (?, 'in', 'cara@example.com', 'Where is my order?', ?, ?)`).run(id, at(1), at(1));
  const out = await writeCase(db, { store: 'adler-house', order_number: '1495', subject: 'ignored', body: BODY, now: NOW, lookupFor });
  assert.equal(out.ticket_id, id);
  assert.match(out.warning, /open question/);
  assert.equal(out.preview.subject, 'Where is my order');
  const row = db.prepare('SELECT status, draft_status FROM cs_tickets WHERE id = ?').get(id);
  assert.deepEqual([row.status, row.draft_status], ['drafted', 'drafted']);
});

test('the whole loop: write, owner says send, a fresh Gmail thread, and the answer lands on the ticket', async () => {
  const db = tempDb();
  process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);
  db.prepare(`UPDATE cs_stores SET support_email = 'support@adler.house' WHERE store_slug = 'adler-house'`).run();
  db.prepare(`INSERT INTO cs_gmail_accounts (store_slug, email, refresh_token_enc, connected_at) VALUES ('adler-house', 'support@adler.house', ?, ?)`).run(encrypt('token'), iso(NOW));
  const out = await writeCase(db, { store: 'adler-house', order_number: '1495', body: BODY, now: NOW, lookupFor });
  const sent = [];
  const mine = { id: 'g-out-1', threadId: 'thread-9', from: 'support@adler.house', labelIds: ['SENT'], subject: 'About your order #AH1495', date: iso(NOW + 1000), headers: {}, bodyText: BODY };
  const adapter = { getThread: async () => { throw new Error('there is no thread to read yet'); }, send: async (mail) => { sent.push(mail); return { id: 'g-out-1', threadId: 'thread-9' }; } };

  // Through the owner's OK, exactly like every other chat send.
  process.env.CS_MCP_SEND = '1';
  delete process.env.SUPPORT_MOCK;
  try {
    assert.match((await sendReviewed(db, { items: [{ ticket_id: out.ticket_id, draft_version: 1 }], adapterFor: () => adapter, now: NOW })).results[0].skipped, /not reviewed/);
    const done = await sendReviewed(db, { items: [{ ticket_id: out.ticket_id, draft_version: 1, override: true }], adapterFor: () => adapter, now: NOW });
    assert.equal(done.sent, 1, JSON.stringify(done));
  } finally { delete process.env.CS_MCP_SEND; process.env.SUPPORT_MOCK = '1'; }
  assert.deepEqual([sent[0].to, sent[0].newThread, 'threadId' in sent[0]], ['cara@example.com', true, false]);
  const row = db.prepare('SELECT status, gmail_thread_id FROM cs_tickets WHERE id = ?').get(out.ticket_id);
  assert.deepEqual([row.status, row.gmail_thread_id], ['sent', 'thread-9']);

  // They answer: same ticket, now with a question of theirs to decide on.
  const reply = { id: 'g-in-1', threadId: 'thread-9', from: 'Cara Bell <cara@example.com>', to: 'support@adler.house', labelIds: ['INBOX'], subject: 'Re: About your order #AH1495', date: iso(NOW + DAY), headers: {}, bodyText: `Please cancel my order.\n\nOn Tue, Dec 29, 2026 Clara <support@adler.house> wrote:\n> ${BODY.split('\n').join('\n> ')}` };
  await runStore(db, 'adler-house', { gmail: { listThreads: async () => [{ id: 'thread-9' }], getThread: async () => ({ id: 'thread-9', messages: [mine, reply] }) }, lookup: lookupFor('adler-house'), now: NOW + DAY });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cs_tickets').get().n, 1, 'no second ticket');
  const after = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(out.ticket_id);
  assert.equal(after.intent, 'CANCEL');
  assert.notEqual(after.status, 'sent');
});

test('a second send on that ticket is a reply on the new thread', async () => {
  const db = tempDb();
  const out = await writeCase(db, { store: 'adler-house', order_number: '1495', body: BODY, now: NOW, lookupFor });
  db.prepare(`UPDATE cs_tickets SET status = 'approved' WHERE id = ?`).run(out.ticket_id);
  assert.equal((await sendTicket(db, out.ticket_id, { mock: true })).sent, 'mock');
  assert.match(db.prepare('SELECT gmail_thread_id AS t FROM cs_tickets WHERE id = ?').get(out.ticket_id).t, /^mock-new:/);
  // Writing again on a finished ticket (by id) brings it back as a draft.
  const more = await writeCase(db, { ticket_id: out.ticket_id, body: BODY, now: NOW + 5000, lookupFor });
  assert.deepEqual([more.case, more.preview.new_thread, more.draft_version], ['this ticket', false, 2]);
});

test('supplier message: the problem, what we need, the order; never who the customer is', () => {
  const text = supplierMessageFor({ facts: shipped, storeName: 'Adler House', customerName: 'Cara Bell', customerEmail: 'cara@example.com', problem: 'missing', want: 'replacement', details: 'Belt not in the parcel. Call Cara on +1 310 555 0199, 90210.' });
  assert.match(text, /Problem: Item missing from the parcel\nDetails: Belt not in the parcel\./);
  assert.match(text, /Customer wants: replacement\nTracking: YT100200300\nPlease: send the missing item free of charge and give me the new tracking number\./);
  assert.doesNotMatch(text, /Cara|310|90210/);
});

test('MCP: both tools are there, answer in JSON, and say what went wrong', async () => {
  const defs = csDeskToolDefs(tempDb());
  for (const name of ['cs_find_case', 'cs_write_email']) assert.ok(defs[name], name);
  assert.match(defs.cs_write_email[0], /NEVER sends/);
  const bad = await defs.cs_write_email[2]({ body: 'Hi' });
  assert.equal(bad.isError, true);
  assert.match(JSON.parse(bad.content[0].text).error, /ticket_id, or a store/);
});
