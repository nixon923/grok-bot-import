// Claude drafting queue. New tickets wait (draft_status = 'pending_claude') for a
// Claude session to pull them with full context and post a draft back. After
// SUPPORT_CLAUDE_FALLBACK_MINUTES the Gemini path drafts instead, so nothing sits.
// Drafting only: nothing here sends, approves, marks spam or changes the offer.
import { caseInputs, foldRepeats, onlyPrimaries } from './person.js';
import { draftReply } from './draft.js';
import { draftingSourceFor, playbookText } from './deskSettings.js';
import { decide } from './policy.js';
import { isNonEnglishLocale, languageOf, matchNote, orderSummary, PROMPT_VERSION, stripQuoted, threadFromRows } from './prompts.js';
import { qaDraft } from './qa.js';
import { edgeFlags } from './desk.js';
import { refreshTicketFacts } from './facts.js';
import { activeOrderCheck } from './orderCheck.js';
import { STYLE_RULES } from './prompts.js';
import { cleanEmailText } from './cleanText.js';
import { chargebackRisk, handleGuide } from './approach.js';
import { customerTrust, trustInstruction } from './trust.js';
import { offersFor } from './refunds.js';
import { getCsStore, listCsStores, storeDisplayName } from './schema.js';

export class ClaudeQueueError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const CLOSED = new Set(['sent', 'closed', 'spam']);
const HUMAN_APPROVED = new Set(['approved', 'qa_approved', 'qa_hold']);
// Waiting for a writer. A closed one is not, and an older email of the same person never is:
// the reply to their newest email covers it (person.js), so no tokens go into it twice.
const WAITING = `draft_status = 'pending_claude' AND status NOT IN ('sent', 'closed', 'spam')`;
const BODY_CAP = 6000;
const THREAD_CAP = 20000;

export const WORKER_INSTRUCTIONS = [
  'Read the WHOLE thread first (direction "in" = the customer, "out" = our earlier replies; other_email = they sent it as a separate email) and answer the latest customer message plus anything still open in the others: one reply covers them all. Never ask for something they already gave, never repeat our last reply, never re-offer what they refused.',
  'Follow style_guide exactly: greeting, warm opener that names how they feel, what we found (order number + item + status), the answer (numbered options with amounts when there are 2+), the next step, a warm close, the two-line sign-off. Usually 90-180 words; complete and well structured, never curt.',
  'Use order_summary (live from Shopify). If match_note says the order was found by email, name the order number and item(s) so they can confirm it; do NOT ask for the order number. If order_summary shows a refund or cancellation, confirm it with the date and amount and offer nothing new. return_window says whether returns are still open (30 days after delivery).',
  'Never say a chargeback is open unless order_summary.open_chargeback is true; a threat gets a fast, kind fix of their real problem.',
  'When how_to_handle is given, follow it: it is the playbook for this kind of customer (angry, threatening, said no to an offer, waited too long). When customer_trust is given, push back as it says and never mention it.',
  'Reply in the store/customer language; follow the playbook and the decision. Never change the offer, amounts, codes or dates.',
  'For non-English tickets fill customer_translation_en and draft_translation_en.',
  'Flags like [ESCALATE]/[HIGH RISK] and the supplier WhatsApp block never go in the email: use needs_manager, manager_reason and supplier_note (supplier_note in English only; the desk writes the supplier message itself once the customer has answered).',
  'Never ask the customer to post anything to China or mention the supplier. Damaged, wrong, missing or lost: nothing is sent back; ask for a photo (not for lost parcels) and whether they want a replacement or money back. Only then: a replacement is never offered for a size, fit, style or change-of-mind request, and never called free. Those get three options: keep it with money back, exchange (fastest: return it and place a new order; otherwise we ship the new size once the return has arrived), or return for a refund.',
  'Drafts are for human approval only. Never send, refund or approve anything. Pass agent: "grok" in cs_submit_draft if you are Grok Bot.',
].join(' ');

const iso = (ms) => new Date(ms).toISOString();

