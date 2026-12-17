// Optional, off-by-default, per-store auto-send for simple tracking replies (WISMO).
// Runs right after a draft is saved. Every guard below must pass; anything else stays
// a draft for a human. It goes through sendTicket unchanged and writes an audit event.
import { realGmailAdapter } from './gmail.js';
import { supportMockEnabled } from './mock.js';
import { getCsStore } from './schema.js';
import { sendTicket } from './send.js';
import { logEvent, MONEY_ACTIONS } from './workflow.js';

const PLACEHOLDER = /\{\{[^}]*\}\}|\[[A-Za-z][A-Za-z ]{1,30}\]|\[(?:ESCALATE|HIGH RISK|SUPPLIER WHATSAPP|SKIP)\b/i;
const MIN_CONFIDENCE = 0.85;

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

// Returns null when eligible, otherwise the first reason it is not.
export function autoSendBlocker(db, ticket, { now = Date.now(), allowMock = false } = {}) {
  if (!ticket) return 'missing';
  const store = getCsStore(db, ticket.store_slug);
  if (!store || !store.enabled) return 'store disabled';
  if (!store.auto_send_low_risk) return 'auto-send off';
  if (supportMockEnabled() && !allowMock) return 'mock mode';
  if (ticket.status !== 'drafted') return `status ${ticket.status}`;
  if (ticket.intent !== 'WISMO' || (ticket.action_type || 'none') !== 'none' || MONEY_ACTIONS.has(ticket.action_type)) return 'not a simple tracking reply';
  if ((ticket.risk || 'none') !== 'none') return `risk ${ticket.risk}`;
  if (ticket.needs_manager || ticket.manager_escalated) return 'needs manager';
  if (ticket.claude_is_spam === 1) return 'flagged spam';
  if (ticket.confidence !== null && ticket.confidence !== undefined && Number(ticket.confidence) < MIN_CONFIDENCE) return 'low confidence';
  if (ticket.snoozed_until && Date.parse(ticket.snoozed_until) > now) return 'snoozed';
  if (ticket.scheduled_send_at) return 'scheduled';
  const facts = safeJson(ticket.order_facts_json);
  if (!facts?.found || !facts.tracking?.number) return 'no order or tracking';
  const draft = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticket.id);
  if (!draft || !draft.body) return 'no draft';
  if (draft.qa_ok !== 1 || String(draft.qa_reasons || '').trim()) return 'QA warnings';
  if (PLACEHOLDER.test(draft.body)) return 'unresolved placeholder';
  const action = safeJson(ticket.action_json);
  if (action?.type && action.type !== 'none') return 'action needed';
  return null;
}

// -> { sent: bool, blocked?: reason, error? }
export async function maybeAutoSend(db, ticketId, { now = Date.now(), adapterFor = realGmailAdapter, mock, allowMock } = {}) {
  const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(ticketId));
  const allow = allowMock ?? String(process.env.SUPPORT_AUTO_SEND_IN_MOCK || '').trim() === '1';
  const blocked = autoSendBlocker(db, ticket ? { ...ticket } : null, { now, allowMock: allow });
  if (blocked) return { sent: false, blocked };
  const draft = db.prepare('SELECT id FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticket.id);
  const stamp = new Date(now).toISOString();
  db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, edited_body, note, reviewer, created_at)
    VALUES (?, ?, 'auto', 'approve', NULL, 'low-risk auto-send', 'auto', ?)`).run(ticket.id, draft.id, stamp);
  db.prepare(`UPDATE cs_tickets SET status = 'approved', updated_at = ? WHERE id = ?`).run(stamp, ticket.id);
  const result = await sendTicket(db, ticket.id, { adapterFor, ...(mock === undefined ? {} : { mock }) });
  if (result.error) return { sent: false, error: result.error }; // sendTicket already logged send_error; stays approved
  logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'auto_sent', detail: `draft ${draft.id}`, now });
  return { sent: true };
}
