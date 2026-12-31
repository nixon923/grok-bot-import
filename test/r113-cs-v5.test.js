// R113: support desk v5. Order checks for medium-risk orders, refund/cancel guard, return
// window (30 days after delivery), chargeback threat vs open dispute, Autopilot, bulk send,
// QA prepaid-label negation, product photo fallback. Mocks only: nothing leaves the box.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { autopilotSettings, kindOf, runAutopilot } from '../server/cs/autoSend.js';
import { activeOrderCheck, eligibleOrder, markNoReply, orderCheckEmail, recordOrderCheckReply, scanOrderChecks } from '../server/cs/orderCheck.js';
import { classifyOrderCheckReply, decide } from '../server/cs/policy.js';
import { qaDraft } from '../server/cs/qa.js';
import { returnWindow, returnWindowText } from '../server/cs/returnWindow.js';
import { mountCs } from '../server/cs/routes.js';
import { runStore } from '../server/cs/run.js';
import { getCsStore } from '../server/cs/schema.js';
import { orderNameQueries, riskLevelOf, toFacts } from '../server/cs/shopify.js';
import { deskSummary } from '../server/cs/summary.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-12-20T12:00:00Z');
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

const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r113-')) });
const iso = (ms) => new Date(ms).toISOString();

async function serve(db, options = {}) {
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountCs(api, db, { random: () => 0.99, now: () => NOW, ...options });
  app.use('/api', api);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, pathname, body) => {
    const response = await realFetch(base + pathname, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  return { server, call };
}

const riskyOrder = (n, level = 'medium', extra = {}) => ({
  order_id: `gid://shopify/Order/${n}`, order_number: `#AH${n}`, created_at: iso(NOW + 60000), email: `buyer${n}@example.com`,
  first_name: 'Sam', total: 89.99, currency: 'USD', fulfilled: false, cancelled: false, level, facts: ['Billing address far from IP'], items: [{ title: 'Linen Shirt', qty: 1 }], ...extra,
});

test('order check: emails only new medium-risk orders, once each, and reads the answer', async () => {
  const db = tempDb();
  const store = getCsStore(db, 'adler-house');
  assert.equal(store.order_check_enabled, 1, 'on by default');
  assert.equal(store.order_check_high, 0);

  // First pass starts the watermark: orders from before it are never emailed.
  const old = [riskyOrder(900, 'medium', { created_at: iso(NOW - 3600000) })];
  let out = await scanOrderChecks(db, { now: NOW, mock: true, ordersFor: async () => old });
  assert.equal(out['adler-house'].sent, 0);

  const later = NOW + 5 * 60000;
  const orders = [riskyOrder(1001), riskyOrder(1002, 'high'), riskyOrder(1003, 'low'), riskyOrder(1004, 'medium', { fulfilled: true })];
  out = await scanOrderChecks(db, { now: later, mock: true, ordersFor: async (slug) => (slug === 'adler-house' ? orders : []) });
  assert.equal(out['adler-house'].sent, 1, 'only the unshipped medium-risk order');
  assert.equal(out['adler-house'].skipped, 3);

  // Idempotent: the same order is never emailed twice.
  out = await scanOrderChecks(db, { now: later + 60000, mock: true, ordersFor: async (slug) => (slug === 'adler-house' ? orders : []) });
  assert.equal(out['adler-house'].sent, 0);

  const check = db.prepare('SELECT * FROM cs_order_checks WHERE order_number = ?').get('#AH1001');
  assert.equal(check.status, 'sent');
  const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(check.ticket_id);
  assert.equal(ticket.intent, 'ORDER_CHECK');
  assert.equal(ticket.status, 'sent');
  const outMsg = db.prepare(`SELECT body_text FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`).get(ticket.id);
  assert.match(outMsg.body_text, /We've received it/);
  assert.match(outMsg.body_text, /#AH1001/);
  assert.match(outMsg.body_text, /If you did NOT place this order/);
  assert.doesNotMatch(outMsg.body_text, /risk|flagged/i, 'never on record that we doubted the order and shipped anyway');

  // High risk is opt-in per store.
  db.prepare('UPDATE cs_stores SET order_check_high = 1 WHERE store_slug = ?').run('adler-house');
  assert.equal(eligibleOrder(riskyOrder(1002, 'high'), getCsStore(db, 'adler-house')), null);

  // The first answer is read; a later one is a normal ticket again.
  const active = activeOrderCheck(db, ticket.id);
  assert.ok(active);
  assert.equal(recordOrderCheckReply(db, active, 'Yes it was me, thanks!', { now: later + 3600000 }), 'confirmed');
  assert.equal(db.prepare('SELECT status FROM cs_order_checks WHERE id = ?').get(check.id).status, 'confirmed');
});

test('order check: one wording for every risk level, and no answer in 48h marks it no_reply', async () => {
  const db = tempDb();
  const store = getCsStore(db, 'adler-house');
  const medium = orderCheckEmail(store, { order_number: '#AH7', first_name: 'Ana', risk_level: 'medium', total: 50, currency: 'USD', items: [] });
  assert.match(medium.subject, /#AH7/);
  assert.match(medium.body, /^Hi Ana/);
  assert.doesNotMatch(medium.body, /risk/i);
  const high = orderCheckEmail(store, { order_number: '#AH8', first_name: '', risk_level: 'high', total: 50, currency: 'USD', items: [] });
  assert.doesNotMatch(high.body, /risk|security check/i);
  assert.match(high.body, /If you did NOT place this order/);

  await scanOrderChecks(db, { now: NOW, mock: true, ordersFor: async () => [] });
  await scanOrderChecks(db, { now: NOW + 120000, mock: true, ordersFor: async (slug) => (slug === 'adler-house' ? [riskyOrder(2001, 'medium', { created_at: iso(NOW + 90000) })] : []) });
  assert.equal(markNoReply(db, NOW + 47 * 3600000), 0);
  assert.equal(markNoReply(db, NOW + 49 * 3600000), 1);
});

test('order check: replies classify, and "not me" means cancel + manager, never a dispute', () => {
  assert.equal(classifyOrderCheckReply('Yes, that was me'), 'confirmed');
  assert.equal(classifyOrderCheckReply('No I did not place this order, this is fraud'), 'denied');
  assert.equal(classifyOrderCheckReply('Yes? I never ordered this'), 'denied', 'denial wins');
  assert.equal(classifyOrderCheckReply('Can you call me?'), 'unclear');
  const store = { currency: 'USD' };
  const check = { order_number: '#AH1' };
  const denied = decide({ text: "This wasn't me, my card was stolen. I'll do a chargeback", facts: { found: true, paid_total: 80 }, store, orderCheck: check });
  assert.equal(denied.intent, 'ORDER_CHECK');
  assert.equal(denied.action_type, 'cancel_order');
  assert.equal(denied.risk, 'fraud');
  assert.equal(denied.escalate, true);
  const ok = decide({ text: 'yes it was me', facts: { found: true, paid_total: 80 }, store, orderCheck: check });
  assert.equal(ok.template_key, 'order_check.confirmed');
  assert.equal(ok.action_type, 'none');
  // An OPEN dispute still wins over the order check.
  const open = decide({ text: 'yes', facts: { found: true, paid_total: 80, has_open_dispute: true }, store, orderCheck: check });
  assert.equal(open.template_key, 'chargeback.open');
});

test('policy: a chargeback threat is not an open dispute', () => {
  const store = { currency: 'USD', ladder_first_pct: 30 };
  const facts = { found: true, order_number: '#AH9', paid_total: 60, currency: 'USD', fulfillment_status: 'fulfilled', tracking: { number: 'YT1', shipped_at: iso(NOW - 10 * DAY) }, delivered_at: iso(NOW - 3 * DAY) };
  const threat = decide({ text: 'The dress is too small. I want a refund or I will file a chargeback with my bank.', facts, store, now: NOW });
  assert.notEqual(threat.template_key, 'chargeback.open');
  assert.equal(threat.risk, 'dispute');
  assert.equal(threat.chargeback_threat, true);
  const opened = decide({ text: 'I have opened a dispute with PayPal.', facts, store, now: NOW });
  assert.equal(opened.template_key, 'chargeback.open');
});

test('policy: already refunded or cancelled orders get no new offer', () => {
  const store = { currency: 'USD', ladder_first_pct: 30 };
  const base = { found: true, order_number: '#AH1326', paid_total: 206.99, currency: 'USD', fulfillment_status: 'fulfilled', tracking: { number: 'YT2', shipped_at: iso(NOW - 40 * DAY) }, delivered_at: iso(NOW - 20 * DAY) };
  const refunded = decide({ text: 'I want to return this, it does not fit', facts: { ...base, refunds: [{ amount: 206.99, created_at: '2026-12-10T00:00:00Z' }] }, store, now: NOW });
  assert.equal(refunded.template_key, 'order.already_refunded');
  assert.equal(refunded.action_type, 'none');
  const statusRefunded = decide({ text: 'Where is my refund?', facts: { ...base, financial_status: 'refunded' }, store, now: NOW });
  assert.equal(statusRefunded.template_key, 'order.already_refunded');
  const cancelled = decide({ text: 'Please cancel my order', facts: { ...base, cancelled_at: '2026-12-01T00:00:00Z' }, store, now: NOW });
  assert.equal(cancelled.template_key, 'order.cancelled');
  // A partial refund leaves money on the order: offers are on what is left.
  const partial = decide({ text: 'It does not fit, I want to return it', facts: { ...base, refunds: [{ amount: 50 }] }, store, now: NOW });
  assert.notEqual(partial.template_key, 'order.already_refunded');
});

test('return window: 30 days after delivery, estimated when the carrier has no delivery date', () => {
  const store = { return_window_days: 30 };
  const open = returnWindow({ found: true, delivered_at: iso(NOW - 10 * DAY) }, store, NOW);
  assert.equal(open.status, 'open');
  assert.equal(open.days_left, 20);
  assert.match(returnWindowText(open), /20 days left/);
  const closed = returnWindow({ found: true, delivered_at: iso(NOW - 45 * DAY) }, store, NOW);
  assert.equal(closed.status, 'closed');
  assert.equal(closed.days_over, 15);
  const est = returnWindow({ found: true, tracking: { shipped_at: iso(NOW - 50 * DAY) } }, store, NOW);
  assert.equal(est.estimated, true);
  assert.equal(est.status, 'closed', 'shipped 50 days ago + 14 transit = delivered ~36 days ago');
  assert.equal(est.days_over, 6);
  assert.match(returnWindowText(est), /estimated/);
  assert.equal(returnWindow({ found: true, tracking: { shipped_at: iso(NOW - 5 * DAY) } }, store, NOW).status, 'not_delivered');
});

test('return window: decisions decline returns after the window, kindly', () => {
  const store = { currency: 'USD', ladder_first_pct: 30, return_window_days: 30 };
  const facts = { found: true, order_number: '#AH5', paid_total: 70, currency: 'USD', fulfillment_status: 'fulfilled', tracking: { number: 'YT3', shipped_at: iso(NOW - 60 * DAY) }, delivered_at: iso(NOW - 45 * DAY) };
  const late = decide({ text: 'I would like to return this, I changed my mind', facts, store, now: NOW });
  assert.equal(late.template_key, 'return.outside_window');
  assert.equal(late.action_type, 'none');
  const inside = decide({ text: 'I would like to return this, I changed my mind', facts: { ...facts, delivered_at: iso(NOW - 5 * DAY) }, store, now: NOW });
  assert.notEqual(inside.template_key, 'return.outside_window');
  // Estimated dates get a week of grace before the desk declines.
  const estimated = decide({ text: 'I would like to return this', facts: { ...facts, delivered_at: null, tracking: { number: 'YT3', shipped_at: iso(NOW - 47 * DAY) } }, store, now: NOW });
  assert.notEqual(estimated.template_key, 'return.outside_window');
});

test('autopilot: sends the safe kinds after the hold, never money, respects the cap', async () => {
  const db = tempDb();
  db.prepare('UPDATE cs_stores SET qa_sample_rate = 0').run();
  await runStore(db, 'adler-house', { now: NOW - DAY });
  const [a, b, c] = db.prepare(`SELECT id FROM cs_tickets WHERE store_slug = 'adler-house' ORDER BY id LIMIT 3`).all().map((r) => r.id);
  const facts = JSON.stringify({ found: true, order_number: '#AH1', tracking: { number: 'YT9', shipped_at: iso(NOW - 5 * DAY) } });
  const prime = (id, extra) => {
    db.prepare(`UPDATE cs_tickets SET status = 'drafted', intent = 'WISMO', template_key = 'track.in_transit', action_type = 'none', action_json = NULL, risk = 'none',
      needs_manager = 0, manager_escalated = 0, confidence = 0.95, snoozed_until = NULL, scheduled_send_at = NULL, claude_is_spam = NULL, order_facts_json = ? WHERE id = ?`).run(facts, id);
    db.prepare(`UPDATE cs_messages SET attachments_json = '[]', sent_at = ?, created_at = ? WHERE ticket_id = ? AND direction = 'in'`).run(iso(NOW - 3 * 3600000), iso(NOW - 3 * 3600000), id);
    const draft = db.prepare('SELECT id FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(id);
    if (draft) db.prepare(`UPDATE cs_drafts SET qa_ok = 1, qa_reasons = '', created_at = ?, body = 'Hi, your parcel is on its way: YT9.' WHERE id = ?`).run(iso(NOW - 30 * 60000), draft.id);
    else db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, qa_ok, qa_reasons, created_at) VALUES (?, 1, 'Hi, your parcel is on its way: YT9.', 1, '', ?)`).run(id, iso(NOW - 30 * 60000));
    if (extra) db.prepare(`UPDATE cs_tickets SET ${extra} WHERE id = ?`).run(id);
  };
  prime(a);
  prime(b, "template_key = 'return.ladder', intent = 'RETURN_COM', action_type = 'offer_partial_refund_30'");
  prime(c);

  assert.equal(kindOf(db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(a)), 'tracking');
  assert.deepEqual(autopilotSettings(db).kinds, ['tracking']);

  // Off per store until switched on.
  let out = await runAutopilot(db, { now: NOW, mock: true, allowMock: true });
  assert.equal(out.sent, 0);

  db.prepare('UPDATE cs_stores SET auto_send_low_risk = 1 WHERE store_slug = ?').run('adler-house');
  db.prepare(`INSERT INTO cs_settings (key, value, updated_at) VALUES ('autopilot_hold_minutes', '60', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(iso(NOW));
  out = await runAutopilot(db, { now: NOW, mock: true, allowMock: true });
  assert.equal(out.sent, 0, 'inside the hold');
  assert.ok(out.held >= 2);

  db.prepare(`UPDATE cs_settings SET value = '10' WHERE key = 'autopilot_hold_minutes'`).run();
  db.prepare(`INSERT INTO cs_settings (key, value, updated_at) VALUES ('autopilot_daily_cap', '1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(iso(NOW));
  out = await runAutopilot(db, { now: NOW, mock: true, allowMock: true });
  assert.equal(out.sent, 1, 'cap of 1');
  assert.ok(out.capped >= 1);
  const money = db.prepare('SELECT status FROM cs_tickets WHERE id = ?').get(b);
  assert.equal(money.status, 'drafted', 'money replies always wait for a person');
  const ev = db.prepare(`SELECT detail FROM cs_events WHERE kind = 'auto_sent'`).all();
  assert.equal(ev.length, 1);
  assert.match(ev[0].detail, /^tracking/);
});

test('bulk send: only safe replies go, the rest are reported', async () => {
  const db = tempDb();
  db.prepare('UPDATE cs_stores SET qa_sample_rate = 0').run();
  await runStore(db, 'adler-house', { now: NOW - DAY });
  const ids = db.prepare(`SELECT id FROM cs_tickets WHERE status IN ('drafted', 'needs_info') ORDER BY id LIMIT 2`).all().map((r) => r.id);
  assert.equal(ids.length, 2);
  db.prepare(`UPDATE cs_tickets SET action_type = 'none', risk = 'none', needs_manager = 0, status = 'drafted', subject = 'Size question', intent = 'SIZE_LABEL',
    order_facts_json = ? WHERE id = ?`).run(JSON.stringify({ found: true, paid_total: 40, fulfillment_status: 'fulfilled', tracking: { number: 'YT1', shipped_at: iso(NOW - 3 * DAY) } }), ids[0]);
  db.prepare(`UPDATE cs_tickets SET action_type = 'offer_partial_refund_30', status = 'drafted' WHERE id = ?`).run(ids[1]);
  const { server, call } = await serve(db);
  try {
    const list = await call('GET', '/api/cs/desk/tickets?view=open&limit=300');
    const row = list.body.tickets.find((t) => t.id === ids[0]);
    assert.equal(row.safe, true);
    assert.equal(list.body.tickets.find((t) => t.id === ids[1]).safe, false);
    // A size question has the item in hand: 30 days with no delivery scan is not "stuck".
    db.prepare('UPDATE cs_tickets SET order_facts_json = ? WHERE id = ?').run(JSON.stringify({ found: true, paid_total: 40, tracking: { number: 'YT1', shipped_at: iso(NOW - 30 * DAY) } }), ids[0]);
    let stuck = await call('GET', '/api/cs/desk/tickets?view=open&limit=300');
    assert.equal(stuck.body.tickets.find((t) => t.id === ids[0]).safe, true, 'size question: the customer has the item, not stuck');
    db.prepare(`UPDATE cs_tickets SET intent = 'WISMO', subject = 'Where is my parcel' WHERE id = ?`).run(ids[0]);
    stuck = await call('GET', '/api/cs/desk/tickets?view=open&limit=300');
    assert.equal(stuck.body.tickets.find((t) => t.id === ids[0]).safe, false, 'a parcel stuck 21+ days needs a person');
    db.prepare(`UPDATE cs_tickets SET intent = 'SIZE_LABEL', subject = 'Size question', order_facts_json = ? WHERE id = ?`).run(JSON.stringify({ found: true, paid_total: 40, tracking: { number: 'YT1', shipped_at: iso(NOW - 3 * DAY) } }), ids[0]);
    const out = await call('POST', '/api/cs/tickets/bulk-approve-send', { ids });
    assert.equal(out.status, 200);
    assert.equal(out.body.sent, 1);
    assert.match(out.body.results.find((r) => r.id === ids[1]).skipped, /money or risk/);
  } finally {
    server.close();
  }
});

test('desk routes: order checks + autopilot read and switch per store', async () => {
  const db = tempDb();
  const { server, call } = await serve(db, { riskOrdersFor: async () => [] });
  try {
    const checks = await call('GET', '/api/cs/order-checks');
    assert.equal(checks.status, 200);
    assert.ok(checks.body.stores.find((s) => s.store_slug === 'adler-house').enabled);
    const off = await call('PUT', '/api/cs/stores/adler-house', { order_check_enabled: false });
    assert.equal(off.status, 200);
    assert.equal(getCsStore(db, 'adler-house').order_check_enabled, 0);
    const pilot = await call('GET', '/api/cs/autopilot');
    assert.equal(pilot.status, 200);
    assert.deepEqual(pilot.body.kinds, ['tracking']);
    assert.ok(pilot.body.catalog.some((k) => k.key === 'order_check'));
    const bad = await call('PUT', '/api/cs/desk/settings', { autopilot_kinds: 'tracking,refunds' });
    assert.equal(bad.status, 400);
    const good = await call('PUT', '/api/cs/desk/settings', { autopilot_kinds: 'tracking,confirm', autopilot_hold_minutes: 5 });
    assert.equal(good.status, 200);
    assert.deepEqual(autopilotSettings(db).kinds, ['tracking', 'confirm']);
    const summary = deskSummary(db, { days: 30, now: NOW });
    assert.ok(Array.isArray(summary.store_tiles));
    assert.equal(summary.store_tiles[0].series.length, 30);
  } finally {
    server.close();
  }
});

test('QA: "we are unable to send prepaid labels" is not a promise; "here is your prepaid label" is', () => {
  const store = { currency: 'USD', signature: 'Clara\nAdler House', return_address: 'x' };
  const facts = { found: true, paid_total: 50, currency: 'USD' };
  const decision = { intent: 'RETURN_COM', action_type: 'none', action: { type: 'none' } };
  const decline = qaDraft('Hi Jo,\n\nWe are unable to send prepaid labels, but you can return it to the address below.\n\nWarm regards,\nClara\nAdler House', { facts, decision, store });
  assert.ok(!(decline.reasons || []).some((r) => /prepaid/i.test(r)), JSON.stringify(decline.reasons));
  const promise = qaDraft('Hi Jo,\n\nNo problem, here is your prepaid label.\n\nWarm regards,\nClara\nAdler House', { facts, decision, store });
  assert.ok((promise.reasons || []).some((r) => /prepaid/i.test(r)), JSON.stringify(promise.reasons));
});

test('Shopify: product photo falls back to the product image; risk level; #PREFIX names', () => {
  const facts = toFacts({
    id: 'gid://shopify/Order/1', name: '#AH1', createdAt: iso(NOW), displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
    totalPriceSet: { shopMoney: { amount: '50.00', currencyCode: 'USD' } },
    lineItems: { nodes: [{ title: 'Linen Shirt', quantity: 1, image: null, product: { featuredMedia: { preview: { image: { url: 'https://cdn.example/p.jpg' } } } } }] },
    fulfillments: [], refunds: [],
  });
  assert.equal(facts.line_items[0].image, 'https://cdn.example/p.jpg');
  assert.equal(riskLevelOf({ risk: { assessments: [{ riskLevel: 'MEDIUM' }] } }), 'medium');
  assert.equal(riskLevelOf({ risk: { recommendation: 'CANCEL', assessments: [] } }), 'high');
  assert.equal(orderNameQueries('ABAY2572')[0], 'name:"#ABAY2572"');
});

test('CSS: sidebar rules target only the Shell sidebar (.app > aside), never page asides', () => {
  const css = fs.readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const selectors = [...css.matchAll(/([^{}]+)\{/g)].flatMap((m) => m[1].split(',').map((s) => s.trim())).filter((s) => /(^|[\s>+~])aside\b(?!-)/.test(s));
  assert.ok(selectors.length > 0);
  for (const sel of selectors) assert.match(sel, /(\.app(?:\.[\w-]+)*|:where\(\.app\)) > aside\b/, `unscoped aside selector: ${sel}`);
});
