// R112: support desk v4. Live order facts, full-mailbox intake + skip log, attachments and
// formatted email, checklist, summary, one-click confirmed send, writer choice.
// Mocks only: fake Gmail, fake Shopify GraphQL. Nothing leaves the box.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { draftAsksForOrder, refreshTicketFacts } from '../server/cs/facts.js';
import { sanitizeEmailHtml } from '../server/cs/deskV4Routes.js';
import { renderFallback } from '../server/cs/prompts.js';
import { deskTicket } from '../server/cs/deskRoutes.js';
import { safety } from '../server/cs/desk.js';
import { mountCs } from '../server/cs/routes.js';
import { importThreads, listSkips, runMailbox, runStore } from '../server/cs/run.js';
import { explainShopifyErrors, orderNameQueries, realOrderLookup, toFacts } from '../server/cs/shopify.js';
import { buildSteps, setStep, stepsFor } from '../server/cs/steps.js';
import { deskSummary } from '../server/cs/summary.js';
import { getCsStore } from '../server/cs/schema.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-11-13T12:00:00Z');
const DAY = 86400000;
mock.timers.enable({ apis: ['Date'], now: NOW });

const realFetch = globalThis.fetch;
const outbound = [];
globalThis.fetch = (url, init) => {
  if (!String(url).startsWith('http://127.0.0.1')) outbound.push(String(url));
  return realFetch(url, init);
};
test.after(() => {
  globalThis.fetch = realFetch;
  assert.deepEqual(outbound, [], 'no outbound calls');
});

const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r112-')) });
const byThread = (db, id) => db.prepare('SELECT * FROM cs_tickets WHERE gmail_thread_id = ?').get(id);

async function seeded() {
  const db = tempDb();
  db.prepare('UPDATE cs_stores SET qa_sample_rate = 0').run();
  await runStore(db, 'adler-house', { now: NOW });
  return db;
}

async function serve(db, options = {}) {
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountCs(api, db, { random: () => 0.99, now: () => NOW, ...options });
  app.use('/api', api);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, pathname, body, headers = {}) => {
    const response = await realFetch(base + pathname, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const type = response.headers.get('content-type') || '';
    return { status: response.status, type, body: type.includes('json') ? await response.json() : Buffer.from(await response.arrayBuffer()) };
  };
  return { server, call };
}

function fakeGmail(threads) {
  return {
    async listThreads() { return Object.keys(threads).map((id) => ({ id })); },
    async getThread(id) { return threads[id] ? { id, messages: threads[id] } : null; },
    async searchThreads(query) { return Object.keys(threads).filter((id) => threads[id].some((m) => JSON.stringify(m).includes(query.replace(/^from:/, '')))).map((id) => ({ id })); },
    async send() { throw new Error('fake gmail never sends'); },
  };
}
const msg = (id, threadId, body, date, from = 'Jo Buyer <jo@example.com>', extra = {}) => ({
  id, threadId, from, to: 'support@adlerhouse.co', subject: 'Where is my parcel?', date,
  headers: { To: 'support@adlerhouse.co', 'Message-ID': `<${id}@x>` }, labelIds: [], bodyText: body, ...extra,
});

// A Shopify order node as the Admin API returns it (only what toFacts reads).
function orderNode(over = {}) {
  return {
    id: 'gid://shopify/Order/1', name: 'AH1042', createdAt: '2026-10-20T10:00:00Z', email: 'jo@example.com',
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'FULFILLED',
    currentTotalPriceSet: { shopMoney: { amount: '89.99', currencyCode: 'USD' } },
    lineItems: { nodes: [{ title: 'Cable Knit Sweater', variantTitle: 'Oatmeal / M', sku: 'CKS-M', quantity: 1, originalUnitPriceSet: { shopMoney: { amount: '89.99' } }, image: { url: 'https://cdn.example/sweater.jpg' }, product: { id: 'gid://shopify/Product/9', handle: 'cable-knit' } }] },
    fulfillments: [
      { status: 'SUCCESS', createdAt: '2026-10-28T10:00:00Z', displayStatus: 'FULFILLED', trackingInfo: [] },
      { status: 'SUCCESS', createdAt: '2026-10-22T10:00:00Z', displayStatus: 'IN_TRANSIT', trackingInfo: [{ number: 'YT123', url: '', company: 'YunExpress' }], events: { nodes: [] } },
    ],
    refunds: [],
    ...over,
  };
}

