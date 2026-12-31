// R99: two-column CS desk. Mocks only: fake Gmail adapter, fake Shopify money client,
// injected model. No Gmail, Shopify, model or WhatsApp call ever leaves the box.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import express from 'express';
import { openDatabase as openDb } from '../server/db.js';
// These tests cover the refund ladder itself, so v7 push-back-first is off here (see r115).
const openDatabase = (opts) => { const d = openDb(opts); d.prepare('UPDATE cs_stores SET pushback_first = 0').run(); return d; };
import { listPendingForClaude, runClaudeFallback, submitClaudeDraft } from '../server/cs/claudeQueue.js';
import { buildSupplierMessage, deskHealth, edgeFlags, listDeskTickets, safety, waiting, whatsappLink } from '../server/cs/desk.js';
import { computeDeskMetrics } from '../server/cs/deskMetrics.js';
import { listChanges, listPlaybookRules, playbookText, pollMinutes, undoChange, updateSettings, upsertPlaybookRule } from '../server/cs/deskSettings.js';
import { csDeskToolDefs } from '../server/cs/mcpDesk.js';
import { noteOfferReply } from '../server/cs/refunds.js';
import { keepSignOff } from '../server/cs/revise.js';
import { mountCs } from '../server/cs/routes.js';
import { runMailbox, runStore } from '../server/cs/run.js';
import { shouldPoll } from '../server/cs/schedule.js';
import { getCsStore } from '../server/cs/schema.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-11-13T12:00:00Z');
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
mock.timers.enable({ apis: ['Date'], now: NOW });

// Any outbound fetch other than our own test server is a failure.
const realFetch = globalThis.fetch;
const outbound = [];
globalThis.fetch = (url, init) => {
  if (!String(url).startsWith('http://127.0.0.1')) outbound.push(String(url));
  return realFetch(url, init);
};
test.after(() => { globalThis.fetch = realFetch; });

const tempDb = () => openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r99-')) });
const n = (db, sql, ...args) => db.prepare(sql).get(...args).n;
const byThread = (db, id) => db.prepare('SELECT * FROM cs_tickets WHERE gmail_thread_id = ?').get(id);
const latest = (db, id) => db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(id);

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
    return { status: response.status, body: await response.json() };
  };
  return { server, call };
}

// A tiny Gmail stand-in: threads is { threadId: [messages] }.
function fakeGmail(threads) {
  return {
    async listThreads() { return Object.keys(threads).map((id) => ({ id })); },
    async getThread(id) { return threads[id] ? { id, messages: threads[id] } : null; },
    async send() { throw new Error('fake gmail never sends'); },
  };
}
const msg = (id, threadId, body, date, from = 'Jo Buyer <jo@example.com>') => ({
  id, threadId, from, to: 'support@adlerhouse.co', subject: 'Where is my order #1042?', date,
  headers: { To: 'support@adlerhouse.co', 'Message-ID': `<${id}@x>` }, labelIds: [], bodyText: body,
});

// ------------------------------------------------------------ 1. Open view
test('open view: waiting tickets only, oldest first, store filter; send/close/spam/snooze remove; a reply brings it back', async () => {
  const db = await seeded();
  const { server, call } = await serve(db);
  try {
    const open = (await call('GET', '/api/cs/desk/tickets')).body;
    assert.ok(open.tickets.length >= 5);
    assert.ok(open.tickets.every((t) => !['sent', 'closed', 'spam'].includes(t.status)));
    const times = open.tickets.map((t) => t.last_inbound_at);
    assert.deepEqual(times, [...times].sort(), 'oldest first');
    assert.equal(open.counts.open, open.total);
    assert.ok(open.tickets.every((t) => t.wait && typeof t.wait.label === 'string' && t.dot));
    const bay = (await call('GET', '/api/cs/desk/tickets?store=adler-bay')).body.tickets;
    assert.ok(bay.length >= 1 && bay.length < open.tickets.length);
    assert.ok(bay.every((t) => t.store_slug === 'adler-bay'));

    const ids = (thread) => byThread(db, thread).id;
    const inOpen = async (id) => (await call('GET', '/api/cs/desk/tickets')).body.tickets.some((t) => t.id === id);
    const wismo = ids('thr-wismo-1');
    assert.equal((await call('POST', `/api/cs/tickets/${wismo}/approve-send`, {})).body.status, 'sent');
    assert.equal(await inOpen(wismo), false);
    const processing = ids('thr-processing-1');
    await call('POST', `/api/cs/tickets/${processing}/close`, {});
    assert.equal(await inOpen(processing), false);
    const currency = ids('thr-currency-1');
    await call('POST', `/api/cs/tickets/${currency}/spam`, {});
    assert.equal(await inOpen(currency), false);
    const label = ids('thr-sizelabel-1');
    await call('POST', `/api/cs/tickets/${label}/snooze`, { until: new Date(NOW + DAY).toISOString() });
    assert.equal(await inOpen(label), false);
    assert.ok((await call('GET', '/api/cs/desk/tickets?view=snoozed')).body.tickets.some((t) => t.id === label));
    assert.ok((await call('GET', '/api/cs/desk/tickets?view=closed')).body.tickets.some((t) => t.id === processing));
  } finally {
    server.close();
  }

  // A customer reply on a sent ticket brings it back into Open.
  const db2 = tempDb();
  const thread = [msg('m1', 't1', 'Where is my order?', '2026-11-12T10:00:00Z')];
  const gmail = fakeGmail({ t1: thread });
  const lookup = async () => ({ found: false });
  await runMailbox(db2, 'adler-house', { now: NOW, gmail, lookup });
  const t = byThread(db2, 't1');
  db2.prepare(`UPDATE cs_tickets SET status = 'sent' WHERE id = ?`).run(t.id);
  assert.equal(listDeskTickets(db2, { now: NOW }).tickets.length, 0);
  thread.push(msg('m2', 't1', 'Any news? Still nothing.', '2026-11-13T09:00:00Z'));
  await runMailbox(db2, 'adler-house', { now: NOW, gmail, lookup });
  const back = listDeskTickets(db2, { now: NOW }).tickets;
  assert.equal(back.length, 1);
  assert.equal(back[0].id, t.id);
});