// v6: chargeback risk + the matching playbook tips, so the writer handles objections and anger well.
function handling(ticket, facts, messages, store, db, now) {
  const offers = offersFor(db, ticket.id);
  const risk = chargebackRisk({ ticket, facts, messages, offers, store, now });
  const guide = handleGuide({ ticket, facts, messages, offers, risk, flags: edgeFlags({ ticket, facts, messages, store, now }) });
  const trust = customerTrust(db, ticket, { facts, messages, now });
  return {
    ...(trust.level !== 'normal' ? { customer_trust: trustInstruction(trust) } : {}),
    chargeback_risk: `${risk.level}${risk.reasons.length ? `: ${risk.reasons.join('; ')}` : ''}`,
    ...(guide ? { how_to_handle: `${guide.title}. ${guide.tips.join(' ')}` } : {}),
  };
}

function event(db, { ticketId = null, storeSlug = null, kind, detail = '', now = Date.now() }) {
  db.prepare('INSERT INTO cs_events (ticket_id, store_slug, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(ticketId, storeSlug, kind, String(detail).slice(0, 500), iso(now));
}

function getTicket(db, id) {
  const row = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(id));
  return row ? { ...row } : null;
}

function latestDraft(db, ticketId) {
  const row = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticketId);
  return row ? { ...row } : null;
}

export function claudeDraftsEnabled() {
  return String(process.env.SUPPORT_CLAUDE_DRAFTS ?? '1').trim() !== '0';
}

export function fallbackMinutes(db = null) {
  if (db) {
    const stored = Number(db.prepare(`SELECT value FROM cs_settings WHERE key = 'agent_wait_minutes'`).get()?.value);
    if (Number.isFinite(stored) && stored >= 5) return Math.floor(stored);
  }
  const n = Number(String(process.env.SUPPORT_CLAUDE_FALLBACK_MINUTES ?? '').trim());
  if (!Number.isFinite(n) || n <= 0) return 30;
  return Math.max(5, Math.floor(n));
}

// Whether a fresh ticket for this store waits for Claude instead of drafting now.
export function shouldQueueForClaude(store, { mock = false, claudeQueue = false, db = null, now = Date.now() } = {}) {
  if (!claudeDraftsEnabled()) return false;
  if (!store || Number(store.claude_drafting ?? 1) === 0) return false;
  if (db) {
    // "Who writes replies": API choices write at once; auto queues only while an agent is working.
    const source = draftingSourceFor(db, store);
    if (source === 'api' || source === 'claude_api') return false;
    if (source === 'auto' && !agentActive(db, now)) return false;
  }
  if (mock) return claudeQueue === true || String(process.env.SUPPORT_CLAUDE_QUEUE_IN_MOCK || '').trim() === '1';
  return true;
}

// An agent (Claude or Grok over MCP) pulled or wrote a draft in the last hour.
export function agentActive(db, now = Date.now()) {
  const cutoff = iso(now - 60 * 60 * 1000);
  return Boolean(db.prepare('SELECT 1 FROM cs_tickets WHERE claude_claimed_at >= ? LIMIT 1').get(cutoff)
    || db.prepare(`SELECT 1 FROM cs_drafts WHERE draft_source = 'claude' AND created_at >= ? LIMIT 1`).get(cutoff));
}

export function draftSourceOf(draft) {
  if (draft?.is_mock) return 'mock';
  if (draft?.model === 'template-fallback') return 'template';
  return 'gemini';
}

export function enqueueForClaude(db, ticketId, { request = 'new', instruction = null, now = Date.now() } = {}) {
  const ticket = getTicket(db, ticketId);
  if (!ticket) throw new ClaudeQueueError(404, 'Ticket not found.');
  db.prepare(`UPDATE cs_tickets SET draft_status = 'pending_claude', claude_queued_at = ?, claude_claimed_at = NULL,
      claude_request = ?, claude_instruction = ?, updated_at = ? WHERE id = ?`)
    .run(iso(now), request, instruction || null, iso(now), ticket.id);
  event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'claude_queued', detail: request, now });
  return getTicket(db, ticket.id);
}

export function queueForClaudeManually(db, ticketId, { instruction = '', now = Date.now() } = {}) {
  const ticket = getTicket(db, ticketId);
  if (!ticket) throw new ClaudeQueueError(404, 'Ticket not found.');
  if (CLOSED.has(ticket.status)) throw new ClaudeQueueError(409, `Cannot queue a ticket in '${ticket.status}'.`);
  return enqueueForClaude(db, ticket.id, { request: 'manual', instruction: String(instruction || '').trim().slice(0, 300), now });
}

