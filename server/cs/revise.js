// R99 revise-by-chat. The VA types "say this instead" under the draft and the draft
// is rewritten in place as a new version, keeping the store language, tone and
// sign-off. Every revision is kept per ticket (history + one-click undo).
// Drafting source: claude (queue, API fallback after the window), api (rewrite now),
// auto (Claude when a Claude session is active, otherwise the API now).
// Never sends, approves or refunds anything.
import { caseInputs } from './person.js';
import { activeOrderCheck } from './orderCheck.js';
import { enqueueForClaude } from './claudeQueue.js';
import { apiWriterAvailable, callWriter, parseTranslatedDraft } from './draft.js';
import { draftingSourceFor, playbookText } from './deskSettings.js';
import { supportMockEnabled } from './mock.js';
import { decide } from './policy.js';
import { PROMPT_VERSION, buildSystemPrompt, isNonEnglishLocale, templateVars, threadFromRows } from './prompts.js';
import { qaDraft } from './qa.js';
import { getCsStore, listCsStores } from './schema.js';
import { clearSchedule, logEvent } from './workflow.js';

export class ReviseError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const CLOSED = new Set(['sent', 'closed', 'spam']);
const APPROVED = new Set(['approved', 'qa_approved', 'qa_hold']);
const CLAUDE_ACTIVE_MS = 60 * 60 * 1000;
const iso = (ms) => new Date(ms).toISOString();

function getTicket(db, id) {
  const row = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(id));
  return row ? { ...row } : null;
}

function latestDraft(db, ticketId) {
  const row = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticketId);
  return row ? { ...row } : null;
}

function nextVersion(db, ticketId) {
  return (db.prepare('SELECT MAX(version) AS v FROM cs_drafts WHERE ticket_id = ?').get(ticketId)?.v || 0) + 1;
}

export function insertDraft(db, ticketId, { body, model, source, qa = { ok: true, reasons: [] }, translation = null, isMock = 0, now = Date.now() }) {
  return Number(db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, prompt_version, qa_ok, qa_reasons, is_mock, draft_source, draft_translation_en, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(ticketId, nextVersion(db, ticketId), body, model, PROMPT_VERSION, qa.ok ? 1 : 0, qa.reasons.join('; ') || null, isMock ? 1 : 0, source, translation, iso(now)).lastInsertRowid);
}

function inputs(db, ticket, store, now) {
  const { messages, facts, text } = caseInputs(db, ticket, { now });
  const decision = decide({ text, facts, store, now, orderCheck: activeOrderCheck(db, ticket.id), messages });
  const thread = threadFromRows(messages, ticket, store);
  return { facts, decision, thread, messages };
}

export function listRevisions(db, ticketId) {
  return db.prepare('SELECT * FROM cs_revisions WHERE ticket_id = ? ORDER BY id').all(Number(ticketId)).map((row) => ({ ...row }));
}

// Keep the sign-off: if the rewrite dropped the agent's name block, put the old one back.
export function keepSignOff(nextBody, prevBody, store) {
  const name = String(store?.agent_name || '').trim();
  const next = String(nextBody || '').trim();
  if (!name) return next;
  const tail = (text) => text.split('\n').slice(-4).join('\n');
  if (tail(next).includes(name)) return next;
  const lines = String(prevBody || '').split('\n');
  let start = -1;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 5); i -= 1) {
    if (lines[i].includes(name)) { start = i; break; }
  }
  if (start < 0) return next;
  // Include a closing line like "Warm regards," directly above the name.
  if (start > 0 && /^[^.!?]{2,30},\s*$/.test(lines[start - 1].trim())) start -= 1;
  return `${next}\n\n${lines.slice(start).join('\n').trim()}`;
}

