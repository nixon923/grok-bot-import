// R119: help desk redesign, server side. Refunds are the manager's alone, orders are looked up
// by number → email → name, faults and lost parcels are never sent back, row titles are plain.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { mountCs } from '../server/cs/routes.js';
import { ensurePlaybookSeeded, listChanges, listPlaybookRules, playbookText } from '../server/cs/deskSettings.js';
import { PLAYBOOK_R119 } from '../server/cs/playbookR119.js';
import { PLAYBOOK_R122 } from '../server/cs/playbookR122.js';
import { listDeskTickets, supplierFor } from '../server/cs/desk.js';
import { decide, parcelLost } from '../server/cs/policy.js';
import { renderFallback } from '../server/cs/prompts.js';
import { qaDraft } from '../server/cs/qa.js';
import { ensureCsSchema, getCsStore } from '../server/cs/schema.js';
import { fullName, pickByName, realOrderLookup } from '../server/cs/shopify.js';
import { chargebackRisk } from '../server/cs/approach.js';
import { problemOf } from '../server/cs/supplierText.js';
import { cleanSubject, isGenericSubject, rowTitle } from '../server/cs/title.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-29T12:00:00Z');
const DAY = 86400000;
const at = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r119-')) });

const ORDER = {
  found: true, matched_by: 'order_number', order_id: 'gid://shopify/Order/1', order_number: '#AH1500', created_at: at(20),
  financial_status: 'paid', fulfillment_status: 'fulfilled', paid_total: 60, currency: 'USD', customer_first_name: 'Cara',
  line_items: [{ title: 'Plaid Maxi Skirt', variant: 'M', qty: 1, price: 60 }],
  tracking: { number: 'YT100200300', url: 'https://t.17track.net/en#nums=YT100200300', shipped_at: at(15), events: [] }, delivered_at: at(3), refunds: [],
};

function addTicket(db, { intent = 'DEFECT', subject = 'Broken', facts = ORDER, messages = [['in', 'The heel is broken.']], name = 'Cara Bell', email = 'cara@example.com', actionType = 'none', status = 'drafted' } = {}) {
  const id = Number(db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, intent, status, action_type, order_number, order_id, order_facts_json, created_at, updated_at, last_inbound_at)
    VALUES ('adler-house', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(`mock-r119-${Math.random()}`, email, name, subject, intent, status, actionType, facts?.order_number || null, facts?.order_id || null, facts ? JSON.stringify(facts) : null, at(2), at(2), at(1)).lastInsertRowid);
  messages.forEach(([dir, body], i) => db.prepare('INSERT INTO cs_messages (ticket_id, direction, body_text, sent_at, created_at) VALUES (?, ?, ?, ?, ?)').run(id, dir, body, at(2 - i * 0.1), at(2 - i * 0.1)));
  return id;
}

async function serve(db, { role = 'owner', ...options } = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.deskRole = role; next(); });
  const api = express.Router();
  mountCs(api, db, { now: () => NOW, ...options });
  app.use('/api', api);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  return { server, call };
}

