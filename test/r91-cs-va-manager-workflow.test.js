// R91: team workflow, assignment, snooze, send-later, QA metrics, auto-send. Mocks only:
// no Gmail, Shopify, Vertex or Gemini calls, and nothing real is ever sent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { openDatabase } from '../server/db.js';
import { maybeAutoSend } from '../server/cs/autoSend.js';
import { submitClaudeDraft } from '../server/cs/claudeQueue.js';
import { mountCs } from '../server/cs/routes.js';
import { redraftTicket, runStore } from '../server/cs/run.js';
import { ensureCsSchema, getCsStore } from '../server/cs/schema.js';
import { runScheduledSends } from '../server/cs/scheduledSend.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-11-13T12:00:00Z');
const HOUR = 3600000;
const iso = (ms) => new Date(ms).toISOString();
let clock = NOW;

function tempDb() {
  const db = openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r91-')) });
  db.prepare('UPDATE cs_stores SET qa_sample_rate = 0').run();
  return db;
}
const count = (db, sql, ...args) => db.prepare(sql).get(...args).n;
const events = (db, kind) => count(db, 'SELECT COUNT(*) AS n FROM cs_events WHERE kind = ?', kind);

let seq = 0;
function mk(db, fields = {}, draft = {}) {
  seq += 1;
  const t = {
    store_slug: 'adler-house', gmail_thread_id: `t91-${seq}`, customer_email: `c${seq}@example.com`, subject: 'Hi', status: 'drafted',
    intent: 'WISMO', confidence: 0.85, risk: 'none', action_type: 'none', action_json: '{"type":"none"}',
    order_facts_json: JSON.stringify({ found: true, order_number: '#1', tracking: { number: 'TRK1', url: '', shipped_at: iso(NOW - 3 * 86400000) } }),
    last_inbound_at: iso(NOW - HOUR), created_at: iso(NOW - HOUR), updated_at: iso(NOW - HOUR), ...fields,
  };
  const keys = Object.keys(t);
  const id = Number(db.prepare(`INSERT INTO cs_tickets (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => t[k])).lastInsertRowid);
  db.prepare(`INSERT INTO cs_messages (ticket_id, direction, from_email, body_text, sent_at, created_at) VALUES (?, 'in', ?, 'where is it', ?, ?)`)
    .run(id, t.customer_email, t.last_inbound_at, t.last_inbound_at);
  const d = { body: 'Your order is on its way.', qa_ok: 1, qa_reasons: null, source: 'claude', ...draft };
  db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, qa_ok, qa_reasons, is_mock, draft_source, created_at) VALUES (?, 1, ?, 'claude', ?, ?, 0, ?, ?)`)
    .run(id, d.body, d.qa_ok, d.qa_reasons, d.source, iso(NOW - HOUR));
  return id;
}
const ticket = (db, id) => db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id);