export function buildRevisePrompt({ decision, facts, store, thread, currentBody, instruction, history = [] }) {
  const translate = isNonEnglishLocale(store?.locale);
  return [
    'DECISION (policy context):',
    JSON.stringify({ intent: decision.intent, action: decision.action, reason: decision.reason }),
    '',
    'FACTS (the only numbers, dates, codes and addresses you may use unless the agent gives one):',
    JSON.stringify(templateVars({ decision, facts, store })),
    '',
    'CUSTOMER THREAD (latest last):',
    String(thread || '').slice(-6000),
    '',
    'CURRENT DRAFT:',
    currentBody,
    '',
    history.length ? `EARLIER INSTRUCTIONS ON THIS DRAFT (already applied):\n${history.map((h) => `- ${h}`).join('\n')}\n` : '',
    `NEW INSTRUCTION FROM THE SUPPORT AGENT: ${instruction}`,
    '',
    'Rewrite the CURRENT DRAFT so it follows the new instruction. The agent\'s instruction wins over the wording guide; if it names an offer or amount, use exactly that.',
    'Keep the same language, tone, greeting and the exact sign-off lines. Never invent tracking numbers, dates or codes. Plain text, no subject line.',
    translate
      ? 'Return ONLY a JSON object, no markdown: {"body": "<the rewritten reply in the store language>", "draft_translation_en": "<English translation of the rewritten reply>"}'
      : 'Return only the rewritten email.',
  ].filter((part) => part !== '').join('\n');
}

function mockRevise(currentBody, instruction, store) {
  const name = String(store?.agent_name || '');
  const lines = String(currentBody || '').split('\n');
  let cut = lines.length;
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 5); i -= 1) {
    if (name && lines[i].includes(name)) { cut = i; if (i > 0 && /,\s*$/.test(lines[i - 1])) cut = i - 1; break; }
  }
  const head = lines.slice(0, cut).join('\n').trimEnd();
  const tail = lines.slice(cut).join('\n');
  return `${head}\n\n(Mock revision: ${instruction})${tail ? `\n\n${tail}` : ''}`;
}

// "Offer 50%" from a person is another rung of the store's own ladder. Code works out the amount,
// so the writer has it and the fact check knows it. Any other percentage stays unknown.
export function ladderStep(decision, facts, store, pct) {
  const steps = [Number(store?.ladder_first_pct ?? 30), Number(store?.ladder_label_pct ?? 50)];
  const refunded = (facts?.refunds || []).reduce((s, x) => s + (Number(x?.amount) || 0), 0);
  const paid = Math.max(0, (Number(facts?.paid_total) || 0) - refunded);
  const amount = Math.round(paid * Number(pct)) / 100;
  return { ...decision, action_type: Number(pct) === steps[1] ? 'offer_partial_refund_50' : 'offer_partial_refund_30', action: { ...(decision?.action || {}), type: 'offer', pct: Number(pct), amount, currency: facts?.currency } };
}
export function namedStep(decision, facts, store, instruction) {
  const steps = [Number(store?.ladder_first_pct ?? 30), Number(store?.ladder_label_pct ?? 50)];
  const said = [...new Set([...String(instruction || '').matchAll(/(\d{1,3})\s?%/g)].map((m) => Number(m[1])))];
  return facts?.found && said.length === 1 && steps.includes(said[0]) ? ladderStep(decision, facts, store, said[0]) : decision;
}