test('refunds: only the manager, never the support login, any amount up to what is left', async () => {
  const db = tempDb();
  assert.equal(getCsStore(db, 'adler-house').va_refund_max_pct, 0);
  const calls = [];
  const money = { async refund(args) { calls.push(args); return { id: `r${calls.length}` }; } };
  const id = addTicket(db);
  const owner = await serve(db, { refundClient: () => money });
  const support = await serve(db, { role: 'support', refundClient: () => money });
  try {
    const va = (await owner.call('POST', '/cs/agents', { name: 'Vee', role: 'va' })).body.agent;
    const boss = (await owner.call('POST', '/cs/agents', { name: 'Tony', role: 'manager' })).body.agent;
    // A VA profile sees no refund buttons and cannot call the endpoint.
    let refund = (await owner.call('GET', `/cs/desk/tickets/${id}`, null, { 'X-CS-Agent': String(va.id) })).body.refund;
    assert.deepEqual([refund.can_refund, refund.can_custom, refund.options.length], [false, false, 0]);
    assert.equal((await owner.call('POST', `/cs/tickets/${id}/refund`, { kind: 'partial', pct: 30, confirm: true }, { 'X-CS-Agent': String(va.id) })).status, 403);
    // The shared support login cannot pick the manager's name and refund.
    for (const headers of [{}, { 'X-CS-Agent': String(boss.id) }]) {
      refund = (await support.call('GET', `/cs/desk/tickets/${id}`, null, headers)).body.refund;
      assert.equal(refund.can_refund, false);
      assert.equal((await support.call('POST', `/cs/tickets/${id}/refund`, { kind: 'full', confirm: true }, headers)).status, 403);
    }
    assert.equal(calls.length, 0);
    // The manager: ladder amounts and a typed amount.
    refund = (await owner.call('GET', `/cs/desk/tickets/${id}`)).body.refund;
    assert.equal(refund.can_refund && refund.can_custom, true);
    assert.equal((await owner.call('POST', `/cs/tickets/${id}/refund`, { kind: 'custom', amount: 61, confirm: true })).status, 400, 'more than is left');
    assert.equal((await owner.call('POST', `/cs/tickets/${id}/refund`, { kind: 'custom', amount: 0, confirm: true })).status, 400);
    assert.equal((await owner.call('POST', `/cs/tickets/${id}/refund`, { kind: 'custom', amount: 12.5 })).status, 400, 'needs confirm');
    const ok = await owner.call('POST', `/cs/tickets/${id}/refund`, { kind: 'custom', amount: 12.5, confirm: true });
    assert.equal(ok.status, 200);
    assert.equal(calls[0].amount, 12.5);
    assert.equal((await owner.call('POST', `/cs/tickets/${id}/refund`, { kind: 'custom', amount: 12.5, confirm: true })).status, 409, 'same amount twice');
    assert.equal((await owner.call('POST', `/cs/tickets/${id}/refund`, { kind: 'custom', amount: 50, confirm: true })).status, 400, 'only 47.50 left');
    assert.equal(calls.length, 1);
  } finally { owner.server.close(); support.server.close(); }
});

test('migration: an existing 50% VA limit is set to 0 once; a later choice is kept', () => {
  const db = tempDb();
  db.prepare(`DELETE FROM cs_events WHERE kind = 'r119_refund_manager_only'`).run();
  db.prepare('UPDATE cs_stores SET va_refund_max_pct = 50').run();
  ensureCsSchema(db);
  assert.equal(getCsStore(db, 'adler-bay').va_refund_max_pct, 0);
  db.prepare('UPDATE cs_stores SET va_refund_max_pct = 30').run();
  ensureCsSchema(db);
  assert.equal(getCsStore(db, 'adler-bay').va_refund_max_pct, 30);
});

const node = (name, first, last, email, daysAgo = 5, extra = {}) => ({
  id: `gid://shopify/Order/${name}`, name, createdAt: new Date(Date.now() - daysAgo * DAY).toISOString(), displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'FULFILLED',
  currentTotalPriceSet: { shopMoney: { amount: '60.00', currencyCode: 'USD' } }, customer: { firstName: first, lastName: last, email }, shippingAddress: { name: `${first} ${last}` },
  lineItems: { nodes: [{ title: 'Plaid Maxi Skirt', quantity: 1 }] }, fulfillments: [], refunds: [], disputes: [], ...extra,
});

test('order lookup: number, then email, then full name; a name is only a suggestion', async () => {
  const db = tempDb();
  db.prepare(`INSERT OR IGNORE INTO stores (slug, name, shopify_domain) VALUES ('adler-house', 'Adler House', 'x.myshopify.com')`).run();
  const asked = [];
  const lookup = (answer) => realOrderLookup(db, 'adler-house', { graphqlFactory: () => async (_q, { q }) => { asked.push(q); return { data: { orders: { nodes: answer(q) } }, errors: [] }; } });
  const jane = node('#AH1500', 'Jané', 'Doe', 'other@example.com');
  const find = lookup((q) => (q.startsWith('name:') || q.startsWith('email:') || /^\d+$/.test(q) ? [] : [jane, node('#AH1400', 'Mary', 'Doe', 'm@example.com')]));
  const out = await find({ orderNumber: '#999', email: 'jane@example.com', name: 'jane DOE' });
  assert.equal(out.found, false, 'never linked on a name alone');
  assert.deepEqual([out.suggestion.order_number, out.suggestion.total, out.suggestion.items], ['#AH1500', 60, ['Plaid Maxi Skirt']]);
  assert.ok(!/other@example\.com|address/i.test(JSON.stringify(out.suggestion)), 'no email or address in the suggestion');
  const order = [asked.findIndex((q) => q.startsWith('name:')), asked.findIndex((q) => q.startsWith('email:')), asked.findIndex((q) => q === '"jane" "doe"')];
  assert.ok(order[0] >= 0 && order[0] < order[1] && order[1] < order[2], `number, email, name: ${asked}`);
  // Found by email: the name search never runs.
  asked.length = 0;
  const byEmail = await lookup((q) => (q.startsWith('email:') ? [jane] : []))({ email: 'jane@example.com', name: 'Jane Doe' });
  assert.equal(byEmail.matched_by, 'email');
  assert.equal(asked.length, 1);
});

