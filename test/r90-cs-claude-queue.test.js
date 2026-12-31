// R90: Claude drafting queue, playbook, fallback, languages. Mocks only: no Gmail,
// Shopify, Vertex or Gemini calls, and nothing is ever sent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { createApp } from '../server/app.js';
import { openDatabase as openDb } from '../server/db.js';
// These tests cover the refund ladder itself, so v7 push-back-first is off here (see r115).
const openDatabase = (opts) => { const d = openDb(opts); d.prepare('UPDATE cs_stores SET pushback_first = 0').run(); return d; };
import { claudeQueueStatus, listPendingForClaude, queueForClaudeManually, runClaudeFallback, submitClaudeDraft } from '../server/cs/claudeQueue.js';
import { parseTranslatedDraft } from '../server/cs/draft.js';
import { loadPlaybook } from '../server/cs/playbook.js';
import { PROMPT_VERSION, buildSystemPrompt, localeRule } from '../server/cs/prompts.js';
import { qaDraft } from '../server/cs/qa.js';
import { runStore } from '../server/cs/run.js';
import { mountCs } from '../server/cs/routes.js';
import { ensureCsSchema, getCsStore } from '../server/cs/schema.js';

process.env.SUPPORT_MOCK = '1';
const NOW = Date.parse('2026-11-13T12:00:00Z');
const MIN = 60000;

function tempDb() {
  return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-r90-')) });
}
const count = (db, sql, ...args) => db.prepare(sql).get(...args).n;
const byThread = (db, id) => db.prepare('SELECT * FROM cs_tickets WHERE gmail_thread_id = ?').get(id);
const draftsOf = (db, id) => db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version').all(id);

async function queuedDb() {
  const db = tempDb();
  await runStore(db, 'adler-house', { now: NOW, claudeQueue: true });
  return db;
}

function appFor(db) {
  const app = express();
  app.use(express.json());
  const api = express.Router();
  mountCs(api, db, { random: () => 0.5, now: () => NOW });
  app.use('/api', api);
  return app;
}
async function serve(app) {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, pathname, body, headers = {}) => {
    const response = await fetch(base + pathname, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  return { server, call, base };
}

test('migration is additive and idempotent; old drafts get draft_source', () => {
  const db = tempDb();
  db.prepare(`INSERT INTO cs_tickets (store_slug, gmail_thread_id, status, created_at, updated_at) VALUES ('adler-house', 'old-1', 'drafted', 'x', 'x')`).run();
  const id = byThread(db, 'old-1').id;
  const insert = db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, is_mock, created_at) VALUES (?, ?, 'b', ?, ?, 'x')`);
  insert.run(id, 1, 'mock', 1);
  insert.run(id, 2, 'template-fallback', 0);
  insert.run(id, 3, 'vertex/gemini-2.5-flash', 0);
  db.prepare('UPDATE cs_drafts SET draft_source = NULL').run();
  ensureCsSchema(db);
  ensureCsSchema(db);
  assert.deepEqual(draftsOf(db, id).map((d) => d.draft_source), ['mock', 'template', 'gemini']);
  assert.equal(byThread(db, 'old-1').draft_status, null); // old tickets count as drafted
  assert.equal(getCsStore(db, 'adler-house').claude_drafting, 1);
  const cols = db.prepare('PRAGMA table_info(cs_tickets)').all().map((c) => c.name);
  for (const c of ['draft_status', 'claude_queued_at', 'claude_claimed_at', 'claude_request', 'claude_instruction', 'customer_language', 'customer_translation_en', 'claude_is_spam', 'needs_manager', 'manager_reason', 'claude_supplier_note']) assert.ok(cols.includes(c), c);
});

test('new ticket on a Claude store waits as pending_claude: no model call, decision saved', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (...args) => { calls += 1; return realFetch(...args); };
  try {
    const db = await queuedDb();
    assert.equal(calls, 0);
    const t = byThread(db, 'thr-return-1');
    assert.equal(t.draft_status, 'pending_claude');
    assert.equal(t.claude_request, 'new');
    assert.ok(t.claude_queued_at);
    assert.equal(t.status, 'drafted');
    assert.equal(t.intent, 'RETURN_COM');
    assert.equal(JSON.parse(t.action_json).amount, 27);
    assert.ok(t.order_facts_json);
    assert.equal(draftsOf(db, t.id).length, 0);
    assert.ok(db.prepare(`SELECT 1 FROM cs_events WHERE ticket_id = ? AND kind = 'claude_queued'`).get(t.id));
    assert.equal(byThread(db, 'thr-bounce-1').draft_status, null); // noise is never queued
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('SUPPORT_CLAUDE_DRAFTS=0 or store switch off drafts immediately; mock mode stays deterministic', async () => {
  const db = tempDb();
  await runStore(db, 'adler-house', { now: NOW }); // mock, no claudeQueue
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_tickets WHERE draft_status = 'pending_claude'`), 0);
  assert.ok(draftsOf(db, byThread(db, 'thr-return-1').id).every((d) => d.draft_source === 'mock'));

  process.env.SUPPORT_CLAUDE_DRAFTS = '0';
  try {
    const off = tempDb();
    await runStore(off, 'adler-house', { now: NOW, claudeQueue: true });
    assert.equal(count(off, `SELECT COUNT(*) AS n FROM cs_tickets WHERE draft_status = 'pending_claude'`), 0);
    assert.equal(draftsOf(off, byThread(off, 'thr-return-1').id).length, 1);
  } finally {
    delete process.env.SUPPORT_CLAUDE_DRAFTS;
  }

  const store = tempDb();
  store.prepare('UPDATE cs_stores SET claude_drafting = 0').run();
  await runStore(store, 'adler-house', { now: NOW, claudeQueue: true });
  assert.equal(count(store, `SELECT COUNT(*) AS n FROM cs_tickets WHERE draft_status = 'pending_claude'`), 0);
  assert.equal(draftsOf(store, byThread(store, 'thr-return-1').id).length, 1);
});