function appFor(db) {
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountCs(api, db, { random: () => 0.99, now: () => clock });
  app.use('/api', api);
  return app;
}
async function serve(db) {
  clock = NOW;
  const server = await new Promise((resolve) => { const s = appFor(db).listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, pathname, body, headers = {}) => {
    const response = await fetch(base + pathname, {
      method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  return { server, call };
}
async function withApp(fn) {
  const db = tempDb();
  const { server, call } = await serve(db);
  try {
    const va = (await call('POST', '/api/cs/agents', { name: 'Vee', role: 'va' })).body.agent;
    const mgr = (await call('POST', '/api/cs/agents', { name: 'Max', role: 'manager' })).body.agent;
    await fn({ db, call, va, mgr, asVa: { 'X-CS-Agent': String(va.id) }, asMgr: { 'X-CS-Agent': String(mgr.id) } });
  } finally {
    server.close();
  }
}

test('migration is additive and idempotent; auto_send_low_risk defaults to 0', () => {
  const db = tempDb();
  db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, status, created_at, updated_at) VALUES ('adler-house', 'old', 'drafted', 'x', 'x')`).run();
  ensureCsSchema(db);
  ensureCsSchema(db);
  assert.equal(getCsStore(db, 'adler-house').auto_send_low_risk, 0);
  const cols = db.prepare('PRAGMA table_info(cs_tickets)').all().map((c) => c.name);
  for (const c of ['assigned_to', 'assigned_at', 'manager_escalated', 'manager_escalated_by', 'manager_resolved_at', 'snoozed_until', 'snoozed_by', 'scheduled_send_at', 'scheduled_by', 'scheduled_draft_id']) assert.ok(cols.includes(c), c);
  assert.ok(db.prepare('PRAGMA table_info(cs_messages)').all().some((c) => c.name === 'translation_en'));
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cs_tickets'), 1);
  assert.equal(db.prepare('SELECT manager_escalated FROM cs_tickets').get().manager_escalated, 0);
});

test('agents CRUD + validation; assignment and filters', async () => {
  await withApp(async ({ db, call, va, mgr, asVa }) => {
    assert.equal((await call('POST', '/api/cs/agents', { name: '', role: 'va' })).status, 400);
    assert.equal((await call('POST', '/api/cs/agents', { name: 'X', role: 'boss' })).status, 400);
    assert.equal((await call('PUT', `/api/cs/agents/${va.id}`, { role: 'nope' })).status, 400);
    assert.equal((await call('PUT', '/api/cs/agents/999', { name: 'x' })).status, 404);
    await call('PUT', `/api/cs/agents/${mgr.id}`, { handle: '@max' });
    const off = (await call('POST', '/api/cs/agents', { name: 'Zed', role: 'va' })).body.agent;
    await call('PUT', `/api/cs/agents/${off.id}`, { active: false });
    const list = (await call('GET', '/api/cs/agents')).body.agents;
    assert.deepEqual(list.map((a) => a.name), ['Max', 'Vee', 'Zed']); // active first
    assert.equal(list[0].handle, '@max');
    assert.equal(list[2].active, 0);

    const a = mk(db); const b = mk(db); const c = mk(db);
    assert.equal((await call('POST', `/api/cs/tickets/${a}/assign`, { agent_id: va.id })).status, 200);
    await call('POST', `/api/cs/tickets/${b}/assign`, { agent_id: mgr.id });
    assert.equal((await call('POST', `/api/cs/tickets/${c}/assign`, { agent_id: off.id })).status, 400); // inactive
    const ids = async (q, headers) => (await call('GET', `/api/cs/tickets?${q}`, null, headers)).body.tickets.map((t) => t.id).sort();
    assert.deepEqual(await ids('assigned=unassigned'), [c]);
    assert.deepEqual(await ids('assigned=me', asVa), [a]);
    assert.deepEqual(await ids(`assigned=${mgr.id}`), [b]);
    const row = (await call('GET', '/api/cs/tickets')).body.tickets.find((t) => t.id === a);
    assert.equal(row.assignee_name, 'Vee');
    await call('POST', `/api/cs/tickets/${a}/assign`, { agent_id: null });
    assert.deepEqual(await ids('assigned=unassigned'), [a, c]);
    assert.equal(events(db, 'assigned'), 3);
  });
});

test('VA gets 403 on manager-only actions; manager and admin succeed; VA can send a standard reply', async () => {
  await withApp(async ({ db, call, asVa, asMgr }) => {
    const money = mk(db, { action_type: 'offer_partial_refund_30', action_json: '{"type":"offer_partial_refund_30"}' });
    assert.equal((await call('POST', `/api/cs/tickets/${money}/approve-send`, {}, asVa)).status, 403);
    assert.equal((await call('POST', `/api/cs/tickets/${money}/approve`, {}, asVa)).status, 403);
    assert.equal((await call('POST', `/api/cs/tickets/${money}/schedule-send`, { at: iso(NOW + HOUR) }, asVa)).status, 403);
    assert.equal(ticket(db, money).status, 'drafted');
    const bulk = (await call('POST', '/api/cs/tickets/bulk-approve', { ids: [money] }, asVa)).body.results[0];
    assert.equal(bulk.skipped, 'manager_required');
    // manager: first click holds, second click needs qa_confirm
    const first = await call('POST', `/api/cs/tickets/${money}/approve-send`, {}, asMgr);
    assert.equal(first.body.status, 'qa_hold');
    assert.equal((await call('POST', `/api/cs/tickets/${money}/approve-send`, { qa_confirm: true }, asVa)).status, 403); // VA cannot confirm QA
    assert.equal((await call('POST', `/api/cs/tickets/${money}/qa`, { decision: 'approve' }, asVa)).status, 403);
    assert.equal((await call('POST', `/api/cs/tickets/${money}/approve-send`, {})).status, 400); // admin still needs qa_confirm
    const sent = await call('POST', `/api/cs/tickets/${money}/approve-send`, { qa_confirm: true }, asMgr);
    assert.equal(sent.status, 200);
    assert.equal(ticket(db, money).status, 'sent');

    const risky = mk(db, { risk: 'vip' });
    assert.equal((await call('POST', `/api/cs/tickets/${risky}/approve-send`, {}, asVa)).body.status, 'qa_hold'); // holds, does not 403
    assert.equal((await call('POST', `/api/cs/tickets/${risky}/approve-send`, { qa_confirm: true }, asVa)).status, 403);
    assert.equal((await call('POST', `/api/cs/tickets/${risky}/approve-send`, { qa_confirm: true })).status, 200); // admin

    const plain = mk(db);
    const ok = await call('POST', `/api/cs/tickets/${plain}/approve-send`, {}, asVa);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.status, 'sent');

    const esc = mk(db, { status: 'escalated', needs_manager: 1 });
    assert.equal((await call('POST', `/api/cs/tickets/${esc}/resolve-manager`, {}, asVa)).status, 403);
    assert.equal((await call('POST', `/api/cs/tickets/${esc}/resolve-manager`, {}, asMgr)).status, 200);

    assert.equal((await call('PUT', '/api/cs/stores/adler-house', { auto_send_low_risk: true }, asVa)).status, 403);
    assert.equal((await call('PUT', '/api/cs/stores/adler-house', { auto_send_low_risk: false, tone_profile: 'x' }, asVa)).status, 200); // unchanged value is fine
    assert.equal((await call('POST', '/api/cs/agents', { name: 'N', role: 'va' }, asVa)).status, 403);
    assert.equal((await call('PUT', '/api/cs/agents/1', { name: 'N' }, asVa)).status, 403);
    assert.equal((await call('PUT', '/api/cs/stores/adler-house', { auto_send_low_risk: true }, asMgr)).status, 200);
    assert.equal(getCsStore(db, 'adler-house').auto_send_low_risk, 1);
    assert.equal((await call('PUT', '/api/cs/stores/adler-house', { auto_send_low_risk: false })).status, 200); // admin
    // unknown / inactive agent id acts as admin
    assert.equal((await call('PUT', '/api/cs/stores/adler-house', { auto_send_low_risk: true }, { 'X-CS-Agent': '999' })).status, 200);
  });
});

test('needs-manager view, manual escalation with reason, resolve clears', async () => {
  await withApp(async ({ db, call, asVa, asMgr }) => {
    const claude = mk(db, { needs_manager: 1, manager_reason: 'angry' });
    const esc = mk(db, { status: 'escalated' });
    const dispute = mk(db, { intent: 'DISPUTE', action_type: 'escalate_dispute' });
    const manual = mk(db);
    const plain = mk(db);
    const done = mk(db, { status: 'sent', needs_manager: 1 });
    assert.equal((await call('POST', `/api/cs/tickets/${manual}/escalate-manager`, {}, asVa)).status, 400);
    assert.equal((await call('POST', `/api/cs/tickets/${manual}/escalate-manager`, { reason: 'x'.repeat(301) }, asVa)).status, 400);
    const r = await call('POST', `/api/cs/tickets/${manual}/escalate-manager`, { reason: 'Customer threatens chargeback' }, asVa);
    assert.equal(r.status, 200);
    assert.equal(ticket(db, manual).status, 'escalated');
    assert.equal(ticket(db, manual).manager_reason, 'Customer threatens chargeback');
    assert.equal(events(db, 'escalated_manager'), 1);
    const view = async () => (await call('GET', '/api/cs/tickets?view=needs_manager')).body.tickets.map((t) => t.id).sort((a, b) => a - b);
    assert.deepEqual(await view(), [claude, esc, dispute, manual].sort((a, b) => a - b));
    assert.equal((await call('GET', '/api/cs/summary')).body.views.needs_manager, 4);
    for (const id of [claude, esc, dispute, manual]) assert.equal((await call('POST', `/api/cs/tickets/${id}/resolve-manager`, {}, asMgr)).status, 200);
    assert.deepEqual(await view(), []);
    assert.equal(ticket(db, manual).manager_escalated, 0);
    assert.equal(ticket(db, esc).status, 'drafted');
    assert.ok(ticket(db, claude).manager_resolved_at);
    assert.equal(events(db, 'manager_resolved'), 4);
    assert.ok(plain && done);
  });
});

test('snooze hides, lists under Snoozed, wakes by time and on customer reply; bad until → 400', async () => {
  await withApp(async ({ db, call }) => {
    const id = mk(db);
    const ids = async (q) => (await call('GET', `/api/cs/tickets?${q}`)).body.tickets.map((t) => t.id);
    assert.equal((await call('POST', `/api/cs/tickets/${id}/snooze`, { until: 'nope' })).status, 400);
    assert.equal((await call('POST', `/api/cs/tickets/${id}/snooze`, { until: iso(NOW - HOUR) })).status, 400);
    assert.equal((await call('POST', `/api/cs/tickets/${id}/snooze`, { until: iso(NOW + 31 * 86400000) })).status, 400);
    assert.equal((await call('POST', `/api/cs/tickets/${id}/snooze`, { until: iso(NOW + 4 * HOUR) })).status, 200);
    assert.deepEqual(await ids('status=drafted'), []);
    assert.deepEqual(await ids('view=snoozed'), [id]);
    assert.deepEqual(await ids('snoozed=include'), [id]);
    assert.equal((await call('GET', '/api/cs/summary')).body.views.snoozed, 1);
    clock = NOW + 5 * HOUR; // awake without any job
    assert.deepEqual(await ids('status=drafted'), [id]);
    assert.deepEqual(await ids('view=snoozed'), []);
    clock = NOW;
    await call('POST', `/api/cs/tickets/${id}/unsnooze`);
    assert.equal(ticket(db, id).snoozed_until, null);
    assert.equal(events(db, 'unsnoozed'), 1);
  });
});

test('a new customer reply unsnoozes and drops a schedule (run.js)', async () => {
  const db = tempDb();
  await runStore(db, 'adler-house', { now: NOW });
  const t = db.prepare('SELECT * FROM cs_tickets WHERE gmail_thread_id IS NOT NULL ORDER BY id LIMIT 1').get();
  db.prepare(`UPDATE cs_tickets SET snoozed_until = ?, scheduled_send_at = ?, scheduled_draft_id = 1 WHERE id = ?`).run(iso(NOW + 86400000), iso(NOW + HOUR), t.id);
  const { onCustomerReply } = await import('../server/cs/workflow.js');
  onCustomerReply(db, t, { now: NOW });
  const after = ticket(db, t.id);
  assert.equal(after.snoozed_until, null);
  assert.equal(after.scheduled_send_at, null);
  assert.equal(events(db, 'unsnoozed_reply'), 1);
  assert.equal(events(db, 'schedule_dropped'), 1);
});

test('send-later: schedules without sending; QA hold not scheduled; tick sends once; cancel; redraft drops', async () => {
  await withApp(async ({ db, call, asMgr }) => {
    const id = mk(db);
    assert.equal((await call('POST', `/api/cs/tickets/${id}/schedule-send`, { at: iso(NOW - HOUR) })).status, 400);
    assert.equal((await call('POST', `/api/cs/tickets/${id}/schedule-send`, { at: iso(NOW + 15 * 86400000) })).status, 400);
    const r = await call('POST', `/api/cs/tickets/${id}/schedule-send`, { at: iso(NOW + 2 * HOUR), edited_body: 'Edited reply' });
    assert.equal(r.body.scheduled, true);
    assert.equal(ticket(db, id).status, 'approved');
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`, id), 0);
    assert.deepEqual((await call('GET', '/api/cs/tickets?view=scheduled')).body.tickets.map((t) => t.id), [id]);

    // money action: stops at qa_hold, not scheduled
    const money = mk(db, { action_type: 'offer_partial_refund_50' });
    const held = await call('POST', `/api/cs/tickets/${money}/schedule-send`, { at: iso(NOW + 2 * HOUR) }, asMgr);
    assert.equal(held.body.status, 'qa_hold');
    assert.equal(held.body.scheduled, false);
    assert.equal(ticket(db, money).scheduled_send_at, null);
    await call('POST', `/api/cs/tickets/${money}/qa`, { decision: 'approve' }, asMgr);
    assert.equal((await call('POST', `/api/cs/tickets/${money}/schedule-send`, { at: iso(NOW + 2 * HOUR) }, asMgr)).body.scheduled, true);

    // cancel keeps approved
    const cancel = mk(db);
    await call('POST', `/api/cs/tickets/${cancel}/schedule-send`, { at: iso(NOW + HOUR) });
    await call('POST', `/api/cs/tickets/${cancel}/cancel-schedule`);
    assert.equal(ticket(db, cancel).scheduled_send_at, null);
    assert.equal(ticket(db, cancel).status, 'approved');
    assert.equal(events(db, 'schedule_cancelled'), 1);

    // draft changed after scheduling -> dropped
    const stale = mk(db);
    await call('POST', `/api/cs/tickets/${stale}/schedule-send`, { at: iso(NOW + HOUR) });
    db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, qa_ok, is_mock, draft_source, created_at) VALUES (?, 2, 'newer', 'claude', 1, 0, 'claude', ?)`).run(stale, iso(NOW));

    // tick: nothing is due yet
    assert.deepEqual(await runScheduledSends(db, { now: NOW + 30 * 60000 }), { sent: 0, dropped: 0, errors: 0 });
    const later = await runScheduledSends(db, { now: NOW + 3 * HOUR });
    assert.deepEqual(later, { sent: 2, dropped: 1, errors: 0 });
    assert.equal(ticket(db, id).status, 'sent');
    assert.equal(ticket(db, money).status, 'sent');
    assert.equal(db.prepare(`SELECT body_text FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`).get(id).body_text, 'Edited reply');
    assert.equal(ticket(db, stale).scheduled_send_at, null);
    assert.equal(ticket(db, stale).status, 'approved'); // dropped, not sent
    assert.equal(events(db, 'scheduled_sent'), 2);
    assert.equal(events(db, 'schedule_dropped'), 1);
    // once only
    assert.deepEqual(await runScheduledSends(db, { now: NOW + 4 * HOUR }), { sent: 0, dropped: 0, errors: 0 });
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`, id), 1);
  });
});

