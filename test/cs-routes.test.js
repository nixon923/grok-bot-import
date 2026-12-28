import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { openDatabase as openDb } from '../server/db.js';
// These tests cover the refund ladder itself, so v7 push-back-first is off here (see r115).
const openDatabase = (opts) => { const d = openDb(opts); d.prepare('UPDATE cs_stores SET pushback_first = 0').run(); return d; };
import { runStore } from '../server/cs/run.js';

process.env.SUPPORT_MOCK = '1';

// Pin the clock so the fixture thread dates line up with the policy windows.
mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-13T12:00:00Z') });

const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-cs-routes-')) });
await runStore(db, 'adler-house', { now: Date.now() });

// Record every outbound fetch so we can prove mock send never leaves the box.
const realFetch = globalThis.fetch;
const outboundUrls = [];
globalThis.fetch = (url, init) => {
  outboundUrls.push(String(url));
  return realFetch(url, init);
};

// QA sampling off: only money/risk tickets should hit qa_hold in these tests.
db.prepare('UPDATE cs_stores SET qa_sample_rate = 0').run();

const { createApp } = await import('../server/app.js');
const app = createApp(db);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => {
  server.close();
  globalThis.fetch = realFetch;
});

async function call(method, pathname, body) {
  const response = await realFetch(base + pathname, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

const idByThread = (threadId) => db.prepare('SELECT id FROM cs_tickets WHERE gmail_thread_id = ?').get(threadId).id;

test('summary counts statuses and flags mock', async () => {
  const { status, body } = await call('GET', '/api/cs/summary');
  assert.equal(status, 200);
  assert.equal(body.mock, true);
  assert.ok(body.counts['adler-house'].drafted >= 1);
  assert.equal(body.ready_to_send, 0);
  assert.ok(body.last_run);
  assert.equal(body.last_run.status, 'ok');
});

test('tickets list filters by status and search; detail returns the bundle', async () => {
  const spam = await call('GET', '/api/cs/tickets?status=spam');
  assert.ok(spam.body.tickets.length >= 2);
  assert.ok(spam.body.tickets.every((t) => t.status === 'spam'));

  const search = await call('GET', '/api/cs/tickets?q=1042');
  assert.ok(search.body.tickets.length >= 1);

  const first = await call('GET', `/api/cs/tickets/${idByThread('thr-return-1')}`);
  assert.equal(first.status, 200);
  assert.equal(first.body.ticket.intent, 'RETURN_COM');
  assert.equal(first.body.ticket.action.amount, 27.0);
  assert.ok(first.body.draft.body.length > 0);
  assert.ok(first.body.messages.length >= 1);
});

test('bulk-send refuses a drafted ticket outright', async () => {
  const id = idByThread('thr-wismo-1');
  const before = db.prepare('SELECT status FROM cs_tickets WHERE id = ?').get(id).status;
  assert.equal(before, 'drafted');
  const { body } = await call('POST', '/api/cs/tickets/bulk-send', { ids: [id] });
  assert.match(body.results[0].error, /not sendable from 'drafted'/);
  assert.equal(db.prepare('SELECT status FROM cs_tickets WHERE id = ?').get(id).status, 'drafted');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM cs_messages WHERE direction = 'out'`).get().n, 0);
});

test('money approve goes to qa_hold; QA approve unlocks; mock send records sent_mock and never hits the network', async () => {
  const id = idByThread('thr-return-1'); // offer_partial_refund_30 = money
  const approve = await call('POST', `/api/cs/tickets/${id}/approve`, { reviewer: 'va-test' });
  assert.equal(approve.body.ticket.status, 'qa_hold');

  // Still not sendable from qa_hold.
  const early = await call('POST', '/api/cs/tickets/bulk-send', { ids: [id] });
  assert.match(early.body.results[0].error, /not sendable/);

  const qa = await call('POST', `/api/cs/tickets/${id}/qa`, { decision: 'approve', note: 'amount checks out' });
  assert.equal(qa.body.ticket.status, 'qa_approved');

  outboundUrls.length = 0;
  const send = await call('POST', '/api/cs/tickets/bulk-send', { ids: [id] });
  assert.deepEqual(send.body.results, [{ id, sent: 'mock' }]);
  assert.equal(db.prepare('SELECT status FROM cs_tickets WHERE id = ?').get(id).status, 'sent');
  const out = db.prepare(`SELECT * FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`).all(id);
  assert.equal(out.length, 1);
  assert.ok(out[0].body_text.length > 0);
  const events = db.prepare('SELECT kind FROM cs_events WHERE ticket_id = ?').all(id).map((e) => e.kind);
  assert.ok(events.includes('sent_mock'));
  assert.ok(!events.includes('sent'), 'real send event never recorded in mock');
  const external = outboundUrls.filter((url) => !url.startsWith(base));
  assert.deepEqual(external, [], 'mock send made no external HTTP call');
});

test('non-money approve with sampling off goes straight to approved', async () => {
  const id = idByThread('thr-currency-1'); // general.currency, action none, risk none
  const { body } = await call('POST', `/api/cs/tickets/${id}/approve`, {});
  assert.equal(body.ticket.status, 'approved');
});

test('full QA sampling sends even a no-money ticket to qa_hold', async () => {
  db.prepare('UPDATE cs_stores SET qa_sample_rate = 1').run();
  const id = idByThread('thr-sizelabel-1');
  const { body } = await call('POST', `/api/cs/tickets/${id}/approve`, {});
  assert.equal(body.ticket.status, 'qa_hold');
  db.prepare('UPDATE cs_stores SET qa_sample_rate = 0').run();
  const qa = await call('POST', `/api/cs/tickets/${id}/qa`, { decision: 'reject', note: 'tone' });
  assert.equal(qa.body.ticket.status, 'drafted');
});

test('reject and spam record a review / reason and set status', async () => {
  const id = idByThread('thr-processing-1');
  const reject = await call('POST', `/api/cs/tickets/${id}/reject`, { note: 'rewrite it', escalate: false });
  assert.equal(reject.body.ticket.status, 'drafted');
  const review = db.prepare(`SELECT * FROM cs_reviews WHERE ticket_id = ? AND decision = 'reject'`).get(id);
  assert.equal(review.note, 'rewrite it');

  const spamId = idByThread('thr-cancel-2');
  const spam = await call('POST', `/api/cs/tickets/${spamId}/spam`, { reason: 'not a customer' });
  assert.equal(spam.body.ticket.status, 'spam');
  assert.equal(spam.body.ticket.spam_reason, 'not a customer');
});

test('edited body wins over the raw draft at send time', async () => {
  const id = idByThread('thr-label-1'); // money -> qa_hold
  const edited = 'Hi Dana,\n\nWe can offer a $27.50 refund and you keep the jacket.\n\nWarm regards,\nEdited by VA';
  await call('POST', `/api/cs/tickets/${id}/approve`, { edited_body: edited });
  await call('POST', `/api/cs/tickets/${id}/qa`, { decision: 'approve' });
  await call('POST', '/api/cs/tickets/bulk-send', { ids: [id] });
  const out = db.prepare(`SELECT body_text FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`).get(id);
  assert.equal(out.body_text, edited);
});

test('stores endpoint never leaks tokens and PUT ignores unknown keys', async () => {
  const { body } = await call('GET', '/api/cs/stores');
  assert.equal(body.mock, true);
  const text = JSON.stringify(body);
  assert.ok(!/"[^"]*(token|refresh|_enc)[^"]*"\s*:/i.test(text), 'no token-ish keys in payload');
  const house = body.stores.find((s) => s.store_slug === 'adler-house');
  assert.equal(house.gmail.connected, false);

  const put = await call('PUT', '/api/cs/stores/adler-house', { delay_code_pct: 20, hack_field: 'x', refresh_token_enc: 'evil' });
  assert.equal(put.status, 200);
  assert.equal(put.body.store.delay_code_pct, 20);
  assert.equal(put.body.store.hack_field, undefined);
  const raw = db.prepare(`SELECT refresh_token_enc FROM cs_gmail_accounts WHERE store_slug = 'adler-house'`).get();
  assert.equal(raw, undefined, 'PUT never touched gmail accounts');
  await call('PUT', '/api/cs/stores/adler-house', { delay_code_pct: 15 });
});

test('pick-name picks from the list and rewrites the signature', async () => {
  const before = db.prepare(`SELECT agent_name, signature FROM cs_stores WHERE store_slug = 'adler-house'`).get();
  const { body } = await call('POST', '/api/cs/stores/adler-house/pick-name', {});
  const { AGENT_NAMES } = await import('../server/cs/names.js');
  assert.ok(AGENT_NAMES.includes(body.store.agent_name));
  assert.ok(body.store.signature.includes(body.store.agent_name));
  assert.ok(!body.store.signature.includes(`${before.agent_name} |`) || body.store.agent_name === before.agent_name);
});

test('gmail/start refuses without client credentials; run endpoint works in mock', async () => {
  delete process.env.GMAIL_OAUTH_CLIENT_ID;
  delete process.env.GMAIL_OAUTH_CLIENT_SECRET;
  const start = await call('GET', '/api/cs/gmail/start?store=adler-house');
  assert.equal(start.status, 400);

  const run = await call('POST', '/api/cs/run', { store_slug: 'adler-house' });
  assert.equal(run.status, 200);
  assert.equal(run.body.result.status, 'ok');
  assert.equal(run.body.result.pulled, 0, 'idempotent re-run via the API');
});