test('listPendingForClaude returns full context and marks claimed', async () => {
  const db = await queuedDb();
  const result = listPendingForClaude(db, { store: 'adler-house', limit: 50, now: NOW });
  assert.ok(result.tickets.length >= 5);
  assert.match(result.playbook, /Multi-Store Customer Support Playbook/);
  assert.match(result.instructions, /never send|Never send/i);
  const t = result.tickets.find((row) => row.ticket_id === byThread(db, 'thr-return-1').id);
  assert.equal(t.store_slug, 'adler-house');
  assert.equal(t.thread[0].direction, 'in');
  assert.ok(t.thread[0].body.length > 10 && t.thread[0].body.length <= 6000);
  assert.equal(t.order.found, true);
  assert.equal(t.decision.action.amount, 27);
  assert.equal(t.decision.action_type, 'offer_partial_refund_30');
  assert.equal(t.store.agent_name, getCsStore(db, 'adler-house').agent_name);
  assert.equal(t.store.language, 'en');
  assert.equal(t.store.delay_code, 'THANKS15OFF');
  assert.equal(t.current_draft, null);
  assert.equal(byThread(db, 'thr-return-1').claude_claimed_at, new Date(NOW).toISOString());
  assert.equal(byThread(db, 'thr-return-1').draft_status, 'pending_claude'); // claimed, still pending
  assert.equal(listPendingForClaude(db, { store: 'adler-bay' }).tickets.every((row) => row.store_slug === 'adler-bay'), true);
  assert.ok(listPendingForClaude(db, { limit: 2 }).tickets.length <= 2);
});

