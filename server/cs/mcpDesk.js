// R99 MCP tools for the CS manager bot, Claude and Grok Bot. Same connector and auth
// as the other MCP tools. Compact payloads. None of these can issue a refund or cancel an
// order: those stay human clicks in the desk. One tool sends email (v7 cs_send_reviewed): only
// the draft versions the owner approved in chat, only with CS_MCP_SEND=1 set on the server.
import { caseInputs } from './person.js';
import { sortItems } from './items.js';
import { activeOrderCheck } from './orderCheck.js';
import { z } from 'zod';
import { deskTicket } from './deskRoutes.js';
import { computeDeskMetrics } from './deskMetrics.js';
import { listDeskTickets, DESK_VIEWS } from './desk.js';
import {
  getSettings, listChanges, listPlaybookRules, MANAGER_STORE_FIELDS, updateSettings, updateStoreLogged, upsertPlaybookRule,
} from './deskSettings.js';
import { insertDraft, reviseDraft } from './revise.js';
import { qaDraft } from './qa.js';
import { decide } from './policy.js';
import { getCsStore, listCsStores, storeDisplayName } from './schema.js';
import { deskSummary } from './summary.js';
import { listSkips } from './run.js';
import { deskHealth } from './desk.js';
import { claudeQueueStatus } from './claudeQueue.js';
import { orderSummary, stripQuoted } from './prompts.js';
import { supportMockEnabled } from './mock.js';
import { managerBatch } from './manager.js';
import { findCase, writeCase } from './outreach.js';
import { SUPPLIER_ASKS } from './supplierText.js';
import { answerOwner, markSupplierSent, qaSubmit, reviewSheet, sendReviewed } from './review.js';

const STORE_KEYS = Object.keys(MANAGER_STORE_FIELDS);

function compactStore(s) {
  const out = { store_slug: s.store_slug, name: storeDisplayName(s) };
  for (const key of STORE_KEYS) out[key] = s[key] ?? null;
  return out;
}

export function csGetSettings(db, { store } = {}) {
  const stores = listCsStores(db).filter((s) => !store || s.store_slug === store);
  return { global: getSettings(db), stores: stores.map(compactStore), editable_store_fields: STORE_KEYS };
}

export function csUpdateSettings(db, { store, changes = {}, actor = 'mcp' } = {}) {
  const globalPatch = {};
  const storePatch = {};
  for (const [key, value] of Object.entries(changes)) {
    if (key === 'drafting_source' && store) storePatch[key] = value;
    else if (['drafting_source', 'poll_minutes', 'agent_wait_minutes'].includes(key)) globalPatch[key] = value;
    else if (STORE_KEYS.includes(key)) storePatch[key] = value;
    else throw new Error(`Unknown setting: ${key}`);
  }
  const changed = [];
  if (Object.keys(globalPatch).length) {
    const out = updateSettings(db, globalPatch, { actor, source: 'mcp' });
    if (out.error) throw new Error(out.error);
    changed.push(...out.changed);
  }
  if (Object.keys(storePatch).length) {
    if (!store) throw new Error('store is required for per-store settings.');
    const out = updateStoreLogged(db, store, storePatch, { actor, source: 'mcp' });
    if (out.error) throw new Error(out.error);
    changed.push(...out.changed.map((f) => `${store}.${f}`));
  }
  return { changed, ...csGetSettings(db, { store }) };
}

export function csGetPlaybook(db, { store } = {}) {
  return { rules: listPlaybookRules(db, { store: store || null }).map((r) => ({ id: r.id, store_slug: r.store_slug, title: r.title, enabled: r.enabled, body: r.body })) };
}

export function csUpdatePlaybookRule(db, input = {}, actor = 'mcp') {
  const out = upsertPlaybookRule(db, input, { actor, source: 'mcp' });
  if (out.error) throw new Error(out.error);
  return out;
}

export function csListTickets(db, { view = 'open', store, limit = 30, offset = 0 } = {}) {
  const list = listDeskTickets(db, { view, store, limit: Math.min(100, limit), offset });
  return {
    total: list.total,
    tickets: list.tickets.map((t) => ({ id: t.id, store: t.store_slug, status: t.status, wait: t.wait.label, late: t.wait.late, intent: t.intent, next: t.dot, subject: t.subject.slice(0, 80) })),
  };
}