// Inputs the policy engine needs, rebuilt from what the ticket already stores.
function draftInputs(db, ticket, store, now) {
  const { messages, facts, text } = caseInputs(db, ticket, { now });
  const decision = decide({ text, facts, store, now, orderCheck: activeOrderCheck(db, ticket.id), messages });
  const threadText = threadFromRows(messages, ticket, store);
  return { messages, facts, decision, threadText };
}

function threadFor(messages) {
  const names = (m) => { try { return JSON.parse(m.attachments_json || '[]').map((a) => a.filename).filter(Boolean); } catch { return []; } };
  const items = foldRepeats(messages).map((m) => ({
    direction: m.direction === 'out' ? 'out' : 'in',
    who: m.direction === 'out' ? 'us' : 'customer',
    from: m.from_email || '',
    sent_at: m.sent_at || m.created_at,
    body: stripQuoted(cleanEmailText(m.body_text)).slice(0, BODY_CAP),
    ...(m.other_subject ? { other_email: m.other_subject } : {}),
    ...(m.times ? { sent_times: m.times } : {}),
    ...(names(m).length ? { attachments: names(m) } : {}),
  }));
  let budget = THREAD_CAP;
  const kept = [];
  for (let i = items.length - 1; i >= 0 && budget > 0; i -= 1) { // newest first, drop the oldest on overflow
    const item = items[i];
    if (item.body.length > budget) item.body = item.body.slice(0, budget);
    budget -= item.body.length;
    kept.push(item);
  }
  return kept.reverse();
}

// Same as listPendingForClaude, after re-reading each ticket's order from Shopify so the
// agent never drafts "please send your order number" for an order we can find.
export async function listPendingForAgent(db, { store, limit = 20, now = Date.now(), lookupFor } = {}) {
  const cap = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 20));
  const args = [];
  let where = WAITING;
  if (store) { where += ' AND store_slug = ?'; args.push(String(store)); }
  const rows = onlyPrimaries(db, db.prepare(`SELECT * FROM cs_tickets WHERE ${where} ORDER BY claude_queued_at ASC, id ASC`).all(...args), { now }).slice(0, cap);
  for (const row of rows) await refreshTicketFacts(db, { ...row }, { now, lookupFor });
  return listPendingForClaude(db, { store, limit: cap, now });
}