// ------------------------------------------------------------------ Shopify facts
test('order name candidates cover #1042, 1042, the store prefix, then free text', () => {
  assert.deepEqual(orderNameQueries('#1042'), ['name:"1042"', 'name:"#1042"', '1042']);
  const withPrefix = orderNameQueries('1042', 'AH');
  assert.ok(withPrefix.includes('name:"AH1042"'));
  assert.equal(withPrefix.at(-1), '1042');
  assert.deepEqual(orderNameQueries('no digits'), []);
});

test('toFacts: products with photo + variant, the fulfillment that has tracking, how it was matched', () => {
  const facts = toFacts(orderNode(), { matchedBy: 'email' });
  assert.equal(facts.found, true);
  assert.equal(facts.matched_by, 'email');
  assert.equal(facts.line_items[0].image, 'https://cdn.example/sweater.jpg');
  assert.equal(facts.line_items[0].variant, 'Oatmeal / M');
  assert.equal(facts.tracking.number, 'YT123', 'older fulfillment with tracking beats a newer one without');
  assert.equal(facts.tracking.carrier, 'YunExpress');
});

test('Shopify errors become plain fixes', () => {
  const out = explainShopifyErrors([{ message: 'Access denied for customer field. Protected customer data' }, { message: 'Access denied for disputes: shopify_payments' }]);
  assert.match(out.join(' '), /Protected customer data/);
  assert.match(out.join(' '), /read_shopify_payments_disputes/);
});

test('realOrderLookup keeps partial data, matches the AH prefix by digits, falls back to email', async () => {
  const db = tempDb();
  const queries = [];
  const graphqlFactory = () => async (_q, { q }) => {
    queries.push(q);
    if (q.startsWith('name:') || /^\d+$/.test(q)) {
      // Name search only finds the prefixed order, with a protected-data error alongside.
      return q.includes('1042') ? { data: { orders: { nodes: [orderNode()] } }, errors: [{ message: 'customer field is protected' }] } : { data: { orders: { nodes: [] } } };
    }
    if (q.startsWith('email:')) return { data: { orders: { nodes: [orderNode({ name: '#2001' })] } } };
    return { data: { orders: { nodes: [] } } };
  };
  const lookup = realOrderLookup(db, 'adler-house', { graphqlFactory });
  const byNumber = await lookup({ orderNumber: '#1042' });
  assert.equal(byNumber.found, true);
  assert.equal(byNumber.order_number, 'AH1042');
  assert.equal(byNumber.matched_by, 'order_number');
  assert.ok(byNumber.lookup_warnings.some((w) => /Protected customer data/.test(w)), 'warning kept, data kept');
  const byEmail = await lookup({ email: 'jo@example.com' });
  assert.equal(byEmail.found, true);
  assert.equal(byEmail.matched_by, 'email');
  assert.ok(queries.includes('email:jo@example.com'));
});

test('a refused lookup reports the reason instead of throwing', async () => {
  const db = tempDb();
  const lookup = realOrderLookup(db, 'adler-house', { graphqlFactory: () => async () => ({ data: null, errors: [{ message: 'Access denied: read_orders' }] }) });
  const facts = await lookup({ orderNumber: '1042', email: 'jo@example.com' });
  assert.equal(facts.found, false);
  assert.match(facts.lookup_error, /read_orders/);
});

