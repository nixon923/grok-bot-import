// R99 MCP tools for the CS manager bot, Claude and Grok Bot. Same connector and auth
// as the other MCP tools. Compact payloads. None of these can send an email, issue a
// refund or cancel an order: those stay human clicks in the desk.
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
      items: (facts.line_items || []).map((i) => `${i.qty}x ${i.title}`).slice(0, 6),
    } : null,
    refund_options: full.refund.options.map((o) => o.label),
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
    const facts = ticket.order_facts_json ? JSON.parse(ticket.order_facts_json) : null;
    // v5: decide from the customer's last message (subject alone misread "AH1409 order number").
    const lastIn = db.prepare(`SELECT body_text FROM cs_messages WHERE ticket_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1`).get(ticket.id);
    const decision = decide({ text: `${ticket.subject || ''}\n${lastIn?.body_text || ''}`, facts, store, orderCheck: activeOrderCheck(db, ticket.id) });
    const qa = qaDraft(body, { decision, facts, store, otherStores: listCsStores(db).filter((s) => s.store_slug !== store.store_slug) });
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
      { id: z.number().int().positive().optional(), store_slug: z.string().optional(), title: z.string().max(120).optional(), body: z.string().max(8000).optional(), enabled: z.boolean().optional() },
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