test('submitClaudeDraft saves a Claude draft, translations and flags, and sends nothing', async () => {
  const db = await queuedDb();
  const t = byThread(db, 'thr-return-1');
  const result = submitClaudeDraft(db, t.id, {
    body: 'Hi Priya,\n\nSorry it was not right. You can keep it with a 30% refund ($27.00).\n\nClara\n*Adler House Customer Support*',
    customer_language: 'English', customer_translation_en: 'same', draft_translation_en: 'same',
    needs_manager: true, manager_reason: 'chargeback talk', supplier_note: 'Order #1 stuck', is_spam: false,
  }, { now: NOW + MIN });
  assert.equal(result.sent, false);
  assert.equal(result.qa_ok, true);
  const drafts = draftsOf(db, t.id);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].draft_source, 'claude');
  assert.equal(drafts[0].model, 'claude');
  assert.equal(drafts[0].prompt_version, 'v7');
  assert.equal(drafts[0].draft_translation_en, 'same');
  const after = byThread(db, t.id === 0 ? '' : 'thr-return-1');
  assert.equal(after.draft_status, 'drafted');
  assert.equal(after.status, 'drafted'); // status untouched
  assert.equal(after.needs_manager, 1);
  assert.equal(after.manager_reason, 'chargeback talk');
  assert.equal(after.claude_supplier_note, 'Order #1 stuck');
  assert.equal(after.claude_is_spam, 0);
  assert.equal(after.customer_translation_en, 'same');
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE direction = 'out'`), 0);
  assert.ok(db.prepare(`SELECT 1 FROM cs_events WHERE ticket_id = ? AND kind = 'claude_drafted'`).get(t.id));

  // QA runs but never blocks saving
  const t2 = byThread(db, 'thr-processing-1');
  const flagged = submitClaudeDraft(db, t2.id, { body: 'We can refund you $999 with code THANKS15.' });
  assert.equal(flagged.qa_ok, false);
  assert.equal(draftsOf(db, t2.id).length, 1);
});

test('Claude intent only fills OTHER; is_spam only flags', async () => {
  const db = await queuedDb();
  const ticketRow = byThread(db, 'thr-return-1');
  submitClaudeDraft(db, ticketRow.id, { body: 'Hi, thanks for writing. Clara', intent: 'WISMO', is_spam: true });
  const after = byThread(db, 'thr-return-1');
  assert.equal(after.intent, 'RETURN_COM');
  assert.equal(after.claude_is_spam, 1);
  assert.equal(after.status, 'drafted');
  const other = byThread(db, 'thr-processing-1');
  db.prepare(`UPDATE cs_tickets SET intent = 'OTHER' WHERE id = ?`).run(other.id);
  submitClaudeDraft(db, other.id, { body: 'Hi, thanks for writing. Clara', intent: 'SIZE', confidence: 0.9 });
  const set = byThread(db, 'thr-processing-1');
  assert.equal(set.intent, 'SIZE');
  assert.equal(set.intent_source, 'claude');
});

test('submit guards: 400, 404, 409 states, human edit, duplicate, late submit after fallback', async () => {
  const db = await queuedDb();
  const status = (fn) => { try { fn(); return 200; } catch (e) { return e.status; } };
  const t = byThread(db, 'thr-return-1');
  assert.equal(status(() => submitClaudeDraft(db, 99999, { body: 'x' })), 404);
  assert.equal(status(() => submitClaudeDraft(db, t.id, { body: '   ' })), 400);
  assert.equal(status(() => submitClaudeDraft(db, t.id, { body: 'a'.repeat(8001) })), 400);
  assert.equal(status(() => submitClaudeDraft(db, t.id, { body: 'Hi {{customer_first_name}}' })), 400);
  assert.equal(status(() => submitClaudeDraft(db, t.id, { body: 'Hi [Name], order [Order Number]' })), 400);
  assert.equal(status(() => submitClaudeDraft(db, t.id, { body: 'Hi.\n[ESCALATE: LOST PARCEL]' })), 400);
  assert.equal(draftsOf(db, t.id).length, 0);

  for (const s of ['sent', 'closed', 'spam', 'approved', 'qa_approved', 'qa_hold']) {
    db.prepare('UPDATE cs_tickets SET status = ? WHERE id = ?').run(s, t.id);
    assert.equal(status(() => submitClaudeDraft(db, t.id, { body: 'Hi, ok.' })), 409, s);
  }
  db.prepare(`UPDATE cs_tickets SET status = 'drafted' WHERE id = ?`).run(t.id);

  assert.equal(status(() => submitClaudeDraft(db, t.id, { body: 'Hi, first.' }, { now: NOW + MIN })), 200);
  assert.equal(status(() => submitClaudeDraft(db, t.id, { body: 'Hi, again.' }, { now: NOW + 2 * MIN })), 409); // duplicate

  // human edit on the current draft blocks a new Claude draft
  const p = byThread(db, 'thr-processing-1');
  await runClaudeFallback(db, { now: NOW + 31 * MIN });
  assert.equal(draftsOf(db, p.id).at(-1).draft_source, 'mock');
  db.prepare(`UPDATE cs_drafts SET draft_source = 'gemini' WHERE ticket_id = ?`).run(p.id);
  // late submit replaces an untouched Gemini fallback
  assert.equal(status(() => submitClaudeDraft(db, p.id, { body: 'Hi Dan, shipping soon. Clara' }, { now: NOW + 40 * MIN })), 200);
  assert.equal(draftsOf(db, p.id).at(-1).draft_source, 'claude');
  assert.equal(draftsOf(db, p.id).length, 2);

  const w = byThread(db, 'thr-wismo-1');
  const wDraft = draftsOf(db, w.id).at(-1);
  db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, edited_body, created_at) VALUES (?, ?, 'va', 'approve', 'my edit', 'x')`).run(w.id, wDraft.id);
  db.prepare(`UPDATE cs_tickets SET status = 'drafted' WHERE id = ?`).run(w.id);
  assert.equal(status(() => submitClaudeDraft(db, w.id, { body: 'Hi Maria, ok.' })), 409);
});