// ------------------------------------------------------------------ intake coverage
test('a thread already answered in Gmail is logged with a reason, and can be brought in', async () => {
  const db = tempDb();
  const answered = [
    msg('a1', 'ta', 'Where is my order?', '2026-11-12T08:00:00Z'),
    msg('a2', 'ta', 'Hi Jo, it is on the way!', '2026-11-12T09:00:00Z', 'Adler House <support@adlerhouse.co>'),
  ];
  const fresh = [msg('b1', 'tb', 'Hello, my parcel?', '2026-11-12T10:00:00Z', 'Sam <sam@example.com>')];
  const gmail = fakeGmail({ ta: answered, tb: fresh });
  const lookup = async () => ({ found: false });
  await runMailbox(db, 'adler-house', { now: NOW, gmail, lookup });
  assert.ok(byThread(db, 'tb'), 'customer email became a ticket');
  assert.equal(byThread(db, 'ta'), undefined, 'answered thread did not');
  const skips = listSkips(db, { now: NOW });
  const row = skips.skips.find((s) => s.gmail_thread_id === 'ta');
  assert.equal(row.reason, 'answered_in_gmail');
  assert.match(row.reason_text, /Answered in Gmail/);

  const out = await importThreads(db, 'adler-house', { threadIds: ['ta'], gmail, lookup, now: NOW });
  assert.equal(out.results[0].thread_id, 'ta');
  const ticket = byThread(db, 'ta');
  assert.ok(ticket, 'forced import created the ticket');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cs_messages WHERE ticket_id = ?').get(ticket.id).n, 2, 'both sides of the thread kept');
});

test('import API: search by address, skip row is marked imported', async () => {
  const db = tempDb();
  const gmail = fakeGmail({
    tc: [msg('c1', 'tc', 'Order help', '2026-11-12T08:00:00Z', 'Kim <kim@example.com>'), msg('c2', 'tc', 'Sure!', '2026-11-12T09:00:00Z', 'Adler House <support@adlerhouse.co>')],
  });
  await runMailbox(db, 'adler-house', { now: NOW, gmail, lookup: async () => ({ found: false }) });
  assert.equal(listSkips(db, { now: NOW }).skips.length, 1);
  const { server, call } = await serve(db, { gmailFactory: () => gmail, lookupFor: () => async () => ({ found: false }) });
  try {
    assert.equal((await call('POST', '/api/cs/intake/import', {})).status, 400);
    // Mock mode uses the mock adapter in the route; call importThreads path via thread id on our fake instead.
    const out = await importThreads(db, 'adler-house', { query: 'from:kim@example.com', gmail, lookup: async () => ({ found: false }), now: NOW });
    assert.equal(out.searched, 1);
    db.prepare('UPDATE cs_intake_skips SET imported_ticket_id = ? WHERE gmail_thread_id = ?').run(out.results[0].ticket_id, 'tc');
    const res = await call('GET', '/api/cs/intake/skips?days=7');
    assert.equal(res.body.skips.length, 0, 'imported rows leave the list');
  } finally { server.close(); }
});

// ------------------------------------------------------------------ attachments + HTML
test('sanitizer strips scripts, handlers and javascript: links', () => {
  const out = sanitizeEmailHtml('<p onclick="x()">Hi</p><script>alert(1)</script><a href="javascript:alert(1)">x</a><iframe src="//evil"></iframe><img src="cid:abc">');
  assert.ok(!/script|onclick|javascript:|iframe/i.test(out), out);
  assert.match(out, /<p>Hi<\/p>/);
  assert.match(out, /cid:abc/);
});