test('name match: a real full name, exactly one person, recent orders only', () => {
  assert.equal(fullName('Mary'), '');
  assert.equal(fullName('support@x.com'), '');
  assert.equal(fullName('  José  García '), 'jose garcia');
  const a = node('#1', 'Jane', 'Doe', 'a@example.com', 9);
  const newer = node('#2', 'Jane', 'Doe', 'a@example.com', 2);
  assert.equal(pickByName([a, newer], 'Jane Doe').name, '#2');
  assert.equal(pickByName([a, node('#3', 'Jane', 'Doe', 'b@example.com')], 'Jane Doe'), null, 'two people share the name');
  assert.equal(pickByName([node('#4', 'Jane', 'Doe', 'a@example.com', 200)], 'Jane Doe'), null, 'too old');
  assert.equal(pickByName([node('#5', 'Janet', 'Doe', 'a@example.com')], 'Jane Doe'), null);
});

test('no order found: the desk shows the name match; one confirm links it and rewrites the reply', async () => {
  const db = tempDb();
  const suggestion = { order_number: '#AH1500', name: 'Cara Bell', created_at: at(20), total: 60, currency: 'USD', items: ['Plaid Maxi Skirt'] };
  const lookupFor = () => async ({ orderNumber }) => (orderNumber === '#AH1500' ? { ...ORDER } : { found: false, suggestion });
  const id = addTicket(db, { intent: 'WISMO', subject: 'Where is it', facts: null, messages: [['in', 'Where is my order?']], actionType: 'ask_order_number', status: 'needs_info' });
  db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, prompt_version, qa_ok, draft_source, created_at) VALUES (?, 1, 'Could you reply with your order number?', 'mock', 'v7', 1, 'mock', ?)`).run(id, at(1));
  const { server, call } = await serve(db, { lookupFor });
  try {
    const ctx = (await call('GET', `/cs/tickets/${id}/context`)).body;
    assert.equal(ctx.order.found, false);
    assert.equal(ctx.order.suggestion.order_number, '#AH1500');
    assert.equal((await call('GET', `/cs/desk/tickets/${id}`)).body.ticket.facts.suggestion.order_number, '#AH1500', 'kept on the ticket');
    const byName = (await call('POST', `/cs/tickets/${id}/find-order`, { name: 'Cara Bell' })).body;
    assert.deepEqual([byName.found, byName.suggestion.order_number], [false, '#AH1500']);
    const linked = (await call('POST', `/cs/tickets/${id}/find-order`, { order_number: 'AH1500' })).body;
    assert.deepEqual([linked.found, linked.redrafted], [true, true]);
    const after = (await call('GET', `/cs/desk/tickets/${id}`)).body;
    assert.equal(after.ticket.order_number, '#AH1500');
    assert.ok(!/order number \(it starts/.test(after.draft.body), 'no longer asks for the number');
  } finally { server.close(); }
});

test('faults and lost parcels: nothing is sent back, the customer picks, QA accepts the wording', () => {
  const store = { ...getCsStore(tempDb(), 'adler-house') };
  const check = (decision, facts) => {
    const body = renderFallback({ decision, facts, store });
    assert.ok(qaDraft(body, { decision, facts, store }).ok, qaDraft(body, { decision, facts, store }).reasons.join('; '));
    assert.ok(!/china|supplier|return it|\{\{/i.test(body), body);
    assert.match(body, /replacement/);
    return body;
  };
  const first = decide({ text: 'The heel is broken', facts: ORDER, store, now: NOW });
  assert.deepEqual([first.action_type, first.template_key], ['ask_photo', 'fault.photo']);
  assert.ok(!/%/.test(check(first, ORDER)), 'no money before a photo');
  const withPhoto = decide({ text: 'The heel is broken', facts: { ...ORDER, photo_provided: true }, store, now: NOW });
  assert.equal(withPhoto.template_key, 'fault.options');
  assert.match(check(withPhoto, ORDER), /30% back \(\$18\.00\)/);

  const quiet = { ...ORDER, delivered_at: null, tracking: { ...ORDER.tracking, shipped_at: at(30) } };
  assert.equal(parcelLost(quiet, NOW), true);
  assert.equal(parcelLost({ ...quiet, tracking: { ...quiet.tracking, events: [{ at: at(2) }] } }, NOW), false, 'still being scanned');
  assert.equal(parcelLost({ ...quiet, tracking: { ...quiet.tracking, shipped_at: at(20) } }, NOW), false);
  const lost = decide({ text: 'Where is my order? It has not arrived', facts: quiet, store, now: NOW });
  assert.deepEqual([lost.template_key, lost.action_type], ['track.lost', 'none']);
  check(lost, quiet);
});

test('playbook: the live copy follows the new supplier policy once, logged, custom text left alone', () => {
  const db = tempDb();
  let old = fs.readFileSync(new URL('../docs/cs/PLAYBOOK.md', import.meta.url), 'utf8');
  // The file is at R122: take it back one step, then to before R119.
  for (const [from, to] of PLAYBOOK_R122) old = old.replace(to, () => from);
  for (const [, to] of PLAYBOOK_R119) assert.ok(old.includes(to), 'the file carries the new text');
  for (const [from, to] of PLAYBOOK_R119) old = old.replace(to, () => from);
  ensurePlaybookSeeded(db, { text: old, now: NOW });
  const text = playbookText(db);
  assert.match(text, /Reply to the customer first, see what they want, then message the supplier/);
  assert.ok(!text.includes(PLAYBOOK_R119[2][0]));
  const logged = listChanges(db, { entity: 'rule' }).filter((c) => c.actor === 'update R119').length;
  assert.equal(logged, 2);
  listPlaybookRules(db);
  assert.equal(listChanges(db, { entity: 'rule' }).filter((c) => c.actor === 'update R119').length, logged, 'only once');
});

test('row titles: their words when they say something, else what they want and who', () => {
  assert.equal(cleanSubject('RE: Fwd: [EXTERNAL] Zip broke'), 'Zip broke');
  for (const s of ['', 'Return', 'Re: help', 'A shipment from order #1042 is on the way', 'New customer message on December 3', 'Order #1042 confirmed', '#AH1042', 'Your order is on its way']) assert.ok(isGenericSubject(s), s);
  for (const s of ['Zip broke on my jacket', 'Where is my order #1042?', 'Return request for order #1031']) assert.ok(!isGenericSubject(s), s);
  assert.equal(rowTitle({ subject: 'Re: zip broke on my jacket' }), 'Zip broke on my jacket');
  assert.equal(rowTitle({ subject: 'Return', intent: 'RETURN_COM', customer_name: 'CARA bell' }), 'Wants to return · Cara Bell');
  assert.equal(rowTitle({ subject: '', customer_email: 'joe@example.com' }), 'New message · joe');
  const db = tempDb();
  const plain = addTicket(db, { subject: 'Return', intent: 'RETURN_COM' });
  const back = addTicket(db, { subject: 'Zip broke', email: 'zoe@example.com', messages: [['in', 'Broken'], ['out', 'Sorry!'], ['in', 'Photo']] });
  const rows = listDeskTickets(db, { now: NOW }).tickets;
  assert.deepEqual([rows.find((r) => r.id === plain).ongoing, rows.find((r) => r.id === back).ongoing], [false, true]);
});

test('supplier mistake: wrong size sent is never a return, and a chosen replacement is confirmed', () => {
  const store = { currency: 'GBP', return_window_days: 30, ladder_first_pct: 30, jurisdiction: 'UK' };
  const facts = { found: true, order_number: '#2114', paid_total: 74.99, currency: 'GBP', fulfillment_status: 'fulfilled', delivered_at: '2026-11-09T12:00:00Z', created_at: '2026-10-20T10:00:00Z', tracking: { number: 'YT1' } };
  const now = Date.parse('2026-11-13T12:00:00Z');
  const first = { direction: 'in', body_text: 'I ordered the coat in a medium but the one that arrived is an XL.' };
  const one = decide({ text: `Wrong size\n${first.body_text}`, facts, store, now, messages: [first] });
  assert.equal(one.template_key, 'fault.photo');
  const last = { direction: 'in', body_text: 'Please send me the medium, I love it.' };
  const ours = { direction: 'out', body_text: 'Would you like the right size, or your money back?' };
  const two = decide({ text: `Re: Wrong size\n${last.body_text}`, facts, store, now, messages: [first, ours, last] });
  assert.equal(two.template_key, 'fault.replace');
  assert.equal(two.action_type, 'none');
  // We asked for a photo and still have none: keep asking.
  const asked = { direction: 'out', body_text: 'Could you send a photo of the label?' };
  assert.equal(decide({ text: `Re: Wrong size\n${last.body_text}`, facts, store, now, messages: [first, asked, last] }).template_key, 'fault.photo');
  // Same size ordered and received, or their own wrong pick: not the supplier's mistake.
  assert.equal(problemOf({ texts: ['I ordered a medium and received a medium but it is too tight'] }), 'too_small');
  assert.notEqual(problemOf({ texts: ['I ordered the wrong size, can I exchange it?'] }), 'wrong_size');
});

test('"I will ask my bank for the money back" counts as a chargeback threat', () => {
  const text = 'Where is my order\nTracking has not moved in weeks. If this is not sorted I will ask my bank for the money back.';
  const facts = { found: true, paid_total: 59.99, currency: 'GBP', fulfillment_status: 'fulfilled', created_at: '2026-10-08T10:00:00Z', tracking: { number: 'YT2', shipped_at: '2026-10-12T03:00:00Z', events: [{ at: '2026-10-19T09:00:00Z' }] } };
  const d = decide({ text, facts, store: { currency: 'GBP' }, now: Date.parse('2026-11-13T12:00:00Z') });
  assert.equal(d.risk, 'dispute');
  assert.equal(d.template_key, 'track.lost');
  const risk = chargebackRisk({ ticket: { intent: 'WISMO' }, facts, messages: [{ direction: 'in', body_text: text, sent_at: '2026-11-12T18:20:00Z' }], now: Date.parse('2026-11-13T12:00:00Z') });
  assert.notEqual(risk.level, 'low');
});

test('supplier message: their pick from our numbered choice counts, an unclear answer asks the person', () => {
  const ticket = { intent: 'DEFECT', subject: 'Broken zip', order_number: '#1' };
  const facts = { found: true, order_number: '#1', fulfillment_status: 'fulfilled', delivered_at: '2026-12-20T00:00:00Z', line_items: [{ title: 'Jacket', variant: 'L', qty: 1 }] };
  const row = (direction, body_text, sent_at) => ({ direction, body_text, sent_at });
  const ours = row('out', 'Which would you prefer: 1. a free replacement, sent out to you at no cost; or 2. keep the item and get 30% back ($18.00)? Just reply with 1 or 2.', at(2));
  const thread = (reply) => [row('in', 'The zip is broken.', at(3)), ours, row('in', reply, at(1))];
  const of = (reply) => supplierFor({ ticket, facts, store: null, now: NOW, messages: thread(reply) });
  assert.equal(of('1 please').want, 'replacement');
  assert.equal(of('Hi Clara,\nOption 2').want, 'refund');
  assert.equal(of('2 weeks is too long, what now?').state, 'wait');
  const unclear = of('Here is the photo.');
  assert.equal(unclear.state, 'wait');
  assert.match(unclear.choices.replacement, /Customer wants: replacement/);
  assert.match(unclear.choices.refund, /Please: refund this order/);
});