// ------------------------------------------------------------ 2. Waiting + SLA
test('waiting time and SLA-late flag', () => {
  const w = waiting({ status: 'drafted', last_inbound_at: new Date(NOW - 25 * HOUR).toISOString() }, 24, NOW);
  assert.equal(w.minutes, 25 * 60);
  assert.equal(w.late, true);
  assert.equal(w.label, '25h');
  const fresh = waiting({ status: 'drafted', last_inbound_at: new Date(NOW - 30 * MIN).toISOString() }, 24, NOW);
  assert.equal(fresh.late, false);
  assert.equal(fresh.label, '30m');
  assert.equal(waiting({ status: 'drafted', last_inbound_at: new Date(NOW - 3 * DAY).toISOString() }, 48, NOW).label, '3d');
  assert.equal(waiting({ status: 'sent', last_inbound_at: new Date(NOW - 3 * DAY).toISOString() }, 24, NOW).late, false);
});

// ------------------------------------------------------------ 3. Banner
test('banner says why the desk is empty: no OAuth keys, not connected, last check failed', async () => {
  const db = tempDb();
  assert.equal(deskHealth(db, { now: NOW, clientConfigured: false }).banner.text, "Gmail connection isn't set up on the server yet.");
  assert.equal(deskHealth(db, { now: NOW, clientConfigured: true }).banner.text, "Gmail isn't connected, so no emails are coming in.");
  db.prepare(`INSERT INTO cs_gmail_accounts (store_slug, email, refresh_token_enc, connected_at) VALUES ('adler-house', 'support@adlerhouse.co', 'enc', ?)`).run(new Date(NOW).toISOString());
  const broken = { async listThreads() { throw new Error('invalid_grant: token revoked'); }, async getThread() { return null; } };
  const result = await runMailbox(db, 'adler-house', { now: NOW, gmail: broken, lookup: async () => ({ found: false }) });
  assert.equal(result.status, 'error'); // recovers: returns, never throws
  const health = deskHealth(db, { now: NOW, clientConfigured: true });
  assert.equal(health.banner.text, 'The last inbox check failed.');
  assert.match(health.banner.reason, /invalid_grant/);
  assert.equal(health.mailboxes[0].connected, true);
  await runMailbox(db, 'adler-house', { now: NOW, gmail: fakeGmail({}), lookup: async () => ({ found: false }) });
  const ok = deskHealth(db, { now: NOW, clientConfigured: true });
  assert.equal(ok.banner, null);
  assert.ok(ok.last_ok_at);
  assert.equal(ok.poll_minutes, 15);
});