export function csGetTicket(db, id) {
  const full = deskTicket(db, id);
  if (!full) throw new Error('Ticket not found.');
  const { ticket, store, messages, draft } = full;
  const facts = ticket.facts || {};
  return {
    id: ticket.id,
    store: store?.store_slug,
    locale: store?.locale,
    status: ticket.status,
    intent: ticket.intent,
    wait: full.wait.label,
    flags: full.flags.map((f) => f.label),
    chargeback_risk: `${full.risk.level}${full.risk.reasons.length ? `: ${full.risk.reasons.join('; ')}` : ''}`,
    how_to_handle: full.guide ? `${full.guide.title}. ${full.guide.tips.join(' ')}` : null,
    story: full.story.map((e) => `${e.date} ${e.text}`),
    safety: full.safety.text,
    wants: ticket.intent_plain,
    steps: (full.steps || []).map((s) => `${s.done ? '[x]' : '[ ]'} ${s.label}`),
    thread: messages.slice(-14).map((m) => ({ who: m.direction === 'out' ? 'us' : 'customer', at: m.sent_at || m.created_at, body: stripQuoted(String(m.body_text || '')).slice(0, 3000), attachments: (m.attachments || []).map((a) => a.filename), en: m.translation_en ? String(m.translation_en).slice(0, 1500) : undefined })),
    order_summary: orderSummary(facts, store),
    draft: draft ? { version: draft.version, source: draft.draft_source, body: draft.body, en: draft.draft_translation_en || undefined, qa: draft.qa_ok ? 'ok' : draft.qa_reasons } : null,
    order: facts.found ? {
      number: facts.order_number, total: facts.paid_total, currency: facts.currency, payment: facts.financial_status, fulfilment: facts.fulfillment_status,
      tracking: facts.tracking?.number || null, delivered: facts.delivered_at || null, dispute: Boolean(facts.has_open_dispute),
      items: sortItems(facts.line_items).map((i) => `${i.qty}x ${i.title}`).slice(0, 6),
    } : null,
    refund_options: full.refund.options.map((o) => o.label),
    ...(full.order_check ? { order_email: { status: full.order_check.status_text, proof_for_a_dispute: full.order_check.evidence } } : {}),
    revisions: full.revisions.slice(-5).map((r) => ({ instruction: r.instruction, status: r.status })),
  };
}

// With body: the caller already rewrote it, save it as the new version. Without: queue or apply.
export async function csReviseDraft(db, { ticket_id: ticketId, instruction, body, draft_translation_en: translation }) {
  if (body) {
    const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(ticketId));
    if (!ticket) throw new Error('Ticket not found.');
    if (['sent', 'closed', 'spam'].includes(ticket.status)) throw new Error(`Ticket is ${ticket.status}.`);
    const store = getCsStore(db, ticket.store_slug);
    // v5: decide from the customer's last message (subject alone misread "AH1409 order number").
    const { messages: rows, facts, text } = caseInputs(db, { ...ticket });
    const decision = decide({ text, facts, store, orderCheck: activeOrderCheck(db, ticket.id), messages: rows });
    const qa = qaDraft(body, { decision, facts, store, thread: rows, otherStores: listCsStores(db).filter((s) => s.store_slug !== store.store_slug) });
    const from = db.prepare('SELECT id FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticket.id);
    const draftId = insertDraft(db, ticket.id, { body: String(body).slice(0, 8000), model: 'mcp', source: 'claude', qa, translation: translation || null });
    db.prepare(`INSERT INTO cs_revisions (ticket_id, instruction, source, status, from_draft_id, to_draft_id, actor, created_at, done_at)
      VALUES (?, ?, 'mcp', 'done', ?, ?, 'mcp', ?, ?)`).run(ticket.id, String(instruction || 'rewritten via MCP').slice(0, 500), from?.id || null, draftId, new Date().toISOString(), new Date().toISOString());
    if (['approved', 'qa_approved', 'qa_hold'].includes(ticket.status)) db.prepare(`UPDATE cs_tickets SET status = 'drafted', scheduled_send_at = NULL WHERE id = ?`).run(ticket.id);
    return { draft_id: draftId, qa_ok: qa.ok, qa_reasons: qa.reasons, sent: false };
  }
  const out = await reviseDraft(db, ticketId, { instruction, actor: 'mcp' });
  return { queued: out.queued, revision_status: out.revision?.status, draft_version: out.draft?.version, sent: false };
}