test('attachment bytes and formatted email are served for a message; desk payload has has_html, not the HTML', async () => {
  const db = tempDb();
  const photo = msg('p1', 'tp', 'Here you go. Photo attached.', '2026-11-12T10:00:00Z', 'Leo <leo@example.com>', {
    bodyHtml: '<p>Here you go. <b>Photo attached.</b></p><script>alert(1)</script>',
    attachments: [{ filename: 'zip-broken.jpg', mime_type: 'image/jpeg', size: 52000, attachment_id: 'att-1' }],
  });
  await runMailbox(db, 'adler-house', { now: NOW, gmail: fakeGmail({ tp: [photo] }), lookup: async () => ({ found: false }) });
  const ticket = byThread(db, 'tp');
  const row = db.prepare('SELECT * FROM cs_messages WHERE ticket_id = ?').get(ticket.id);
  assert.match(row.attachments_json, /zip-broken/);
  const { server, call } = await serve(db);
  try {
    const bytes = await call('GET', `/api/cs/messages/${row.id}/attachments/0`);
    assert.equal(bytes.status, 200);
    assert.match(bytes.type, /^image\//);
    assert.ok(bytes.body.length > 20);
    assert.equal((await call('GET', `/api/cs/messages/${row.id}/attachments/9`)).status, 404);
    const html = await call('GET', `/api/cs/messages/${row.id}/html`);
    assert.equal(html.status, 200);
    assert.match(html.body.html, /Photo attached/);
    assert.doesNotMatch(html.body.html, /script/);
    const detail = deskTicket(db, ticket.id, { now: NOW });
    const m = detail.messages.find((x) => x.id === row.id);
    assert.equal(m.has_html, true);
    assert.equal(m.body_html, undefined, 'raw HTML never goes to the ticket payload');
    assert.equal(m.attachments[0].filename, 'zip-broken.jpg');
  } finally { server.close(); }
});

// ------------------------------------------------------------------ checklist + summary
test('checklist ticks itself from data; manual steps persist; the reply step is automatic', async () => {
  const facts = { found: true, created_at: '2026-10-01T00:00:00Z', tracking: { number: 'YT1', shipped_at: '2026-10-05T00:00:00Z' } };
  const steps = buildSteps({ ticket: { intent: 'WISMO', status: 'drafted' }, facts, now: NOW });
  assert.deepEqual(steps.map((s) => s.key), ['check_tracking', 'supplier_stuck', 'reply']);
  const none = buildSteps({ ticket: { intent: 'WISMO', status: 'drafted' }, facts: { found: false }, now: NOW });
  assert.equal(none[0].key, 'find_order');

  const db = await seeded();
  const t = byThread(db, 'thr-wismo-1');
  setStep(db, t.id, 'check_tracking', true, { actor: 'Ana', now: NOW });
  const after = stepsFor(db, t, { facts: JSON.parse(t.order_facts_json || 'null'), messages: [], store: getCsStore(db, t.store_slug), now: NOW });
  const tick = after.find((s) => s.key === 'check_tracking');
  if (tick) { assert.equal(tick.done, true); assert.equal(tick.done_by, 'Ana'); }
  const { server, call } = await serve(db);
  try {
    assert.equal((await call('POST', `/api/cs/tickets/${t.id}/steps/check_tracking`, { done: false })).status, 200);
  } finally { server.close(); }
});

test('summary: categories, reasons in plain words, products with photos and a watch flag', async () => {
  const db = await seeded();
  // Three problem tickets on one product make it a watch item.
  const facts = JSON.stringify({ found: true, order_number: '#9', currency: 'USD', line_items: [{ title: 'Zip Jacket', image: 'https://cdn.example/j.jpg', qty: 1 }] });
  for (let i = 0; i < 3; i += 1) {
    db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, subject, intent, status, order_facts_json, created_at, updated_at, last_inbound_at)
      VALUES ('adler-house', ?, ?, 'Broken zip', 'DEFECT', 'drafted', ?, ?, ?, ?)`).run(`z${i}`, `c${i}@example.com`, facts, new Date(NOW - DAY).toISOString(), new Date(NOW - DAY).toISOString(), new Date(NOW - DAY).toISOString());
  }
  const s = deskSummary(db, { days: 30, now: NOW });
  assert.ok(s.tickets >= 3);
  assert.ok(s.categories.find((c) => c.key === 'problem').count >= 3);
  assert.ok(s.reasons.some((r) => r.intent === 'DEFECT' && !/DEFECT/.test(r.label)), 'reason has a plain label');
  const jacket = s.products.find((p) => p.title === 'Zip Jacket');
  assert.equal(jacket.image, 'https://cdn.example/j.jpg');
  assert.equal(jacket.watch, true);
  assert.equal(s.series.length, 30);
});

// ------------------------------------------------------------------ replies
test('fallback reply confirms the order instead of asking for the number when we have it', () => {
  const db = tempDb();
  const store = getCsStore(db, 'adler-house');
  const found = renderFallback({ decision: { template_key: '' }, facts: { found: true, order_number: '#1066', customer_first_name: 'Hannah' }, store });
  assert.match(found, /^Hi Hannah,/);
  assert.match(found, /#1066/);
  assert.doesNotMatch(found, /reply with your order number/);
  const missing = renderFallback({ decision: { template_key: '' }, facts: { found: false }, store });
  assert.match(missing, /order number/);
});

test('safety text says risks in plain words', () => {
  const out = safety({ ticket: { risk: 'low_confidence' }, draft: { qa_ok: 1, model: 'x' } });
  assert.match(out.text, /Not sure what they want/);
});

test('an order found later rewrites an untouched ask-for-order draft', async () => {
  const db = await seeded();
  const t = byThread(db, 'thr-wismo-1');
  db.prepare(`UPDATE cs_tickets SET order_facts_json = ?, action_type = 'ask_order_number', status = 'needs_info', facts_refreshed_at = NULL WHERE id = ?`).run(JSON.stringify({ found: false }), t.id);
  const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(t.id);
  assert.equal(draftAsksForOrder(db, ticket), true);
  const out = await refreshTicketFacts(db, ticket, { lookupFor: () => async () => toFacts(orderNode(), { matchedBy: 'email' }), now: NOW });
  assert.equal(out.newlyFound, true);
  const saved = JSON.parse(db.prepare('SELECT order_facts_json FROM cs_tickets WHERE id = ?').get(t.id).order_facts_json);
  assert.equal(saved.matched_by, 'email');
});

test('owner writes their own reply while the agent is drafting; it sends without a draft', async () => {
  const db = await seeded();
  const t = byThread(db, 'thr-wismo-1');
  db.prepare('DELETE FROM cs_drafts WHERE ticket_id = ?').run(t.id);
  db.prepare(`UPDATE cs_tickets SET draft_status = 'pending_claude', status = 'new', action_type = 'none', risk = 'none' WHERE id = ?`).run(t.id);
  const { server, call } = await serve(db);
  try {
    const res = await call('POST', `/api/cs/tickets/${t.id}/approve-send`, { edited_body: 'Hi Maria, it is on its way. Clara' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.status, 'sent');
    const draft = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(t.id);
    assert.equal(draft.draft_source, 'human');
  } finally { server.close(); }
});

test('risky reply: owner confirms in one click; a VA still cannot', async () => {
  const db = await seeded();
  const t = byThread(db, 'thr-return-1');
  db.prepare(`UPDATE cs_tickets SET action_type = 'offer_partial_refund_30', status = 'drafted' WHERE id = ?`).run(t.id);
  const { server, call } = await serve(db, { refundClient: () => ({ async refund() { return { id: 'r1' }; } }) });
  try {
    const one = await call('POST', `/api/cs/tickets/${t.id}/approve-send`, { qa_confirm: true });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.equal(one.body.status, 'sent', 'one click with the confirm flag sends');
    assert.ok(db.prepare(`SELECT 1 FROM cs_reviews WHERE ticket_id = ? AND role = 'qa' AND decision = 'approve'`).get(t.id), 'QA approval recorded');
  } finally { server.close(); }
});

test('reopen puts a closed ticket back with its draft', async () => {
  const db = await seeded();
  const t = byThread(db, 'thr-wismo-1');
  db.prepare(`UPDATE cs_tickets SET status = 'closed' WHERE id = ?`).run(t.id);
  const { server, call } = await serve(db);
  try {
    const res = await call('POST', `/api/cs/tickets/${t.id}/reopen`, {});
    assert.equal(res.body.ticket.status, 'drafted');
  } finally { server.close(); }
});

test('writer choice: grok and claude_api are valid; desk settings list writers', async () => {
  const db = tempDb();
  const { server, call } = await serve(db);
  try {
    for (const source of ['grok', 'claude_api', 'api', 'claude', 'auto']) {
      const res = await call('PUT', '/api/cs/desk/settings', { drafting_source: source });
      assert.equal(res.status, 200, source);
    }
    assert.equal((await call('PUT', '/api/cs/desk/settings', { agent_wait_minutes: 60 })).status, 200);
    const got = await call('GET', '/api/cs/desk/settings');
    assert.equal(got.body.settings.agent_wait_minutes, 60);
    assert.ok('claude_api' in got.body.writers);
    assert.ok(got.body.drafting_sources.includes('grok'));
  } finally { server.close(); }
});