// ------------------------------------------------------------ 4 + 5. Revise
test('revise via API: new version, keeps sign-off, undo restores, history kept, approved replies reopen', async () => {
  const db = await seeded();
  const prompts = [];
  const reviseModel = async ({ system, user }) => { prompts.push({ system, user }); return 'Hi Priya,\n\nSo sorry about this. You can keep it with a 30% refund ($27.00).'; };
  const { server, call } = await serve(db, { reviseModel });
  try {
    updateSettings(db, { drafting_source: 'api' });
    const t = byThread(db, 'thr-return-1');
    const before = latest(db, t.id);
    const out = await call('POST', `/api/cs/tickets/${t.id}/revise`, { instruction: 'say sorry first' });
    assert.equal(out.status, 200);
    assert.equal(out.body.queued, false);
    const after = latest(db, t.id);
    assert.equal(after.version, before.version + 1);
    assert.match(after.body, /So sorry/);
    const agent = getCsStore(db, 'adler-house').agent_name;
    assert.ok(after.body.trim().split('\n').slice(-3).join('\n').includes(agent), 'sign-off kept');
    assert.match(prompts[0].user, /say sorry first/);
    assert.match(prompts[0].user, /CURRENT DRAFT/);

    // Follow-up builds on the last version and carries the history.
    await call('POST', `/api/cs/tickets/${t.id}/revise`, { instruction: 'shorter' });
    assert.match(prompts[1].user, /EARLIER INSTRUCTIONS[\s\S]*say sorry first/);
    const revisions = (await call('GET', `/api/cs/desk/tickets/${t.id}`)).body.revisions;
    assert.deepEqual(revisions.map((r) => r.instruction), ['say sorry first', 'shorter']);

    const v3 = latest(db, t.id);
    const undo = await call('POST', `/api/cs/tickets/${t.id}/undo-revision`, {});
    assert.equal(undo.status, 200);
    assert.equal(latest(db, t.id).body, after.body, 'undo brings back the version before the last revision');
    assert.equal(latest(db, t.id).version, v3.version + 1);
    assert.equal((await call('POST', `/api/cs/tickets/${t.id}/undo-revision`, {})).status, 409);

    // The VA's own edit becomes a version first; an approved reply goes back to drafted.
    db.prepare(`UPDATE cs_tickets SET status = 'approved' WHERE id = ?`).run(t.id);
    await call('POST', `/api/cs/tickets/${t.id}/revise`, { instruction: 'warmer', current_body: 'Hi Priya, my own words.\n\nWarm regards,\nX' });
    const human = db.prepare(`SELECT * FROM cs_drafts WHERE ticket_id = ? AND draft_source = 'human'`).get(t.id);
    assert.ok(human);
    assert.match(prompts[2].user, /my own words/);
    assert.equal(byThread(db, 'thr-return-1').status, 'drafted');
    assert.equal(n(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE ticket_id = ? AND direction = 'out'`, t.id), 0, 'never sends');
  } finally {
    server.close();
  }
  assert.equal(keepSignOff('New text.', 'Old.\n\nWarm regards,\nClara | Adler House Customer Support', { agent_name: 'Clara' }), 'New text.\n\nWarm regards,\nClara | Adler House Customer Support');
});

test('revise drafting source: Claude queues with the instruction, submit replaces the draft, fallback applies it; auto uses the API when Claude is idle', async () => {
  // This case is the session-only setup (no API writer), so hide any writer keys from the environment.
  const writerEnv = ['VERTEX_SERVICE_ACCOUNT_JSON', 'GOOGLE_APPLICATION_CREDENTIALS_JSON', 'VERTEX_API_KEY', 'VERTEX_PROJECT', 'VERTEX_PROJECT_ID', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'ANTHROPIC_API_KEY'];
  const savedEnv = Object.fromEntries(writerEnv.map((k) => [k, process.env[k]]));
  for (const k of writerEnv) delete process.env[k];
  try {
  const db = await seeded();
  updateSettings(db, { drafting_source: 'claude' });
  const { server, call } = await serve(db);
  try {
    const t = byThread(db, 'thr-label-1');
    const before = latest(db, t.id);
    const out = await call('POST', `/api/cs/tickets/${t.id}/revise`, { instruction: 'offer 40% and mention customs' });
    assert.equal(out.body.queued, true);
    const row = byThread(db, 'thr-label-1');
    assert.equal(row.draft_status, 'pending_claude');
    assert.equal(row.claude_request, 'revise');
    const pending = listPendingForClaude(db, { now: NOW });
    const item = pending.tickets.find((x) => x.ticket_id === t.id);
    assert.equal(item.revise.instruction, 'offer 40% and mention customs');
    assert.equal(item.current_draft.body, before.body);
    submitClaudeDraft(db, t.id, { body: 'Hi,\n\nWe can offer 40% back. Customs fees are set by your country.\n\nClara\n*Adler House Customer Support*' }, { now: NOW });
    assert.equal(latest(db, t.id).draft_source, 'claude');
    const rev = db.prepare('SELECT * FROM cs_revisions WHERE ticket_id = ?').get(t.id);
    assert.equal(rev.status, 'done');
    assert.equal(rev.to_draft_id, latest(db, t.id).id);

    // Claude did not answer in time: the API applies the same instruction.
    const t2 = byThread(db, 'thr-sizelabel-1');
    await call('POST', `/api/cs/tickets/${t2.id}/revise`, { instruction: 'friendlier' });
    assert.equal((await runClaudeFallback(db, { now: NOW + 5 * MIN })).drafted, 0);
    await runClaudeFallback(db, { now: NOW + 31 * MIN });
    assert.match(latest(db, t2.id).body, /Mock revision: friendlier/);
    assert.equal(db.prepare('SELECT status FROM cs_revisions WHERE ticket_id = ?').get(t2.id).status, 'done');
  } finally {
    server.close();
  }

  const fresh = await seeded();
  updateSettings(fresh, { drafting_source: 'auto' });
  const app = await serve(fresh);
  try {
    const t = byThread(fresh, 'thr-wismo-1');
    const out = await app.call('POST', `/api/cs/tickets/${t.id}/revise`, { instruction: 'add the tracking link' });
    assert.equal(out.body.queued, false, 'no Claude session active, so the API writes it now');
    assert.match(latest(fresh, t.id).body, /Mock revision/);
  } finally {
    app.server.close();
  }
  } finally {
    for (const k of writerEnv) if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
});

test('non-English draft revision refreshes the English back-translation', async () => {
  const db = tempDb();
  db.prepare(`UPDATE cs_stores SET locale = 'de-DE' WHERE store_slug = 'adler-bay'`).run();
  await runStore(db, 'adler-house', { now: NOW });
  const t = byThread(db, 'thr-ukreturn-1');
  assert.ok(t);
  db.prepare(`UPDATE cs_drafts SET draft_translation_en = 'old english' WHERE ticket_id = ?`).run(t.id);
  const reviseModel = async () => '{"body": "Hallo,\\n\\nEs tut uns leid.", "draft_translation_en": "Hello, we are sorry."}';
  const { server, call } = await serve(db, { reviseModel });
  try {
    await call('POST', `/api/cs/tickets/${t.id}/revise`, { instruction: 'apologise', source: 'api' });
    const draft = latest(db, t.id);
    assert.match(draft.body, /Es tut uns leid/);
    assert.equal(draft.draft_translation_en, 'Hello, we are sorry.');
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------ 6. Refunds
test('refund: confirm calls Shopify once and records it; failure changes nothing; duplicate blocked; VA limit enforced; dispute blocked', async () => {
  const db = await seeded();
  const calls = [];
  let failNext = false;
  const money = {
    async refund(args) { calls.push(['refund', args]); if (failNext) { failNext = false; throw new Error('card network down'); } return { id: `gid://shopify/Refund/${calls.length}` }; },
    async cancel(args) { calls.push(['cancel', args]); return { id: 'job-1' }; },
  };
  const { server, call } = await serve(db, { refundClient: () => money });
  try {
    const va = (await call('POST', '/api/cs/agents', { name: 'Vee', role: 'va' })).body.agent;
    const asVa = { 'X-CS-Agent': String(va.id) };
    const t = byThread(db, 'thr-return-1'); // #1031, 89.99, fulfilled
    const desk = (await call('GET', `/api/cs/desk/tickets/${t.id}`)).body;
    const kinds = desk.refund.options.map((o) => `${o.kind}:${o.pct}:${o.amount}`);
    assert.deepEqual(kinds, ['partial:30:27', 'partial:50:45', 'full:100:89.99'], 'no cancel once shipped');

    assert.equal((await call('POST', `/api/cs/tickets/${t.id}/refund`, { kind: 'partial', pct: 30 })).status, 400, 'confirm required');
    assert.equal(calls.length, 0);
    assert.equal((await call('POST', `/api/cs/tickets/${t.id}/refund`, { kind: 'full', confirm: true }, asVa)).status, 403, 'full is manager only');
    assert.equal((await call('POST', `/api/cs/tickets/${t.id}/refund`, { kind: 'partial', pct: 30, confirm: true }, asVa)).status, 403, 'R119: manager only by default');
    db.prepare(`UPDATE cs_stores SET va_refund_max_pct = 30 WHERE store_slug = 'adler-house'`).run();
    assert.equal((await call('POST', `/api/cs/tickets/${t.id}/refund`, { kind: 'partial', pct: 50, confirm: true }, asVa)).status, 403, 'over the VA limit');
    assert.equal(calls.length, 0);

    failNext = true;
    const failed = await call('POST', `/api/cs/tickets/${t.id}/refund`, { kind: 'partial', pct: 30, amount: 27, confirm: true }, asVa);
    assert.equal(failed.status, 502);
    assert.equal(n(db, `SELECT COUNT(*) AS n FROM cs_refunds WHERE ticket_id = ? AND status = 'done'`, t.id), 0);
    assert.equal(n(db, 'SELECT COUNT(*) AS n FROM cs_notes WHERE ticket_id = ?', t.id), 0);

    const okRes = await call('POST', `/api/cs/tickets/${t.id}/refund`, { kind: 'partial', pct: 30, amount: 27, confirm: true }, asVa);
    assert.equal(okRes.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(calls[1][1].amount, 27);
    assert.equal(okRes.body.refund.kind, 'partial');
    assert.equal(okRes.body.refund.amount, 27);
    assert.equal(okRes.body.refund.actor, 'Vee');
    assert.equal(okRes.body.refund.actor_role, 'va');
    assert.match(db.prepare('SELECT body FROM cs_notes WHERE ticket_id = ?').get(t.id).body, /30% refund: \$27\.00 by Vee/);

    assert.equal((await call('POST', `/api/cs/tickets/${t.id}/refund`, { kind: 'partial', pct: 30, confirm: true })).status, 409, 'never twice');
    assert.equal(calls.length, 2);

    const cancelTicket = byThread(db, 'thr-cancel-1'); // unfulfilled
    const cancelOpts = (await call('GET', `/api/cs/desk/tickets/${cancelTicket.id}`)).body.refund.options;
    assert.ok(cancelOpts.some((o) => o.kind === 'cancel'));
    assert.equal((await call('POST', `/api/cs/tickets/${cancelTicket.id}/refund`, { kind: 'cancel', confirm: true }, asVa)).status, 403);
    assert.equal((await call('POST', `/api/cs/tickets/${cancelTicket.id}/refund`, { kind: 'cancel', confirm: true })).status, 200);
    assert.equal(calls[2][0], 'cancel');

    const dispute = byThread(db, 'thr-dispute-1');
    const blocked = (await call('GET', `/api/cs/desk/tickets/${dispute.id}`)).body.refund;
    assert.equal(blocked.options.length, 0);
    assert.match(blocked.blocked, /chargeback/i);
    assert.equal((await call('POST', `/api/cs/tickets/${dispute.id}/refund`, { kind: 'full', confirm: true })).status, 409);
    assert.equal(outbound.length, 0);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------ 7. Offers
test('partial-refund offers: recorded on send, accepted / declined, acceptance rate', async () => {
  const db = await seeded();
  const { server, call } = await serve(db, { refundClient: () => ({ async refund() { return { id: 'r1' }; } }) });
  try {
    const t = byThread(db, 'thr-return-1');
    let res = await call('POST', `/api/cs/tickets/${t.id}/approve-send`, {});
    assert.equal(res.body.status, 'qa_hold');
    res = await call('POST', `/api/cs/tickets/${t.id}/approve-send`, { qa_confirm: true });
    assert.equal(res.body.status, 'sent');
    const offer = db.prepare('SELECT * FROM cs_offers WHERE ticket_id = ?').get(t.id);
    assert.equal(offer.pct, 30);
    assert.equal(offer.status, 'offered');
    assert.equal(noteOfferReply(db, t.id, 'Hmm, let me think about it.'), null);
    assert.equal(noteOfferReply(db, t.id, "Yes please, I'll keep it."), 'accepted');

    const t2 = byThread(db, 'thr-label-1');
    await call('POST', `/api/cs/tickets/${t2.id}/approve-send`, {});
    await call('POST', `/api/cs/tickets/${t2.id}/approve-send`, { qa_confirm: true });
    assert.equal(db.prepare('SELECT status FROM cs_offers WHERE ticket_id = ?').get(t2.id).status, 'offered');
    assert.equal(noteOfferReply(db, t2.id, 'No, I want a full refund.'), 'declined');
    // The VA can override by hand.
    assert.equal((await call('POST', `/api/cs/tickets/${t2.id}/offer-outcome`, { status: 'accepted' })).status, 200);
    assert.equal(db.prepare('SELECT status, outcome_source FROM cs_offers WHERE ticket_id = ?').get(t2.id).outcome_source, 'manual');
    await call('POST', `/api/cs/tickets/${t2.id}/offer-outcome`, { status: 'declined' });
    const m = computeDeskMetrics(db, { days: 7, now: NOW });
    assert.equal(m.partial_offers.offered, 2);
    assert.equal(m.partial_offers.accepted, 1);
    assert.equal(m.partial_offers.declined, 1);
    assert.equal(m.partial_offers.acceptance_rate, 0.5);
  } finally {
    server.close();
  }
});

// ------------------------------------------------------------ 8. Supplier
test('supplier message: format, wa.me only with a number, tracked by hand, never sent', async () => {
  const db = await seeded();
  const { server, call } = await serve(db);
  try {
    const t = byThread(db, 'thr-cancel-1');
    const before = n(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE direction = 'out'`);
    let desk = (await call('GET', `/api/cs/desk/tickets/${t.id}`)).body;
    assert.equal(desk.supplier.reason, 'urgent_cancel');
    for (const line of ['Order #1099 · Adler House', 'Problem: URGENT: cancel this order', 'Please: stop it before it ships.']) assert.ok(desk.supplier.text.includes(line), line);
    assert.ok(!/[\u3400-\u9fff]/.test(desk.supplier.text), 'English only');
    assert.ok(!desk.supplier.text.includes('@'), 'no customer email');
    assert.equal(desk.supplier.whatsapp_url, null);
    await call('PUT', '/api/cs/stores/adler-house', { supplier_whatsapp: '+86 138-0000-1234' });
    desk = (await call('GET', `/api/cs/desk/tickets/${t.id}`)).body;
    assert.ok(desk.supplier.whatsapp_url.startsWith('https://wa.me/8613800001234?text='));
    assert.equal(decodeURIComponent(desk.supplier.whatsapp_url.split('text=')[1]), desk.supplier.text);
    await call('POST', `/api/cs/tickets/${t.id}/supplier`, { sent: true });
    await call('POST', `/api/cs/tickets/${t.id}/supplier`, { replied: true });
    const row = byThread(db, 'thr-cancel-1');
    assert.ok(row.supplier_sent_at && row.supplier_replied_at);
    assert.equal(n(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE direction = 'out'`), before);
    assert.equal(byThread(db, 'thr-wismo-1') && buildSupplierMessage({ ticket: byThread(db, 'thr-wismo-1'), facts: JSON.parse(byThread(db, 'thr-wismo-1').order_facts_json), store: getCsStore(db, 'adler-house'), now: NOW }), null, 'routine WISMO needs no supplier');
  } finally {
    server.close();
  }
  assert.equal(whatsappLink('', 'x'), null);
  assert.equal(whatsappLink('12', 'x'), null);
  assert.equal(outbound.length, 0);
});

// ------------------------------------------------------------ 9. Edge cases
test('edge-case classification and manager flags', () => {
  const store = { vip_order_value: 250, return_window_days: 30, agent_name: 'Clara' };
  const keys = (ticket, facts, text, extra = {}) => edgeFlags({ ticket: { id: 1, ...ticket }, facts, messages: [{ direction: 'in', body_text: text, created_at: new Date(NOW).toISOString(), ...extra.msg }, ...(extra.more || [])], store, now: NOW, otherOpen: extra.otherOpen || 0 });
  const has = (flags, key) => flags.some((f) => f.key === key);
  const mgr = (flags, key) => flags.find((f) => f.key === key)?.manager === true;
  const shipped = { found: true, paid_total: 60, fulfillment_status: 'fulfilled', tracking: { number: 'YT1', shipped_at: new Date(NOW - 25 * DAY).toISOString() } };

  let f = keys({ intent: 'WISMO' }, shipped, 'If this does not arrive I will file a chargeback with my bank.');
  assert.ok(mgr(f, 'chargeback_threat'));
  assert.ok(mgr(f, 'stuck'), 'stuck over 21 days');
  assert.ok(mgr(keys({ intent: 'WISMO' }, { ...shipped, has_open_dispute: true }, 'hello'), 'open_dispute'));
  assert.ok(mgr(keys({ intent: 'OTHER' }, null, 'I am reporting you to the BBB.'), 'legal'));
  assert.ok(has(keys({ intent: 'OTHER' }, null, 'THIS IS COMPLETELY UNACCEPTABLE AND I WANT ANSWERS NOW'), 'angry'));
  assert.ok(mgr(keys({ intent: 'WISMO' }, { ...shipped, paid_total: 400 }, 'hi'), 'vip'));
  // v5: past the return window is a standard kind "no", not a manager case.
  const late = keys({ intent: 'RETURN_COM' }, { ...shipped, delivered_at: new Date(NOW - 45 * DAY).toISOString() }, 'I want to return it');
  assert.ok(has(late, 'outside_window') && !mgr(late, 'outside_window'));
  assert.ok(has(keys({ intent: 'RETURN_COM' }, shipped, 'Please send me a prepaid return label'), 'label_request'));
  assert.ok(has(keys({ intent: 'SIZE' }, shipped, 'Can I exchange for a different size?'), 'exchange'));
  assert.ok(has(keys({ intent: 'DEFECT' }, shipped, 'It arrived broken'), 'fault'));
  assert.ok(has(keys({ intent: 'CUSTOMS' }, shipped, 'held at customs'), 'customs'));
  assert.ok(has(keys({ intent: 'FAILDEL' }, shipped, 'failed delivery'), 'failed_delivery'));
  assert.ok(has(keys({ intent: 'WISMO' }, { ...shipped, delivered_at: new Date(NOW - DAY).toISOString() }, 'It says delivered but I never received it'), 'delivered_not_received'));
  assert.ok(has(keys({ intent: 'CANCEL' }, { found: true, paid_total: 40, fulfillment_status: 'unfulfilled' }, 'please cancel my order'), 'cancel_before_ship'));
  assert.ok(has(keys({ intent: 'CANCEL' }, shipped, 'please cancel my order'), 'cancel_after_ship'));
  assert.ok(has(keys({ intent: 'MODIFY' }, { found: true, fulfillment_status: 'unfulfilled' }, 'wrong address, please change it'), 'address_before_ship'));
  assert.ok(has(keys({ intent: 'WISMO' }, null, 'where is my order'), 'no_order'));
  assert.ok(has(keys({ intent: 'WISMO' }, null, 'orders #10421 and #10422 have not arrived'), 'multiple_orders'));
  assert.ok(has(keys({ intent: 'WISMO' }, shipped, 'hi', { otherOpen: 2 }), 'other_open'));
  assert.ok(has(keys({ intent: 'DEFECT' }, shipped, 'photo attached', { msg: { attachments_json: '[{"filename":"damage.jpg"}]' } }), 'attachments'));
  assert.ok(has(keys({ intent: 'OTHER' }, null, 'I am out of the office until Monday'), 'auto_reply'));
  const replied = keys({ intent: 'WISMO' }, shipped, 'still nothing', { msg: { created_at: new Date(NOW).toISOString() }, more: [] });
  assert.ok(!has(replied, 'replied_after_us'));
  const after = edgeFlags({ ticket: { id: 1, intent: 'WISMO' }, facts: shipped, store, now: NOW, messages: [
    { direction: 'in', body_text: 'where?', created_at: new Date(NOW - 2 * DAY).toISOString() },
    { direction: 'out', body_text: 'on its way', created_at: new Date(NOW - DAY).toISOString() },
    { direction: 'in', body_text: 'still nothing', created_at: new Date(NOW).toISOString() },
  ] });
  assert.ok(has(after, 'replied_after_us'));

  // Safety: manager flags are red, money is amber, a clean draft is green.
  assert.equal(safety({ ticket: {}, draft: { qa_ok: 1 }, flags: f }).level, 'red');
  assert.equal(safety({ ticket: { action_type: 'offer_partial_refund_30' }, draft: { qa_ok: 1 }, flags: [] }).level, 'amber');
  assert.equal(safety({ ticket: { action_type: 'none', risk: 'none' }, draft: { qa_ok: 1, model: 'vertex' }, flags: [] }).level, 'green');
});

// ------------------------------------------------------------ 10. Playbook
test('playbook rules: seeded from the file, read by drafting, store overrides, changes logged and undoable', async () => {
  const db = await seeded();
  const rules = listPlaybookRules(db);
  assert.ok(rules.length >= 5);
  assert.ok(rules.some((r) => /App overrides/.test(r.title)));
  assert.match(playbookText(db), /Multi-Store Customer Support Playbook/);
  assert.equal(listPlaybookRules(db).length, rules.length, 'seeded once');

  const target = rules.find((r) => /Tone/.test(r.title));
  upsertPlaybookRule(db, { id: target.id, body: 'Always sign off warmly. NEVER offer more than 30% on the first reply.' }, { actor: 'Tony' });
  assert.match(playbookText(db), /NEVER offer more than 30%/);
  const payload = listPendingForClaude(db, { now: NOW });
  assert.match(payload.playbook, /NEVER offer more than 30%/, 'the Claude queue reads stored rules');

  // Drafting (API path) reads the stored rules in its system prompt.
  let system = '';
  const { server, call } = await serve(db, { reviseModel: async (args) => { system = args.system; return 'Hi,\n\nOk.'; } });
  try {
    const t = byThread(db, 'thr-wismo-1');
    await call('POST', `/api/cs/tickets/${t.id}/revise`, { instruction: 'shorter', source: 'api' });
    assert.match(system, /NEVER offer more than 30%/);
  } finally {
    server.close();
  }

  // Store override wins only for that store.
  upsertPlaybookRule(db, { id: target.id, store_slug: 'adler-bay', body: 'Adler Bay: British warmth.' });
  assert.match(playbookText(db, 'adler-bay'), /British warmth/);
  assert.doesNotMatch(playbookText(db, 'adler-house'), /British warmth/);

  const log = listChanges(db, { entity: 'rule' });
  const bodyChange = log.find((c) => c.field === 'body' && c.entity_key === String(target.id));
  assert.equal(bodyChange.actor, 'Tony');
  assert.ok(bodyChange.old_value && bodyChange.new_value.includes('NEVER offer'));
  assert.equal(undoChange(db, bodyChange.id).ok, true);
  assert.doesNotMatch(playbookText(db, 'adler-house'), /NEVER offer more than 30%/);
  assert.equal(undoChange(db, bodyChange.id).status, 409);

  // Settings changes are logged and undoable too, including the store PUT route.
  updateSettings(db, { poll_minutes: 60 }, { actor: 'Tony' });
  assert.equal(pollMinutes(db), 60);
  const pollChange = listChanges(db, { entity: 'setting' })[0];
  assert.equal(pollChange.old_value, '15');
  undoChange(db, pollChange.id);
  assert.equal(pollMinutes(db), 15);
  assert.equal(shouldPoll(180, NOW - 179 * MIN, NOW), false);
  assert.equal(shouldPoll(180, NOW - 180 * MIN, NOW), true);
  assert.equal(shouldPoll(0, 0, NOW), false);
});

// ------------------------------------------------------------ 11. MCP
test('MCP desk tools exist, update settings and playbook, and none can send, refund or cancel', async () => {
  const db = await seeded();
  const defs = csDeskToolDefs(db);
  const names = Object.keys(defs);
  for (const name of ['cs_get_settings', 'cs_update_settings', 'cs_get_playbook', 'cs_update_playbook_rule', 'cs_list_changes', 'cs_list_tickets', 'cs_get_ticket', 'cs_revise_draft', 'cs_metrics']) {
    assert.ok(names.includes(name), name);
  }
  // v7: only cs_send_reviewed sends (gated, see r115); nothing refunds or cancels.
  assert.deepEqual(names.filter((name) => /send|refund|cancel|approve/i.test(name)), ['cs_send_reviewed']);
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'server', 'cs', 'mcpDesk.js'), 'utf8');
  assert.ok(!/sendTicket|issueRefund|send\.js|refunds\.js|approve-send/.test(src));
  const review = fs.readFileSync(path.join(import.meta.dirname, '..', 'server', 'cs', 'review.js'), 'utf8');
  assert.ok(!/issueRefund|cancelOrder|orderCancel|refundCreate/.test(review));
  const call = async (name, args) => {
    const out = await defs[name][2](args);
    return { error: out.isError, body: JSON.parse(out.content[0].text) };
  };

  let res = await call('cs_update_settings', { changes: { poll_minutes: 360 } });
  assert.deepEqual(res.body.changed, ['poll_minutes']);
  res = await call('cs_update_settings', { store: 'adler-bay', changes: { sla_hours: 12, drafting_source: 'api', va_refund_max_pct: 30, supplier_contact: 'Lily (warehouse)' } });
  assert.equal(getCsStore(db, 'adler-bay').sla_hours, 12);
  assert.equal(getCsStore(db, 'adler-bay').drafting_source, 'api');
  assert.equal((await call('cs_update_settings', { changes: { send_now: true } })).error, true);
  assert.ok(listChanges(db).every((c) => c.source === 'mcp'));

  res = await call('cs_update_playbook_rule', { title: 'Customs', body: 'Always mention customs fees are paid by the customer.' });
  assert.ok(res.body.rule.id);
  assert.ok((await call('cs_get_playbook', {})).body.rules.some((r) => r.title === 'Customs'));
  assert.ok((await call('cs_list_changes', { limit: 5 })).body.changes.length >= 2);

  const list = (await call('cs_list_tickets', {})).body;
  assert.ok(list.tickets.length >= 1 && list.tickets[0].wait !== undefined);
  const id = byThread(db, 'thr-return-1').id;
  const ticket = (await call('cs_get_ticket', { ticket_id: id })).body;
  assert.equal(ticket.order.number, '#1031');
  assert.ok(ticket.draft.body && ticket.refund_options.length);
  const revised = (await call('cs_revise_draft', { ticket_id: id, instruction: 'shorter', body: 'Hi Priya,\n\nKeep it with 30% back ($27.00)?\n\nClara\n*Adler House Customer Support*' })).body;
  assert.equal(revised.sent, false);
  assert.match(latest(db, id).body, /Keep it with 30% back/);
  const queued = (await call('cs_revise_draft', { ticket_id: id, instruction: 'warmer' })).body;
  assert.equal(queued.sent, false);
  assert.ok((await call('cs_metrics', { days: 7 })).body.open_now >= 1);
  assert.equal(n(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE direction = 'out'`), 0);
  assert.equal(n(db, 'SELECT COUNT(*) AS n FROM cs_refunds'), 0);
});

// ------------------------------------------------------------ 12. Metrics
test('metrics: response times, refunds count/amount/% of revenue, acceptance', async () => {
  const db = await seeded();
  const { server, call } = await serve(db, { refundClient: () => ({ async refund() { return { id: 'r' }; } }) });
  try {
    const wismo = byThread(db, 'thr-wismo-1');
    await call('POST', `/api/cs/tickets/${wismo.id}/approve-send`, { reviewer: 'Vee' });
    const ret = byThread(db, 'thr-return-1');
    await call('POST', `/api/cs/tickets/${ret.id}/refund`, { kind: 'partial', pct: 30, confirm: true });
  } finally {
    server.close();
  }
  let m = computeDeskMetrics(db, { days: 7, now: NOW });
  assert.ok(m.open_now >= 5);
  assert.ok(m.oldest_wait_minutes > 0);
  assert.equal(m.first_response_minutes.count, 1);
  assert.ok(m.first_response_minutes.avg > 0);
  const house = m.refunds.by_store.find((s) => s.store_slug === 'adler-house');
  assert.equal(house.refunds_count, 1);
  assert.equal(house.refunds_amount, 27);
  assert.equal(house.refunds_source, 'desk');
  assert.equal(house.refund_pct_of_revenue, null, 'no revenue data: shown as —');
  assert.equal(m.partial_offers.accepted, 1, 'issuing the partial counts as accepted');
  assert.deepEqual(m.per_agent, [{ name: 'Vee', replies: 1 }]);
  assert.ok(m.returns_started >= 1);
  assert.ok(m.disputes_opened >= 1);

  // With Shopify snapshot data: refunds come from Shopify (desk refund already inside it), % of revenue.
  const cols = 'store_slug, date, currency, gross_sales, refunds, synced_at';
  db.prepare(`INSERT INTO metrics_daily_snapshot (${cols}) VALUES ('adler-house', '2026-11-12', 'USD', 1000, 50, ?)`).run(new Date(NOW).toISOString());
  db.prepare(`INSERT INTO metrics_daily_snapshot (${cols}, usd_fx_rate) VALUES ('adler-bay', '2026-11-12', 'GBP', 500, 0, ?, 1.25)`).run(new Date(NOW).toISOString());
  m = computeDeskMetrics(db, { days: 7, now: NOW });
  const withShop = m.refunds.by_store.find((s) => s.store_slug === 'adler-house');
  assert.equal(withShop.refunds_amount, 50, 'Shopify total, not 50 + 27');
  assert.equal(withShop.refunds_source, 'shopify');
  assert.equal(withShop.refund_pct_of_revenue, 5);
  assert.equal(m.refunds.amount_usd, 50);
  assert.equal(m.refunds.pct_of_revenue, 3.1); // 50 / (1000 + 500 * 1.25)
});

// ------------------------------------------------------------ 13. Repeated sync
test('repeated sync creates no duplicate tickets or messages; one failing store does not stop the rest', async () => {
  const db = tempDb();
  const gmail = fakeGmail({ a: [msg('a1', 'a', 'Where is it?', '2026-11-12T10:00:00Z')], b: [msg('b1', 'b', 'Tracking please', '2026-11-12T11:00:00Z', 'Sam <sam@example.com>')] });
  const lookup = async () => ({ found: false });
  for (let i = 0; i < 3; i += 1) await runMailbox(db, 'adler-house', { now: NOW, gmail, lookup });
  assert.equal(n(db, 'SELECT COUNT(*) AS n FROM cs_tickets'), 2);
  assert.equal(n(db, 'SELECT COUNT(*) AS n FROM cs_messages'), 2);
  assert.equal(n(db, 'SELECT COUNT(*) AS n FROM cs_drafts'), 2);
  const { runAllStores } = await import('../server/cs/run.js');
  const results = await runAllStores(db, { gmail: { async listThreads() { throw new Error('boom'); } }, lookup });
  assert.equal(results['adler-house'].status, 'error');
  assert.equal(n(db, 'SELECT COUNT(*) AS n FROM cs_tickets'), 2);
});

// ------------------------------------------------------------ desk settings route
test('desk settings route: poll interval and drafting source, manager only', async () => {
  const db = tempDb();
  const { server, call } = await serve(db);
  try {
    const got = (await call('GET', '/api/cs/desk/settings')).body;
    assert.equal(got.settings.poll_minutes, 15);
    assert.equal(got.settings.drafting_source, 'claude');
    assert.equal(got.grok_available, true);
    const va = (await call('POST', '/api/cs/agents', { name: 'Vee', role: 'va' })).body.agent;
    assert.equal((await call('PUT', '/api/cs/desk/settings', { poll_minutes: 30 }, { 'X-CS-Agent': String(va.id) })).status, 403);
    const put = await call('PUT', '/api/cs/desk/settings', { poll_minutes: 30, drafting_source: 'auto' });
    assert.equal(put.body.settings.poll_minutes, 30);
    assert.equal((await call('PUT', '/api/cs/desk/settings', { drafting_source: 'nonsense' })).status, 400);
    const changes = (await call('GET', '/api/cs/changes')).body.changes;
    assert.equal(changes.length, 2);
    assert.equal((await call('POST', `/api/cs/changes/${changes[0].id}/undo`, {})).status, 200);
  } finally {
    server.close();
  }
});