export function listPendingForClaude(db, { store, limit = 20, now = Date.now() } = {}) {
  const cap = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 20));
  const args = [];
  let where = WAITING;
  if (store) { where += ' AND store_slug = ?'; args.push(String(store)); }
  const rows = onlyPrimaries(db, db.prepare(`SELECT * FROM cs_tickets WHERE ${where} ORDER BY claude_queued_at ASC, id ASC`).all(...args), { now }).slice(0, cap);
  const claim = db.prepare('UPDATE cs_tickets SET claude_claimed_at = ? WHERE id = ?');
  const tickets = [];
  for (const row of rows) {
    const ticket = { ...row };
    const storeRow = getCsStore(db, ticket.store_slug);
    if (!storeRow) continue;
    const { messages, facts, decision } = draftInputs(db, ticket, storeRow, now);
    const draft = latestDraft(db, ticket.id);
    tickets.push({
      ticket_id: ticket.id,
      store_slug: ticket.store_slug,
      status: ticket.status,
      subject: ticket.subject || '',
      customer_name: ticket.customer_name || '',
      customer_email: ticket.customer_email || '',
      last_inbound_at: ticket.last_inbound_at,
      claude_queued_at: ticket.claude_queued_at,
      claude_request: ticket.claude_request,
      reviewer_instruction: ticket.claude_instruction || '',
      thread: threadFor(messages),
      order: facts || { found: false },
      order_summary: orderSummary(facts, storeRow),
      match_note: matchNote(facts),
      flags: edgeFlags({ ticket, facts, messages, store: storeRow, now }).map((f) => f.label),
      ...handling(ticket, facts, messages, storeRow, db, now),
      customer_other_tickets: ticket.customer_email
        ? db.prepare(`SELECT id, subject, status, last_inbound_at FROM cs_tickets WHERE customer_email = ? AND id != ? ORDER BY last_inbound_at DESC LIMIT 8`).all(ticket.customer_email, ticket.id)
          .filter((r) => !messages.some((m) => m.ticket_id === r.id)).slice(0, 5).map((r) => ({ ...r }))
        : [],
      notes: db.prepare('SELECT author, body, created_at FROM cs_notes WHERE ticket_id = ? ORDER BY id').all(ticket.id).map((r) => ({ ...r })),
      decision: {
        intent: decision.intent,
        action_type: decision.action_type,
        action: decision.action || { type: 'none' },
        risk: decision.risk || 'none',
        template_key: decision.template_key,
        reason: decision.reason,
        allowed: decision.allowed,
      },
      store: {
        display_name: storeDisplayName(storeRow),
        locale: storeRow.locale,
        language: languageOf(storeRow.locale),
        non_english: isNonEnglishLocale(storeRow.locale),
        currency: storeRow.currency,
        agent_name: storeRow.agent_name,
        signature: storeRow.signature,
        return_address: storeRow.return_address || '',
        refund_policy_url: storeRow.refund_policy_url || '',
        ships_from_statement: storeRow.ships_from_statement || '',
        delay_code: storeRow.delay_code,
        delay_code_pct: storeRow.delay_code_pct,
      },
      current_draft: draft ? { body: draft.body, source: draft.draft_source || null } : null,
      ...(ticket.claude_request === 'revise' ? {
        revise: {
          instruction: ticket.claude_instruction || '',
          earlier: db.prepare(`SELECT instruction FROM cs_revisions WHERE ticket_id = ? AND status = 'done' ORDER BY id DESC LIMIT 5`).all(ticket.id).map((r) => r.instruction).reverse(),
          how: 'Rewrite current_draft so it follows the instruction; keep language, tone and the sign-off. For non-English stores also send draft_translation_en.',
        },
      } : {}),
    });
    claim.run(iso(now), ticket.id);
  }
  return { tickets, playbook: playbookText(db, store ? String(store) : null), instructions: WORKER_INSTRUCTIONS, style_guide: STYLE_RULES };
}

function clean(value, max) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
}

function humanEdited(db, ticketId, draft) {
  if (!draft) return false;
  return Boolean(db.prepare(`SELECT 1 FROM cs_reviews WHERE ticket_id = ? AND decision = 'approve' AND edited_body IS NOT NULL AND edited_body != ''
    AND (draft_id = ? OR draft_id IS NULL)`).get(ticketId, draft.id));
}