const ok = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result) }] });
const err = (message) => ({ content: [{ type: 'text', text: JSON.stringify({ error: message }) }], isError: true });
const wrap = (fn) => async (args) => {
  try { return ok(await fn(args || {})); } catch (e) { return err(e.message); }
};

// Tool name -> [description, zod shape, handler(db)]. Exported so tests can prove what exists.
export function csDeskToolDefs(db) {
  return {
    cs_get_settings: ['Customer support: read global desk settings (drafting source, inbox check minutes) and per-store settings.', { store: z.string().optional() }, wrap(({ store }) => csGetSettings(db, { store }))],
    cs_update_settings: [
      `Customer support: change settings (logged, undoable). Global: drafting_source (claude|grok = agent session over this connector, claude_api = Anthropic key, api = Vertex/Gemini, auto), poll_minutes (0=off), agent_wait_minutes (how long tickets wait for an agent before the API writes them). Per store (pass store): ${STORE_KEYS.join(', ')}. Cannot send, refund or cancel.`,
      { store: z.string().optional(), changes: z.record(z.string(), z.any()) },
      wrap(({ store, changes }) => csUpdateSettings(db, { store, changes })),
    ],
    cs_get_playbook: ['Customer support: the playbook rules drafting follows (global + store overrides).', { store: z.string().optional() }, wrap(({ store }) => csGetPlaybook(db, { store }))],
    cs_update_playbook_rule: [
      'Customer support: add (no id), edit or disable (enabled:false) a playbook rule. Logged and undoable. Pass store for a store-only override.',
      { id: z.number().int().positive().optional(), store_slug: z.string().optional(), title: z.string().max(120).optional(), body: z.string().max(16000).optional(), enabled: z.boolean().optional() },
      wrap((input) => csUpdatePlaybookRule(db, input)),
    ],
    cs_list_changes: ['Customer support: the settings/playbook change log, newest first.', { limit: z.number().int().min(1).max(200).optional() }, wrap(({ limit }) => ({ changes: listChanges(db, { limit }) }))],
    cs_list_tickets: [
      'Customer support: compact ticket list (id, store, status, waiting time, intent, next step). view: open (default, oldest first), snoozed, scheduled, escalated, spam, closed, all.',
      { view: z.enum(DESK_VIEWS).optional(), store: z.string().optional(), limit: z.number().int().min(1).max(100).optional(), offset: z.number().int().min(0).optional() },
      wrap((args) => csListTickets(db, args)),
    ],
    cs_get_ticket: ['Customer support: one ticket with thread, translations, current draft, order summary, flags and refund options.', { ticket_id: z.number().int().positive() }, wrap(({ ticket_id: id }) => csGetTicket(db, id))],
    cs_revise_draft: [
      'Customer support: revise a draft. With body: save your rewrite as the new version. Without body: queue or apply the instruction per the drafting source. Never sends.',
      { ticket_id: z.number().int().positive(), instruction: z.string().max(500), body: z.string().max(8000).optional(), draft_translation_en: z.string().max(8000).optional() },
      wrap((args) => csReviseDraft(db, args)),
    ],
    cs_summary: [
      'Customer support manager view: tickets by category and reason, products with the most complaints / returns / refunds (watch list), daily volume and desk KPIs. Read-only.',
      { days: z.number().int().min(1).max(180).optional(), store: z.string().optional() },
      wrap(({ days, store }) => {
        const out = deskSummary(db, { days: days || 30, store: store || null });
        return { ...out, products: out.products.slice(0, 20).map(({ image, ...rest }) => rest), watch: out.watch.map(({ image, ...rest }) => rest) };
      }),
    ],
    cs_inbox_coverage: [
      'Customer support: is every customer email reaching the desk? Gmail connection + last check per mailbox, the agent drafting queue, and emails the desk skipped (with the reason, e.g. answered in Gmail before the desk saw it). Read-only.',
      { days: z.number().int().min(1).max(60).optional() },
      wrap(({ days }) => ({ health: deskHealth(db, { mock: supportMockEnabled() }), agent_queue: claudeQueueStatus(db), skipped: listSkips(db, { days: days || 7, limit: 50 }) })),
    ],
    // The manager check: a cheap second pair of eyes before the owner. See docs/cs/MANAGER_CHECK.md.
    cs_qa_batch: [
      'Customer support manager check, step 1: every drafted reply nobody has checked yet, as short plain text (order, what we earned, plan, conversation, reply) with the rules on top. Read it, then call cs_qa_submit once. Returns "Nothing to check." when there is nothing new.',
      { store: z.string().optional(), limit: z.number().int().min(1).max(50).optional(), include_reviewed: z.boolean().optional(), include_playbook: z.boolean().optional() },
      async ({ store, limit, include_reviewed: inc, include_playbook: pb } = {}) => {
        // Plain text, not JSON: no escaping, fewer tokens.
        try { return { content: [{ type: 'text', text: managerBatch(db, { store, limit, includeReviewed: Boolean(inc), includePlaybook: Boolean(pb) }).text }] }; } catch (e) { return err(e.message); }
      },
    ],
    cs_qa_submit: [
      'Customer support manager check, step 2: one call for the whole batch, by exception. ok: ids that are fine. fix: small edits, find must be an exact piece of the reply (several per id allowed); body replaces the whole email. ask: the owner decides. hold: wrong and not fixable. no_reply: close without an email. Edits go through the code fact check; a failed one becomes hold and keeps the old reply. owner_offer_pct: only when the owner asked for the other ladder step. reviews: the older long form. Never sends.',
      {
        ok: z.array(z.string()).max(100).optional(),
        fix: z.array(z.object({ id: z.string(), find: z.string().max(2000).optional(), replace: z.string().max(4000).optional(), body: z.string().max(8000).optional(), why: z.string().max(200).optional(), owner_offer_pct: z.number().int().optional() })).max(100).optional(),
        ask: z.array(z.object({ id: z.string(), question: z.string().max(500) })).max(60).optional(),
        hold: z.array(z.object({ id: z.string(), why: z.string().max(400) })).max(60).optional(),
        no_reply: z.array(z.string()).max(100).optional(),
        reviews: z.array(z.object({
          ticket_id: z.number().int().positive(),
          draft_version: z.number().int().positive(),
          verdict: z.enum(['ok', 'fixed', 'hold', 'ask', 'no_reply']),
          line: z.string().max(140).optional(),
          body: z.string().max(8000).optional(),
          draft_translation_en: z.string().max(8000).optional(),
          issues: z.string().max(500).optional(),
          question: z.string().max(500).optional(),
          supplier_note: z.string().max(2000).optional(),
          owner_offer_pct: z.number().int().optional(),
        })).max(60).optional(),
        agent: z.enum(['claude', 'grok']).optional(),
      },
      wrap(({ agent, ...input }) => {
        const out = qaSubmit(db, { ...input, reviewer: agent || 'claude' });
        // Only what went wrong comes back; the rest is a number.
        const problems = out.results.filter((r) => r.error || (r.verdict === 'hold' && /fact check/.test(r.issues || '')));
        return { saved: out.saved, ...(problems.length ? { problems } : {}) };
      }),
    ],
    cs_review_sheet: [
      'Customer support: the owner\'s review sheet. One numbered line per open ticket, grouped READY / MONEY / NO REPLY / ASK YOU / HOLD / NOT REVIEWED / IN THE DESK, plus one WhatsApp message per supplier with photo links. Show `text` to the owner exactly; keep `items` to map numbers to ticket ids and draft versions.',
      { store: z.string().optional(), limit: z.number().int().min(1).max(100).optional() },
      wrap(({ store, limit }) => reviewSheet(db, { store, limit })),
    ],
    cs_send_reviewed: [
      'Customer support: send the replies the owner approved in chat ("send all", "send 1-9"). Pass the exact { ticket_id, draft_version } pairs from cs_review_sheet items; override: true only for an ASK / HOLD / NOT REVIEWED line the owner named. Skips anything whose draft changed, whose customer wrote again, that fails the code fact check, or that needs a Shopify click first. Off unless CS_MCP_SEND=1. Never refunds or cancels.',
      { items: z.array(z.object({ ticket_id: z.number().int().positive(), draft_version: z.number().int().positive(), override: z.boolean().optional() })).min(1).max(100) },
      wrap(({ items }) => sendReviewed(db, { items })),
    ],
    // R122: we write first. Two steps, neither sends. See docs/cs/WRITE_FIRST.md.
    cs_find_case: [
      'Customer support, when WE need to write to a customer (an item is missing, a delay, a question about the order), or to look someone up. Finds the live Shopify order by order number, email or full name (all Support stores, or one), who the customer is, their tickets, the "we\'ve received your order" email with a ready text for a payment dispute, and how to sign the email. Read-only.',
      { order_number: z.string().max(40).optional().describe('e.g. #AH1495 or 1495'), email: z.string().max(200).optional(), name: z.string().max(120).optional().describe('First and last name'), store: z.string().optional().describe('e.g. adler-house; leave out to search all') },
      wrap((args) => findCase(db, args)),
    ],
    cs_write_email: [
      'Customer support: write an email to a customer, on their open ticket (ticket_id) or as a new case (store + order_number), and get the supplier WhatsApp message with it. Call cs_find_case first. Saves a draft and returns the preview; it NEVER sends. Show the owner the preview; after their OK use cs_send_reviewed. The email: greeting, what happened in plain words, what we do or need from them, a warm close and sign_off from cs_find_case; 60-150 words; only facts from the order. A replacement only for lost, damaged, wrong or missing items, never called free. Never mention the supplier or China returns to the customer.',
      {
        ticket_id: z.number().int().positive().optional().describe('An existing ticket: the email continues that conversation'),
        store: z.string().optional().describe('With order_number: opens a new case (or uses their open ticket about that order)'),
        order_number: z.string().max(40).optional(),
        email: z.string().max(200).optional().describe('Only when there is no order, or Shopify hides the address'),
        subject: z.string().max(150).optional().describe('New case only, e.g. "About your order #AH1495"'),
        body: z.string().min(1).max(8000).describe('The whole email, plain text, no placeholders'),
        draft_translation_en: z.string().max(8000).optional().describe('When the email is not in English'),
        reason: z.string().max(500).optional().describe('Why we write, one line. Internal note, never sent'),
        supplier: z.object({
          problem: z.enum(SUPPLIER_ASKS).describe('other = your own message in details'),
          want: z.enum(['replacement', 'refund']).optional().describe('Only when it is decided; without it the supplier is asked for either'),
          details: z.string().max(600).optional().describe('English. No customer name, email, phone or address'),
        }).optional().describe('Add it when the supplier has to do something'),
        agent: z.enum(['claude', 'grok']).optional(),
      },
      wrap((args) => writeCase(db, args)),
    ],
    cs_answer_owner: [
      'Customer support: record the owner\'s answer to a reviewer question (verdict ask). rule { title, body, store_slug? } also saves it to the playbook (logged, undoable) so future drafts and reviews follow it. Then rewrite the draft and cs_qa_submit it as fixed.',
      { ticket_id: z.number().int().positive(), answer: z.string().min(1).max(1000), rule: z.object({ title: z.string().max(120), body: z.string().max(2000), store_slug: z.string().optional() }).optional() },
      wrap((args) => answerOwner(db, args)),
    ],
    cs_mark_supplier_sent: [
      'Customer support: mark the supplier WhatsApp as sent for these tickets (after the owner pressed send in WhatsApp).',
      { ticket_ids: z.array(z.number().int().positive()).min(1).max(100) },
      wrap((args) => markSupplierSent(db, args)),
    ],
    cs_metrics: [
      'Customer support: open now, oldest wait, first response time, refunds (count, amount, % of revenue), partial-refund acceptance, returns, disputes, escalations.',
      { days: z.number().int().min(1).max(90).optional(), store: z.string().optional() },
      wrap(({ days, store }) => computeDeskMetrics(db, { days: days || 7, store: store || null })),
    ],
  };
}

export function registerCsDeskTools(server, db) {
  for (const [name, [description, shape, handler]] of Object.entries(csDeskToolDefs(db))) {
    server.tool(name, description, shape, handler);
  }
}