// Rewrite now through the API (Vertex/Gemini). `model` is injectable: async ({ system, user }) -> text.
export async function applyApiRevision(db, ticket, { instruction, now = Date.now(), model, revisionId = null } = {}) {
  const store = getCsStore(db, ticket.store_slug);
  if (!store) throw new ReviseError(404, 'Unknown store.');
  const current = latestDraft(db, ticket.id);
  if (!current) throw new ReviseError(400, 'No draft to revise yet.');
  const { facts, decision: planned, thread, messages } = inputs(db, ticket, store, now);
  const decision = namedStep(planned, facts, store, instruction);
  const history = listRevisions(db, ticket.id).filter((r) => r.status === 'done').map((r) => r.instruction).slice(-5);
  const translate = isNonEnglishLocale(store.locale);
  let text;
  let modelName;
  let source;
  let isMock = 0;
  if (model) {
    const system = buildSystemPrompt(store, { playbook: playbookText(db, store.store_slug) });
    const user = buildRevisePrompt({ decision, facts, store, thread, currentBody: current.body, instruction, history });
    text = await model({ system, user });
    modelName = 'injected';
    source = 'gemini';
  } else if (supportMockEnabled()) {
    const body = mockRevise(current.body, instruction, store);
    text = translate ? JSON.stringify({ body, draft_translation_en: `(mock English) ${body}` }) : body;
    modelName = 'mock';
    source = 'mock';
    isMock = 1;
  } else {
    const system = buildSystemPrompt(store, { playbook: playbookText(db, store.store_slug) });
    const user = buildRevisePrompt({ decision, facts, store, thread, currentBody: current.body, instruction, history });
    const result = await callWriter(db, { system, user, store });
    text = result.text;
    modelName = result.model;
    source = result.source || 'gemini';
  }
  const parsed = translate ? parseTranslatedDraft(text) : { body: String(text || '').trim(), draft_translation_en: null };
  if (!parsed.body) throw new ReviseError(502, 'The writer returned nothing.');
  const body = keepSignOff(parsed.body, current.body, store);
  const otherStores = listCsStores(db).filter((row) => row.store_slug !== store.store_slug);
  const qa = qaDraft(body, { decision, facts, store, otherStores, thread: messages });
  const draftId = insertDraft(db, ticket.id, { body, model: modelName, source, qa, translation: parsed.draft_translation_en || null, isMock, now });
  if (revisionId) {
    db.prepare(`UPDATE cs_revisions SET status = 'done', to_draft_id = ?, done_at = ?, source = ? WHERE id = ?`).run(draftId, iso(now), source === 'mock' ? 'mock' : 'api', revisionId);
  }
  if (ticket.draft_status === 'pending_claude') db.prepare(`UPDATE cs_tickets SET draft_status = 'drafted' WHERE id = ?`).run(ticket.id);
  return draftId;
}

export function claudeActive(db, now = Date.now()) {
  const cutoff = iso(now - CLAUDE_ACTIVE_MS);
  return Boolean(db.prepare('SELECT 1 FROM cs_tickets WHERE claude_claimed_at >= ? LIMIT 1').get(cutoff)
    || db.prepare(`SELECT 1 FROM cs_drafts WHERE draft_source = 'claude' AND created_at >= ? LIMIT 1`).get(cutoff));
}