test('fallback: only past the window, with the playbook in the Gemini prompt; respects env; idempotent', async () => {
  const db = await queuedDb();
  const pending = count(db, `SELECT COUNT(*) AS n FROM cs_tickets WHERE draft_status = 'pending_claude'`);
  assert.ok(pending > 0);

  const young = await runClaudeFallback(db, { now: NOW + 29 * MIN });
  assert.equal(young.drafted, 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cs_drafts'), 0);

  process.env.SUPPORT_CLAUDE_FALLBACK_MINUTES = '60';
  try {
    assert.equal((await runClaudeFallback(db, { now: NOW + 31 * MIN })).drafted, 0);
    assert.equal(claudeQueueStatus(db, { now: NOW }).fallback_minutes, 60);
  } finally {
    delete process.env.SUPPORT_CLAUDE_FALLBACK_MINUTES;
  }
  process.env.SUPPORT_CLAUDE_FALLBACK_MINUTES = '1';
  try { assert.equal(claudeQueueStatus(db).fallback_minutes, 5); } finally { delete process.env.SUPPORT_CLAUDE_FALLBACK_MINUTES; }

  // a Claude draft that landed in time and a human-edited ticket are never overwritten
  const claude = byThread(db, 'thr-return-1');
  submitClaudeDraft(db, claude.id, { body: 'Hi Priya, ok. Clara' }, { now: NOW + 5 * MIN });
  const approved = byThread(db, 'thr-processing-1');
  db.prepare(`UPDATE cs_tickets SET status = 'approved' WHERE id = ?`).run(approved.id);

  const result = await runClaudeFallback(db, { now: NOW + 31 * MIN });
  assert.equal(result.drafted, pending - 2);
  assert.equal(draftsOf(db, claude.id).length, 1);
  assert.equal(draftsOf(db, approved.id).length, 0);
  assert.equal(byThread(db, 'thr-processing-1').draft_status, null); // nothing to draft for a human-approved ticket
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_tickets WHERE draft_status = 'pending_claude'`), 0);
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_events WHERE kind = 'claude_fallback'`), pending - 2);
  const again = await runClaudeFallback(db, { now: NOW + 90 * MIN });
  assert.equal(again.drafted, 0);
  assert.equal(count(db, 'SELECT COUNT(*) AS n FROM cs_drafts'), pending - 2 + 1);
  assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE direction = 'out'`), 0);
});

test('fallback calls Gemini with the playbook in the system prompt (fetch is faked)', async () => {
  const db = await queuedDb();
  const saved = { mock: process.env.SUPPORT_MOCK, node: process.env.NODE_ENV, key: process.env.GEMINI_API_KEY, fetch: globalThis.fetch };
  const bodies = [];
  process.env.SUPPORT_MOCK = '0';
  process.env.NODE_ENV = 'development';
  process.env.GEMINI_API_KEY = 'test-key';
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Hi, thanks for your patience.\n\nClara\n*Adler House Customer Support*' }] } }], usageMetadata: {} }), { status: 200 });
  };
  try {
    const result = await runClaudeFallback(db, { now: NOW + 31 * MIN });
    assert.ok(result.drafted > 0);
    assert.equal(bodies.length, result.drafted);
    const system = bodies[0].systemInstruction.parts[0].text;
    assert.match(system, /PLAYBOOK \(follow it; App overrides and DECISION win on conflict\)/);
    assert.match(system, /App overrides \(read first\)/);
    const row = db.prepare(`SELECT * FROM cs_drafts WHERE draft_source = 'gemini' LIMIT 1`).get();
    assert.ok(row);
    assert.equal(row.prompt_version, 'v7');
  } finally {
    process.env.SUPPORT_MOCK = saved.mock;
    if (saved.node === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.node;
    if (saved.key === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved.key;
    globalThis.fetch = saved.fetch;
  }
});

test('manual queue: guards, instruction cap, and the Regenerate redraft stays Gemini', async () => {
  const db = tempDb();
  await runStore(db, 'adler-house', { now: NOW }); // mock drafts
  const { server, call } = await serve(appFor(db));
  try {
    const t = byThread(db, 'thr-return-1');
    const res = await call('POST', `/api/cs/tickets/${t.id}/queue-claude`, { instruction: 'x'.repeat(500) });
    assert.equal(res.status, 200);
    const row = byThread(db, 'thr-return-1');
    assert.equal(row.draft_status, 'pending_claude');
    assert.equal(row.claude_request, 'manual');
    assert.equal(row.claude_instruction.length, 300);
    assert.equal(row.status, 'drafted');
    assert.equal((await call('POST', '/api/cs/tickets/99999/queue-claude', {})).status, 404);
    for (const s of ['sent', 'closed', 'spam']) {
      db.prepare('UPDATE cs_tickets SET status = ? WHERE id = ?').run(s, t.id);
      assert.equal((await call('POST', `/api/cs/tickets/${t.id}/queue-claude`, {})).status, 409, s);
    }
    db.prepare(`UPDATE cs_tickets SET status = 'drafted' WHERE id = ?`).run(t.id);
    const redraft = await call('POST', `/api/cs/tickets/${t.id}/redraft`, {});
    assert.equal(redraft.status, 200);
    assert.equal(draftsOf(db, t.id).at(-1).draft_source, 'mock');
    assert.equal(byThread(db, 'thr-return-1').draft_status, 'drafted');
    assert.throws(() => queueForClaudeManually(db, 12345), /not found/i);
  } finally {
    server.close();
  }
});

test('THANKS15OFF passes QA, bare THANKS15 is flagged, prompt no longer bans the real code', () => {
  const store = getCsStore(tempDb(), 'adler-house');
  const facts = { found: true, order_number: '#1', paid_total: 50, currency: 'USD', line_items: [] };
  const decision = { intent: 'DELAY', action: { type: 'none' }, action_type: 'issue_discount_code' };
  assert.equal(qaDraft('Use THANKS15OFF for 15% off.', { decision, facts, store }).ok, true);
  assert.equal(qaDraft('Use THANKS15 for 15% off.', { decision, facts, store }).ok, false);
  const system = buildSystemPrompt(store);
  assert.match(system, /bare "THANKS15" \(the delay code is THANKS15OFF\)/);
  assert.ok(!/"recent personnel changes", "THANKS15",/.test(system));
  assert.match(system, /\*<Store Name> Customer Support\*/);
  assert.equal(PROMPT_VERSION, 'v7');
  assert.match(loadPlaybook(), /^## App overrides \(read first\)/);
});

test('languages: accepted, rejected, locale rule, translations stored and returned', async () => {
  const db = await queuedDb();
  const { server, call } = await serve(appFor(db));
  try {
    const put = await call('PUT', '/api/cs/stores/adler-house', { locale: 'de-DE' });
    assert.equal(put.status, 200);
    assert.equal(put.body.store.locale, 'de-DE');
    assert.equal((await call('PUT', '/api/cs/stores/adler-house', { locale: 'xx-XX' })).status, 400);
    for (const locale of ['fr-FR', 'es-ES', 'nl-NL', 'it-IT']) assert.equal((await call('PUT', '/api/cs/stores/adler-house', { locale })).status, 200, locale);
    await call('PUT', '/api/cs/stores/adler-house', { locale: 'de-DE' });
    assert.equal(localeRule({ locale: 'de-DE' }), 'Write in natural German, polite Sie.');
    assert.equal(localeRule({ locale: 'it-IT' }), 'Write in natural Italian.');
    assert.equal(qaDraft('Guten Tag, wir bieten 30% an.', { decision: { action: { pct: 30 } }, facts: {}, store: getCsStore(db, 'adler-house') }).ok, true);

    const t = byThread(db, 'thr-return-1');
    submitClaudeDraft(db, t.id, { body: 'Guten Tag Priya,\n\nVielen Dank.\n\nClara\n*Adler House Kundenservice*', customer_language: 'German', customer_translation_en: 'I want to return it.', draft_translation_en: 'Thank you very much.' });
    const detail = await call('GET', `/api/cs/tickets/${t.id}`);
    assert.equal(detail.body.ticket.customer_translation_en, 'I want to return it.');
    assert.equal(detail.body.ticket.customer_language, 'German');
    assert.equal(detail.body.draft.draft_source, 'claude');
    assert.equal(detail.body.draft.draft_translation_en, 'Thank you very much.');
    const list = await call('GET', '/api/cs/tickets?store=adler-house');
    const row = list.body.tickets.find((x) => x.id === t.id);
    assert.equal(row.draft_status, 'drafted');
    assert.equal(row.draft_source, 'claude');
    assert.equal(row.needs_manager, 0);

    const created = await call('POST', '/api/cs/stores', { store_slug: 'x-none', locale: 'de-DE' });
    assert.equal(created.status, 400); // unknown shop; locale check itself is shared with PUT
  } finally {
    server.close();
  }
});

test('non-English Gemini output: JSON with translations, falling back to plain text', () => {
  const ok = parseTranslatedDraft('```json\n{"body":"Hallo","customer_translation_en":"Hello","draft_translation_en":"Hi"}\n```');
  assert.deepEqual(ok, { body: 'Hallo', customer_translation_en: 'Hello', draft_translation_en: 'Hi' });
  const bad = parseTranslatedDraft('Hallo, danke für Ihre Nachricht.');
  assert.deepEqual(bad, { body: 'Hallo, danke für Ihre Nachricht.', customer_translation_en: null, draft_translation_en: null });
  assert.equal(parseTranslatedDraft('{"body":""}').body, '{"body":""}');
});

test('MCP: tools registered, wrong token 404, tools cannot send; REST needs admin', async () => {
  const db = await queuedDb();
  const token = 'q'.repeat(40);
  const saved = { mcp: process.env.MCP_TOKEN, admin: process.env.ADMIN_PASSWORD };
  process.env.MCP_TOKEN = token;
  process.env.ADMIN_PASSWORD = 'secret-admin';
  const { server, call, base } = await serve(createApp(db));
  const rpc = async (method, params, id = 1, tokenInPath = token) => {
    const r = await fetch(`${base}/mcp/${tokenInPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    const text = await r.text();
    const line = text.split('\n').find((l) => l.startsWith('data:'));
    return { status: r.status, body: line ? JSON.parse(line.slice(5)) : (text ? JSON.parse(text) : null) };
  };
  try {
    assert.equal((await rpc('tools/list', {}, 1, 'z'.repeat(40))).status, 404);
    const list = await rpc('tools/list', {});
    const names = list.body.result.tools.map((x) => x.name);
    assert.ok(names.includes('cs_list_pending_drafts') && names.includes('cs_submit_draft'));
    assert.equal(names.length, 79); // + 2 R122 tools (cs_find_case, cs_write_email) + 6 v7 QA tools (cs_qa_batch, cs_qa_submit, cs_review_sheet, cs_send_reviewed, cs_answer_owner, cs_mark_supplier_sent) + 4 media buyer tools (media_buyer_snapshot, ads_set_draft, desk_schema, desk_query) + R114 pnl_invoice_overview + 2 R111 P&L tools (pnl_variable_items, pnl_invoice_match) + 2 desk v4 tools (cs_summary, cs_inbox_coverage) + pnl_reconcile_orders + 3 Claude copy queue tools + R108 tracking_summary + 3 Store Kit tools (kit_list_pending, kit_get_task, kit_submit)
    // v7: the one sending tool is cs_send_reviewed (owner-approved versions, CS_MCP_SEND=1 only).
    assert.deepEqual(names.filter((n) => /send|approve|spam/i.test(n) && n.startsWith('cs_')), ['cs_send_reviewed']);

    const pending = await rpc('tools/call', { name: 'cs_list_pending_drafts', arguments: { limit: 3 } });
    const payload = JSON.parse(pending.body.result.content[0].text);
    assert.ok(payload.tickets.length >= 1 && payload.playbook);
    const id = payload.tickets[0].ticket_id;
    const submitted = await rpc('tools/call', { name: 'cs_submit_draft', arguments: { ticket_id: id, body: 'Hi, thanks for writing.\n\nClara\n*Adler House Customer Support*', customer_language: 'English' } });
    assert.equal(JSON.parse(submitted.body.result.content[0].text).sent, false);
    const dup = await rpc('tools/call', { name: 'cs_submit_draft', arguments: { ticket_id: id, body: 'Hi again.' } });
    assert.equal(dup.body.result.isError, true);
    assert.equal(count(db, `SELECT COUNT(*) AS n FROM cs_messages WHERE direction = 'out'`), 0);
    assert.equal(db.prepare('SELECT status FROM cs_tickets WHERE id = ?').get(id).status !== 'sent', true);

    // REST is admin-gated
    assert.equal((await call('GET', '/api/cs/claude-queue')).status, 401);
    assert.equal((await call('POST', `/api/cs/claude-queue/${id}/draft`, { body: 'x' })).status, 401);
    assert.equal((await call('GET', '/api/cs/claude-queue/status')).status, 401);
    const admin = { 'x-admin-password': 'secret-admin' };
    const status = await call('GET', '/api/cs/claude-queue/status', undefined, admin);
    assert.equal(status.status, 200);
    assert.deepEqual(Object.keys(status.body).sort(), ['agent_active', 'drafted_by_claude_24h', 'enabled', 'fallback_24h', 'fallback_minutes', 'last_agent_at', 'pending']);
    assert.equal(status.body.drafted_by_claude_24h, 1);
    const queue = await call('GET', '/api/cs/claude-queue?limit=2', undefined, admin);
    assert.equal(queue.status, 200);
    assert.ok(queue.body.tickets.length <= 2);
    const next = queue.body.tickets[0].ticket_id;
    assert.equal((await call('POST', `/api/cs/claude-queue/${next}/draft`, { body: 'Hi, ok.\n\nClara' }, admin)).status, 200);
    assert.equal((await call('POST', `/api/cs/claude-queue/${next}/draft`, { body: 'Hi, ok.' }, admin)).status, 409);
    assert.equal((await call('POST', '/api/cs/claude-queue/99999/draft', { body: 'Hi' }, admin)).status, 404);
  } finally {
    server.close();
    if (saved.mcp === undefined) delete process.env.MCP_TOKEN; else process.env.MCP_TOKEN = saved.mcp;
    if (saved.admin === undefined) delete process.env.ADMIN_PASSWORD; else process.env.ADMIN_PASSWORD = saved.admin;
  }
});

test('send safety: money tickets still hold for QA; nothing in the queue module can send', async () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'server', 'cs', 'claudeQueue.js'), 'utf8');
  assert.ok(!/send\.js|sendTicket|gmail/i.test(src));
  const mcp = fs.readFileSync(path.join(import.meta.dirname, '..', 'server', 'mcp', 'index.js'), 'utf8');
  assert.ok(!/sendTicket/.test(mcp));

  const db = await queuedDb();
  const { server, call } = await serve(appFor(db));
  try {
    const t = byThread(db, 'thr-return-1');
    submitClaudeDraft(db, t.id, { body: 'Hi Priya, 30% refund ($27.00) if you like. Clara' });
    const res = await call('POST', `/api/cs/tickets/${t.id}/approve-send`, {});
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'qa_hold');
    assert.equal(res.body.sent, false);
    assert.equal((await call('POST', `/api/cs/tickets/${t.id}/approve-send`, {})).status, 400); // second click needs qa_confirm
  } finally {
    server.close();
  }
});