const PLACEHOLDER = /\{\{[^}]*\}\}|\[[A-Za-z][A-Za-z ]{1,30}\]|\[(?:ESCALATE|HIGH RISK|SUPPLIER WHATSAPP|SKIP)\b/i;

export function submitClaudeDraft(db, ticketId, payload = {}, { now = Date.now() } = {}) {
  const ticket = getTicket(db, ticketId);
  if (!ticket) throw new ClaudeQueueError(404, 'Ticket not found.');
  const body = String(payload.body ?? '').trim();
  if (!body || body.length > 8000) throw new ClaudeQueueError(400, 'body is required (1-8000 characters).');
  if (PLACEHOLDER.test(body)) throw new ClaudeQueueError(400, 'body has an unresolved placeholder or flag; fill it in or move flags to needs_manager / supplier_note.');
  if (CLOSED.has(ticket.status)) throw new ClaudeQueueError(409, `Ticket is '${ticket.status}'.`);
  if (HUMAN_APPROVED.has(ticket.status)) throw new ClaudeQueueError(409, `Ticket is '${ticket.status}': a human already approved it.`);
  const latest = latestDraft(db, ticket.id);
  if (humanEdited(db, ticket.id, latest)) throw new ClaudeQueueError(409, 'A human edited the current draft.');
  if (latest?.draft_source === 'claude' && ticket.draft_status !== 'pending_claude') throw new ClaudeQueueError(409, 'A Claude draft was already submitted.');

  const store = getCsStore(db, ticket.store_slug);
  if (!store) throw new ClaudeQueueError(404, 'Unknown store.');
  const { messages, facts, decision } = draftInputs(db, ticket, store, now);
  const otherStores = listCsStores(db).filter((row) => row.store_slug !== store.store_slug);
  const qa = qaDraft(body, { decision, facts, store, otherStores, thread: messages });
  const translation = clean(payload.draft_translation_en, 8000);
  const version = (db.prepare('SELECT MAX(version) AS v FROM cs_drafts WHERE ticket_id = ?').get(ticket.id)?.v || 0) + 1;
  const draftId = Number(db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, prompt_version, qa_ok, qa_reasons, is_mock, draft_source, draft_translation_en, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'claude', ?, ?)`)
    .run(ticket.id, version, body, payload.agent === 'grok' ? 'grok' : 'claude', PROMPT_VERSION, qa.ok ? 1 : 0, qa.reasons.join('; ') || null, translation, iso(now)).lastInsertRowid);

  const sets = ['draft_status = ?', 'updated_at = ?'];
  const args = ['drafted', iso(now)];
  const setField = (column, value) => { sets.push(`${column} = ?`); args.push(value); };
  if (payload.customer_language !== undefined) setField('customer_language', clean(payload.customer_language, 40));
  if (payload.customer_translation_en !== undefined) {
    const customerTranslation = clean(payload.customer_translation_en, 8000);
    setField('customer_translation_en', customerTranslation);
    // R91: the side-by-side view reads the translation off the latest inbound message.
    const lastIn = db.prepare(`SELECT id FROM cs_messages WHERE ticket_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1`).get(ticket.id);
    if (lastIn) db.prepare('UPDATE cs_messages SET translation_en = ? WHERE id = ?').run(customerTranslation, lastIn.id);
  }
  if (payload.is_spam !== undefined) setField('claude_is_spam', payload.is_spam ? 1 : 0);
  if (payload.needs_manager !== undefined) {
    setField('needs_manager', payload.needs_manager ? 1 : 0);
    setField('manager_reason', payload.needs_manager ? clean(payload.manager_reason, 500) : null);
  }
  if (payload.supplier_note !== undefined) setField('claude_supplier_note', clean(payload.supplier_note, 2000));
  const claudeIntent = clean(payload.intent, 40);
  if (claudeIntent && ticket.intent === 'OTHER') {
    setField('intent', claudeIntent);
    setField('intent_source', 'claude');
    const confidence = Number(payload.confidence);
    if (Number.isFinite(confidence)) setField('confidence', Math.min(1, Math.max(0, confidence)));
  }
  db.prepare(`UPDATE cs_tickets SET ${sets.join(', ')} WHERE id = ?`).run(...args, ticket.id);
  if (ticket.claude_request === 'revise') {
    db.prepare(`UPDATE cs_revisions SET status = 'done', to_draft_id = ?, done_at = ? WHERE ticket_id = ? AND status = 'pending'`).run(draftId, iso(now), ticket.id);
  }
  event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'claude_drafted', detail: `v${version}`, now });
  return { ticket_id: ticket.id, draft_id: draftId, version, qa_ok: qa.ok, qa_reasons: qa.reasons, draft_status: 'drafted', sent: false };
}

// Gemini takes over for tickets that waited too long. Idempotent; never overwrites
// a Claude draft or anything a human touched. `draft` is injectable for tests.
export async function runClaudeFallback(db, { now = Date.now(), draft = draftReply, revise, onDrafted } = {}) {
  const cutoff = iso(now - fallbackMinutes(db) * 60000);
  const rows = onlyPrimaries(db, db.prepare(`SELECT * FROM cs_tickets WHERE draft_status = 'pending_claude' AND claude_queued_at <= ? ORDER BY claude_queued_at ASC, id ASC`).all(cutoff), { now });
  const result = { drafted: 0, skipped: 0 };
  for (const row of rows) {
    const ticket = { ...row };
    const latest = latestDraft(db, ticket.id);
    const settle = (status) => db.prepare('UPDATE cs_tickets SET draft_status = ? WHERE id = ?').run(status, ticket.id);
    if (CLOSED.has(ticket.status) || HUMAN_APPROVED.has(ticket.status)) {
      settle(latest ? 'drafted' : null);
      result.skipped += 1;
      continue;
    }
    if ((latest?.draft_source === 'claude' && latest.created_at >= ticket.claude_queued_at) || humanEdited(db, ticket.id, latest)) {
      settle('drafted');
      result.skipped += 1;
      continue;
    }
    const store = getCsStore(db, ticket.store_slug);
    if (!store) { result.skipped += 1; continue; }
    if (ticket.claude_request === 'revise' && latest) {
      // A revise Claude did not pick up in time: the API applies the same instruction.
      try {
        const pending = db.prepare(`SELECT id FROM cs_revisions WHERE ticket_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1`).get(ticket.id);
        const apply = revise || (await import('./revise.js')).applyApiRevision;
        await apply(db, ticket, { instruction: ticket.claude_instruction || '', now, revisionId: pending?.id || null });
        settle('drafted');
        db.prepare(`UPDATE cs_revisions SET status = 'failed', error = 'superseded', done_at = ? WHERE ticket_id = ? AND status = 'pending'`).run(iso(now), ticket.id);
        event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'claude_fallback', detail: 'revise', now });
        result.drafted += 1;
      } catch (error) {
        event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'claude_fallback_error', detail: error.message, now });
        result.skipped += 1;
      }
      continue;
    }
    try {
      await refreshTicketFacts(db, ticket, { now });
      const { facts, decision, threadText } = draftInputs(db, getTicket(db, ticket.id), store, now);
      const out = await draft(db, { store, decision, facts, thread: threadText, instruction: ticket.claude_instruction || '' });
      const version = (db.prepare('SELECT MAX(version) AS v FROM cs_drafts WHERE ticket_id = ?').get(ticket.id)?.v || 0) + 1;
      db.prepare(`INSERT INTO cs_drafts (ticket_id, version, body, model, prompt_version, qa_ok, qa_reasons, is_mock, draft_source, draft_translation_en, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(ticket.id, version, out.body, out.model, out.prompt_version, out.qa_ok, out.qa_reasons || null, out.is_mock, draftSourceOf(out), out.draft_translation_en || null, iso(now));
      if (out.customer_translation_en && !ticket.customer_translation_en) {
        db.prepare('UPDATE cs_tickets SET customer_translation_en = ? WHERE id = ?').run(String(out.customer_translation_en).slice(0, 8000), ticket.id);
      }
      if (out.customer_translation_en) {
        db.prepare(`UPDATE cs_messages SET translation_en = ? WHERE id = (SELECT MAX(id) FROM cs_messages WHERE ticket_id = ? AND direction = 'in')`)
          .run(String(out.customer_translation_en).slice(0, 8000), ticket.id);
      }
      settle('drafted');
      event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'claude_fallback', detail: draftSourceOf(out), now });
      result.drafted += 1;
      await onDrafted?.(ticket.id); // the scheduler hooks the optional per-store follow-up here
    } catch (error) {
      event(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'claude_fallback_error', detail: error.message, now });
      result.skipped += 1;
    }
  }
  return result;
}

export function claudeQueueStatus(db, { now = Date.now() } = {}) {
  const since = iso(now - 86400000);
  return {
    enabled: claudeDraftsEnabled(),
    fallback_minutes: fallbackMinutes(db),
    agent_active: agentActive(db, now),
    last_agent_at: db.prepare(`SELECT MAX(at) AS at FROM (SELECT MAX(claude_claimed_at) AS at FROM cs_tickets UNION ALL SELECT MAX(created_at) FROM cs_drafts WHERE draft_source = 'claude')`).get()?.at || null,
    pending: onlyPrimaries(db, db.prepare(`SELECT * FROM cs_tickets WHERE ${WAITING}`).all(), { now }).length,
    drafted_by_claude_24h: db.prepare(`SELECT COUNT(*) AS n FROM cs_drafts WHERE draft_source = 'claude' AND created_at >= ?`).get(since).n,
    fallback_24h: db.prepare(`SELECT COUNT(*) AS n FROM cs_events WHERE kind = 'claude_fallback' AND created_at >= ?`).get(since).n,
  };
}
