// Pull mail, triage, look up the order, decide, draft. One run per store at a
// time. Idempotent by Gmail thread + message id. Never sends anything.
import { draftReply } from './draft.js';
import { realGmailAdapter } from './gmail.js';
import { identify } from './identify.js';
import { mockGmailAdapter, mockOrderLookup, supportMockEnabled } from './mock.js';
import { decide } from './policy.js';
import { getCsStore, listCsStores } from './schema.js';
import { realOrderLookup } from './shopify.js';
import { classifyNoise } from './spam.js';

const locks = new Map(); // store_slug -> run id

export function runningRun(db, storeSlug) {
  const id = locks.get(storeSlug);
  if (!id) return null;
  const row = db.prepare('SELECT * FROM cs_runs WHERE id = ?').get(id);
  return row ? { ...row } : null;
}

function event(db, { ticketId = null, storeSlug = null, kind, detail = '' }) {
  db.prepare('INSERT INTO cs_events (ticket_id, store_slug, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(ticketId, storeSlug, kind, String(detail).slice(0, 500), new Date().toISOString());
}

function seenMessage(db, gmailMessageId) {
  return Boolean(db.prepare('SELECT id FROM cs_messages WHERE gmail_message_id = ?').get(gmailMessageId));
}

function ticketByThread(db, storeSlug, threadId) {
  const row = db.prepare('SELECT * FROM cs_tickets WHERE store_slug = ? AND gmail_thread_id = ?').get(storeSlug, threadId);
  return row ? { ...row } : null;
}

const REOPEN_DAYS = 14;

export async function runStore(db, storeSlug, { now = Date.now(), gmail, lookup } = {}) {
  const store = getCsStore(db, storeSlug);
  if (!store) throw new Error(`Unknown CS store ${storeSlug}.`);
  if (!store.enabled) return { skipped: 'disabled' };
  const existing = runningRun(db, storeSlug);
  if (existing) return { ...existing, already_running: true };

  const mock = supportMockEnabled();
  const adapter = gmail || (mock ? mockGmailAdapter(storeSlug) : realGmailAdapter(db, storeSlug));
  const findOrder = lookup || (mock ? mockOrderLookup(storeSlug) : realOrderLookup(db, storeSlug));

  const startedAt = new Date(now).toISOString();
  const runId = db.prepare(`INSERT INTO cs_runs (store_slug, started_at, status) VALUES (?, ?, 'running')`).run(storeSlug, startedAt).lastInsertRowid;
  locks.set(storeSlug, Number(runId));
  const stats = { pulled: 0, drafted: 0, spam: 0, errors: 0, vertex_calls: 0 };

  try {
    const threads = await adapter.listThreads({});
    for (const ref of threads) {
      try {
        await ingestThread(db, { store, adapter, findOrder, threadId: ref.id, now, stats, mock });
      } catch (error) {
        stats.errors += 1;
        event(db, { storeSlug, kind: 'ingest_error', detail: `${ref.id}: ${error.message}` });
      }
    }
    db.prepare(`UPDATE cs_runs SET finished_at = ?, status = 'ok', pulled = ?, drafted = ?, spam = ?, errors = ?, vertex_calls = ? WHERE id = ?`)
      .run(new Date().toISOString(), stats.pulled, stats.drafted, stats.spam, stats.errors, stats.vertex_calls, runId);
    return { id: Number(runId), status: 'ok', ...stats };
  } catch (error) {
    db.prepare(`UPDATE cs_runs SET finished_at = ?, status = 'error', pulled = ?, drafted = ?, spam = ?, errors = ?, vertex_calls = ?, error_text = ? WHERE id = ?`)
      .run(new Date().toISOString(), stats.pulled, stats.drafted, stats.spam, stats.errors + 1, stats.vertex_calls, String(error.message).slice(0, 400), runId);
    return { id: Number(runId), status: 'error', error: error.message, ...stats };
  } finally {
    locks.delete(storeSlug);
  }
}

async function ingestThread(db, { store, adapter, findOrder, threadId, now, stats, mock }) {
  const thread = await adapter.getThread(threadId);
  if (!thread?.messages?.length) return;
  const latest = thread.messages[thread.messages.length - 1];
  if (seenMessage(db, latest.id)) return; // idempotent: nothing new in this thread

  stats.pulled += 1;
  const nowIso = new Date(now).toISOString();
  const parsed = identify(latest);

  let ticket = ticketByThread(db, store.store_slug, threadId);
  if (ticket && ['closed', 'sent', 'spam'].includes(ticket.status)) {
    const ageDays = (now - Date.parse(ticket.updated_at)) / 86400000;
    if (ageDays <= REOPEN_DAYS) {
      db.prepare(`UPDATE cs_tickets SET status = 'new', updated_at = ? WHERE id = ?`).run(nowIso, ticket.id);
      event(db, { ticketId: ticket.id, storeSlug: store.store_slug, kind: 'reopened' });
      ticket = ticketByThread(db, store.store_slug, threadId);
    }
  }
  if (!ticket) {
    const id = db.prepare(`
      INSERT INTO cs_tickets (store_slug, gmail_thread_id, customer_email, customer_name, subject, status, last_inbound_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'new', ?, ?, ?)
    `).run(store.store_slug, threadId, parsed.email, parsed.name, latest.subject || '', latest.date || nowIso, nowIso, nowIso).lastInsertRowid;
    ticket = ticketByThread(db, store.store_slug, threadId);
    event(db, { ticketId: Number(id), storeSlug: store.store_slug, kind: 'created' });
  }

  for (const message of thread.messages) {
    if (seenMessage(db, message.id)) continue;
    db.prepare(`INSERT INTO cs_messages (ticket_id, direction, gmail_message_id, from_email, snippet, body_text, sent_at, created_at)
      VALUES (?, 'in', ?, ?, ?, ?, ?, ?)`)
      .run(ticket.id, message.id, parsed.email, String(message.bodyText || '').slice(0, 160), message.bodyText || '', message.date || nowIso, nowIso);
  }

  // Header/bounce triage needs no order; pitch and thank-you rules want to know
  // whether the sender is a customer, so look the order up in between.
  const headerNoise = classifyNoise({ ...latest, isKnownCustomer: false });
  let facts = null;
  let noise = headerNoise;
  if (!headerNoise.noise) {
    facts = await findOrder({ orderNumber: parsed.order_number, trackingNumber: parsed.tracking_number, email: parsed.email, threadId });
    noise = classifyNoise({ ...latest, isKnownCustomer: Boolean(facts?.found) });
  }
  if (noise.noise) {
    const status = noise.reason === 'thank-you only' ? 'closed' : 'spam';
    db.prepare(`UPDATE cs_tickets SET status = ?, intent = 'NOISE', intent_source = 'rules', spam_reason = ?, updated_at = ? WHERE id = ?`)
      .run(status, noise.reason, nowIso, ticket.id);
    stats.spam += 1;
    event(db, { ticketId: ticket.id, storeSlug: store.store_slug, kind: 'noise', detail: noise.reason });
    return;
  }

  const text = `${latest.subject || ''}\n${latest.bodyText || ''}`;
  const decision = decide({ text, facts, store, now });
  const threadText = thread.messages.map((m) => `${m.from}: ${m.bodyText}`).join('\n---\n');
  const draft = await draftReply(db, { store, decision, facts, thread: threadText });
  if (!mock && draft.model !== 'template-fallback') stats.vertex_calls += 1;

  const version = (db.prepare('SELECT MAX(version) AS v FROM cs_drafts WHERE ticket_id = ?').get(ticket.id)?.v || 0) + 1;
  db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, prompt_version, qa_ok, qa_reasons, is_mock, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(ticket.id, version, draft.body, draft.model, draft.prompt_version, draft.qa_ok, draft.qa_reasons || null, draft.is_mock, nowIso);

  const status = decision.escalate ? 'escalated' : decision.action_type === 'ask_order_number' ? 'needs_info' : 'drafted';
  db.prepare(`UPDATE cs_tickets SET intent = ?, intent_source = ?, confidence = ?, status = ?, risk = ?, action_type = ?, action_json = ?,
      order_id = ?, order_number = ?, order_facts_json = ?, last_inbound_at = ?, updated_at = ? WHERE id = ?`)
    .run(
      decision.intent,
      decision.needs_model ? 'model' : 'rules',
      decision.needs_model ? 0.3 : 0.85,
      status,
      decision.risk || 'none',
      decision.action_type,
      JSON.stringify({
        ...(decision.action || { type: 'none' }),
        ...(decision.include_full_return === undefined ? {} : { include_full_return: decision.include_full_return }),
      }),
      facts?.order_id || null,
      facts?.order_number || parsed.order_number || null,
      facts ? JSON.stringify(facts) : null,
      latest.date || nowIso,
      nowIso,
      ticket.id,
    );
  stats.drafted += 1;
  event(db, { ticketId: ticket.id, storeSlug: store.store_slug, kind: 'drafted', detail: `${decision.intent} ${decision.template_key}` });
}

export async function runAllStores(db, options = {}) {
  const results = {};
  for (const store of listCsStores(db)) {
    if (!store.enabled) continue;
    results[store.store_slug] = await runStore(db, store.store_slug, options);
  }
  return results;
}