// reviseDraft(db, id, { instruction, currentBody, actor, source, model, now })
//   -> { revision, draft, queued }
export async function reviseDraft(db, ticketId, { instruction, currentBody, actor = null, source, model, now = Date.now() } = {}) {
  const ticket = getTicket(db, ticketId);
  if (!ticket) throw new ReviseError(404, 'Ticket not found.');
  if (CLOSED.has(ticket.status)) throw new ReviseError(409, `Ticket is ${ticket.status}.`);
  const text = String(instruction || '').trim().slice(0, 500);
  if (!text) throw new ReviseError(400, 'Tell me what to change.');
  const store = getCsStore(db, ticket.store_slug);
  if (!store) throw new ReviseError(404, 'Unknown store.');
  let latest = latestDraft(db, ticket.id);
  if (!latest) throw new ReviseError(400, 'No draft to revise yet.');

  // The VA's own edits become a version first, so the revision builds on them.
  const edited = typeof currentBody === 'string' ? currentBody.trim() : '';
  if (edited && edited !== String(latest.body || '').trim()) {
    insertDraft(db, ticket.id, { body: edited, model: 'human', source: 'human', qa: { ok: Boolean(latest.qa_ok), reasons: latest.qa_reasons ? [latest.qa_reasons] : [] }, now });
    latest = latestDraft(db, ticket.id);
  }
  // A revision reopens an approved reply: it must be approved again, and any send-later is dropped.
  if (APPROVED.has(ticket.status)) {
    db.prepare(`UPDATE cs_tickets SET status = 'drafted', updated_at = ? WHERE id = ?`).run(iso(now), ticket.id);
    clearSchedule(db, ticket.id);
  }

  let mode = source || draftingSourceFor(db, store);
  if (mode === 'grok') mode = 'claude'; // same agent queue, a different agent drains it
  if (mode === 'claude_api') mode = 'api';
  if (mode === 'auto') mode = claudeActive(db, now) ? 'claude' : 'api';
  // A one-line change should not wait for the next scheduled agent run: when no agent
  // session is working right now and an API writer exists, rewrite it now.
  if (mode === 'claude' && !source && !claudeActive(db, now) && (model || apiWriterAvailable(db))) mode = 'api';
  const revisionId = Number(db.prepare(`INSERT INTO cs_revisions (ticket_id, instruction, source, status, from_draft_id, actor, created_at)
    VALUES (?, ?, ?, 'pending', ?, ?, ?)`).run(ticket.id, text, mode === 'claude' ? 'claude' : 'api', latest.id, actor, iso(now)).lastInsertRowid);
  logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'revise_requested', detail: `${mode}: ${text}`, now });

  if (mode === 'claude') {
    enqueueForClaude(db, ticket.id, { request: 'revise', instruction: text, now });
    return { revision: revisionRow(db, revisionId), draft: latestDraft(db, ticket.id), queued: true };
  }
  try {
    await applyApiRevision(db, getTicket(db, ticket.id), { instruction: text, now, model, revisionId });
  } catch (error) {
    db.prepare(`UPDATE cs_revisions SET status = 'failed', error = ?, done_at = ? WHERE id = ?`).run(String(error.message).slice(0, 300), iso(now), revisionId);
    logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'revise_failed', detail: error.message, now });
    throw error instanceof ReviseError ? error : new ReviseError(502, `Revision failed: ${error.message}`);
  }
  return { revision: revisionRow(db, revisionId), draft: latestDraft(db, ticket.id), queued: false };
}

function revisionRow(db, id) {
  const row = db.prepare('SELECT * FROM cs_revisions WHERE id = ?').get(id);
  return row ? { ...row } : null;
}

// Undo: bring back the version the latest finished revision started from, as a new version.
export function undoRevision(db, ticketId, { now = Date.now() } = {}) {
  const ticket = getTicket(db, ticketId);
  if (!ticket) throw new ReviseError(404, 'Ticket not found.');
  if (CLOSED.has(ticket.status)) throw new ReviseError(409, `Ticket is ${ticket.status}.`);
  const latest = latestDraft(db, ticket.id);
  const revision = db.prepare(`SELECT * FROM cs_revisions WHERE ticket_id = ? AND status = 'done' ORDER BY id DESC LIMIT 1`).get(ticket.id);
  if (!revision || !latest || revision.to_draft_id !== latest.id) throw new ReviseError(409, 'Nothing to undo.');
  const previous = db.prepare('SELECT * FROM cs_drafts WHERE id = ?').get(revision.from_draft_id);
  if (!previous) throw new ReviseError(409, 'The earlier version is gone.');
  insertDraft(db, ticket.id, {
    body: previous.body, model: previous.model, source: previous.draft_source || 'gemini',
    qa: { ok: Boolean(previous.qa_ok), reasons: previous.qa_reasons ? [previous.qa_reasons] : [] },
    translation: previous.draft_translation_en || null, isMock: previous.is_mock, now,
  });
  if (APPROVED.has(ticket.status)) {
    db.prepare(`UPDATE cs_tickets SET status = 'drafted', updated_at = ? WHERE id = ?`).run(iso(now), ticket.id);
    clearSchedule(db, ticket.id);
  }
  db.prepare(`UPDATE cs_revisions SET status = 'undone' WHERE id = ?`).run(revision.id);
  logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'revise_undone', detail: `revision ${revision.id}`, now });
  return { draft: latestDraft(db, ticket.id) };
}