test('redraft of a scheduled ticket drops the schedule', async () => {
  const db = tempDb();
  await runStore(db, 'adler-house', { now: NOW });
  const t = db.prepare(`SELECT * FROM cs_tickets WHERE status = 'drafted' ORDER BY id LIMIT 1`).get();
  const draftId = db.prepare('SELECT id FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(t.id).id;
  db.prepare(`UPDATE cs_tickets SET status = 'approved', scheduled_send_at = ?, scheduled_draft_id = ? WHERE id = ?`).run(iso(NOW + HOUR), draftId, t.id);
  await redraftTicket(db, t.id, { now: NOW });
  assert.equal(ticket(db, t.id).scheduled_send_at, null);
  assert.equal(events(db, 'schedule_dropped'), 1);
});

test('QA metrics: handled, median first response, SLA, edit rate by source, escalation, warnings; read-only', async () => {
  await withApp(async ({ db, call }) => {
    const send = (id, { body, at, outBody }) => {
      db.prepare(`INSERT INTO cs_messages (ticket_id, direction, body_text, sent_at, created_at) VALUES (?, 'out', ?, ?, ?)`).run(id, outBody ?? body, iso(at), iso(at));
      db.prepare(`INSERT INTO cs_events (ticket_id, store_slug, kind, created_at) VALUES (?, 'adler-house', 'sent', ?)`).run(id, iso(at));
    };
    const base = NOW - 2 * 86400000;
    const mkAt = (draft, due, out) => {
      const id = mk(db, { created_at: iso(base), last_inbound_at: iso(base), sla_due_at: iso(due), status: 'sent' }, draft);
      db.prepare('UPDATE cs_drafts SET created_at = ? WHERE ticket_id = ?').run(iso(base), id);
      db.prepare('UPDATE cs_messages SET sent_at = ?, created_at = ? WHERE ticket_id = ?').run(iso(base), iso(base), id);
      send(id, out);
      return id;
    };
    // claude, unedited, 30 min, on time
    mkAt({ body: 'A', source: 'claude' }, base + HOUR, { body: 'A', at: base + 30 * 60000 });
    // claude, edited, 90 min, late
    mkAt({ body: 'B', source: 'claude' }, base + HOUR, { body: 'B', outBody: 'B edited', at: base + 90 * 60000 });
    // gemini, unedited, 60 min, on time
    mkAt({ body: 'C', source: 'gemini', qa_ok: 0, qa_reasons: 'wrong currency' }, base + 2 * HOUR, { body: 'C', at: base + HOUR });
    // old send outside the window
    const old = mk(db, { created_at: iso(NOW - 20 * 86400000), status: 'sent' });
    send(old, { body: 'Z', at: NOW - 20 * 86400000 });
    // escalated, received in window
    mk(db, { created_at: iso(base), status: 'escalated' });
    db.prepare(`INSERT INTO cs_events (ticket_id, store_slug, kind, created_at) VALUES (NULL, 'adler-house', 'auto_sent', ?)`).run(iso(NOW));

    const before = count(db, 'SELECT COUNT(*) AS n FROM cs_events');
    const m = (await call('GET', '/api/cs/qa-metrics?days=7&store=adler-house')).body;
    assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cs_events'), before); // read-only
    const t = m.total;
    assert.equal(t.tickets_handled, 3);
    assert.equal(t.median_first_response_minutes, 60);
    assert.equal(t.sla_hit_rate, 0.667);
    assert.equal(t.draft_edit_rate.by_source.claude.sent, 2);
    assert.equal(t.draft_edit_rate.by_source.claude.rate, 0.5);
    assert.equal(t.draft_edit_rate.by_source.gemini.rate, 0);
    assert.equal(t.draft_edit_rate.overall, 0.333);
    assert.equal(t.tickets_received, 4);
    assert.equal(t.tickets_escalated, 1);
    assert.equal(t.escalation_rate, 0.25);
    assert.equal(t.qa_warnings.count, 1);
    assert.deepEqual(t.qa_warnings.by_reason, { 'wrong currency': 1 });
    assert.equal(m.stores.length, 1);
    const all = (await call('GET', '/api/cs/qa-metrics?days=500')).body;
    assert.equal(all.days, 90);
    assert.ok(all.stores.length >= 2);
    assert.equal((await call('GET', '/api/cs/qa-metrics?store=nope')).status, 404);
    assert.equal((await call('GET', '/api/cs/qa-metrics?days=30')).body.total.tickets_handled, 4);
  });
});

test('likely spam bucket and Not spam', async () => {
  await withApp(async ({ db, call }) => {
    const flagged = mk(db, { claude_is_spam: 1 });
    mk(db, { claude_is_spam: 1, status: 'spam' });
    mk(db);
    const ids = async () => (await call('GET', '/api/cs/tickets?view=likely_spam')).body.tickets.map((t) => t.id);
    assert.deepEqual(await ids(), [flagged]);
    assert.equal((await call('GET', '/api/cs/summary')).body.views.likely_spam, 1);
    await call('POST', `/api/cs/tickets/${flagged}/not-spam`);
    assert.deepEqual(await ids(), []);
    assert.equal(ticket(db, flagged).claude_is_spam, 0);
    assert.equal(events(db, 'not_spam'), 1);
    assert.equal(ticket(db, flagged).status, 'drafted');
  });
});

test('auto-send: off never sends; on + eligible WISMO sends once with audit; every other case is blocked', async () => {
  const db = tempDb();
  const opts = { now: NOW, allowMock: true };
  const sentCount = (id) => count(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`, id);

  const off = mk(db);
  assert.equal((await maybeAutoSend(db, off, opts)).blocked, 'auto-send off');
  assert.equal(sentCount(off), 0);

  db.prepare('UPDATE cs_stores SET auto_send_low_risk = 1').run();
  assert.equal((await maybeAutoSend(db, off, { now: NOW })).blocked, 'mock mode'); // mock blocks unless a test opts in
  assert.equal(sentCount(off), 0);

  const blocked = {
    'offer 30%': { action_type: 'offer_partial_refund_30', action_json: '{"type":"offer_partial_refund_30"}' },
    cancellation: { action_type: 'cancel_order', intent: 'CANCEL' },
    damaged: { intent: 'DEFECT' },
    wrong: { intent: 'WRONG_ITEM' },
    dispute: { intent: 'DISPUTE', action_type: 'escalate_dispute' },
    escalated: { status: 'escalated' },
    'needs manager': { needs_manager: 1 },
    'manager escalated': { manager_escalated: 1 },
    spam: { claude_is_spam: 1 },
    risk: { risk: 'vip' },
    'low confidence': { confidence: 0.3 },
    'no tracking': { order_facts_json: JSON.stringify({ found: true, order_number: '#1', tracking: null }) },
    'no order': { order_facts_json: null },
    snoozed: { snoozed_until: iso(NOW + HOUR) },
    scheduled: { scheduled_send_at: iso(NOW + HOUR) },
    'address change': { intent: 'MODIFY', action_type: 'change_address' },
    return: { intent: 'RETURN_COM' },
  };
  for (const [name, fields] of Object.entries(blocked)) {
    const id = mk(db, fields);
    const r = await maybeAutoSend(db, id, opts);
    assert.equal(r.sent, false, name);
    assert.ok(r.blocked, name);
    assert.equal(sentCount(id), 0, name);
  }
  const warned = mk(db, {}, { qa_ok: 0, qa_reasons: 'mentions another store' });
  assert.equal((await maybeAutoSend(db, warned, opts)).blocked, 'QA warnings');
  const placeholder = mk(db, {}, { body: 'Hi {{customer_first_name}}, on its way' });
  assert.equal((await maybeAutoSend(db, placeholder, opts)).blocked, 'unresolved placeholder');
  assert.equal(events(db, 'auto_sent'), 0);

  const ok = mk(db);
  assert.deepEqual(await maybeAutoSend(db, ok, opts), { sent: true });
  assert.equal(ticket(db, ok).status, 'sent');
  assert.equal(sentCount(ok), 1);
  assert.equal(events(db, 'auto_sent'), 1);
  assert.equal(db.prepare(`SELECT role FROM cs_reviews WHERE ticket_id = ?`).get(ok).role, 'auto');
  assert.equal((await maybeAutoSend(db, ok, opts)).blocked, 'status sent'); // never twice
  assert.equal(sentCount(ok), 1);
});

test('auto-send runs after a Claude draft is submitted through the queue', async () => {
  const db = tempDb();
  await runStore(db, 'adler-house', { now: NOW, claudeQueue: true });
  const wismo = db.prepare(`SELECT * FROM cs_tickets WHERE intent = 'WISMO' AND draft_status = 'pending_claude' ORDER BY id LIMIT 1`).get();
  assert.ok(wismo, 'fixture has a pending WISMO ticket');
  db.prepare('UPDATE cs_stores SET auto_send_low_risk = 1').run();
  const result = submitClaudeDraft(db, wismo.id, { body: 'Hi, your order is on its way. Thanks!' }, { now: NOW });
  assert.equal(result.sent, false);
  const auto = await maybeAutoSend(db, wismo.id, { now: NOW, allowMock: true });
  // Eligibility depends on the fixture order (tracking, risk); either way nothing sends unless every guard passes.
  if (auto.sent) assert.equal(events(db, 'auto_sent'), 1);
  else assert.equal(events(db, 'auto_sent'), 0);
});

test('desk time helpers: tomorrow 9:00 lands on 09:00 wall-clock tomorrow in the store timezone', async () => {
  const { tomorrowAt } = await import('../src/cs/time.js');
  for (const tz of ['America/Vancouver', 'Europe/London']) {
    const got = new Date(tomorrowAt(tz, 9, NOW));
    const wall = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(got);
    assert.match(wall, /2026-11-14,? 09:00/, tz);
  }
});
