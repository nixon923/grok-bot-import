// Autopilot (v5; was "auto-send" for tracking replies only). Off by default, per store.
// Sends only the replies you picked kinds for (Settings → Autopilot), only after the hold
// window (time for a person to stop it), up to a daily cap, and only when every guard below
// passes: no money, no risk, no manager flag, QA clean, no placeholders, no newer message.
// Anything else stays a draft for a human. Goes through sendTicket and writes an audit event.
import { realGmailAdapter } from './gmail.js';
import { supportMockEnabled } from './mock.js';
import { edgeFlags } from './desk.js';
import { getCsStore } from './schema.js';
import { sendTicket } from './send.js';
import { logEvent, MONEY_ACTIONS } from './workflow.js';

const PLACEHOLDER = /\{\{[^}]*\}\}|\[[A-Za-z][A-Za-z ]{1,30}\]|\[(?:ESCALATE|HIGH RISK|SUPPLIER WHATSAPP|SKIP)\b/i;
const MIN_CONFIDENCE = 0.85;

// What Autopilot may answer on its own. Each kind is a list of (intent, template) pairs.
export const AUTOPILOT_KINDS = {
  tracking: { label: 'Where is my order (tracking found or still processing)', intents: ['WISMO', 'DELAY'], templates: ['track.in_transit', 'track.delivered', 'track.processing'] },
  order_check: { label: 'Order check: customer confirmed it was them', intents: ['ORDER_CHECK'], templates: ['order_check.confirmed'] },
  confirm: { label: 'Already refunded / cancelled: confirm it', intents: null, templates: ['order.already_refunded', 'order.cancelled'] },
  info: { label: 'Simple questions (currency, size label, ships from)', intents: ['BILLING', 'SIZE_LABEL', 'ORIGIN'], templates: ['general.currency', 'general.size_label', 'general.ships_from'] },
};

export function kindOf(ticket) {
  for (const [key, kind] of Object.entries(AUTOPILOT_KINDS)) {
    if (kind.intents && !kind.intents.includes(ticket.intent)) continue;
    if (ticket.template_key && !kind.templates.includes(ticket.template_key)) continue;
    if (!ticket.template_key && key !== 'tracking') continue; // older tickets: tracking rule as before
    return key;
  }
  return null;
}

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

// Returns null when eligible, otherwise the first reason it is not.
export function autoSendBlocker(db, ticket, { now = Date.now(), allowMock = false, kinds = ['tracking'] } = {}) {
  if (!ticket) return 'missing';
  const store = getCsStore(db, ticket.store_slug);
  if (!store || !store.enabled) return 'store disabled';
  if (!store.auto_send_low_risk) return 'auto-send off';
  if (supportMockEnabled() && !allowMock) return 'mock mode';
  if (ticket.status !== 'drafted') return `status ${ticket.status}`;
  if ((ticket.action_type || 'none') !== 'none' || MONEY_ACTIONS.has(ticket.action_type)) return 'action needed';
  const kind = kindOf(ticket);
  if (!kind || !kinds.includes(kind)) return 'not an Autopilot kind';
  if ((ticket.risk || 'none') !== 'none') return `risk ${ticket.risk}`;
  if (ticket.needs_manager || ticket.manager_escalated) return 'needs manager';
  if (ticket.claude_is_spam === 1) return 'flagged spam';
  if (ticket.confidence !== null && ticket.confidence !== undefined && Number(ticket.confidence) < MIN_CONFIDENCE) return 'low confidence';
  if (ticket.snoozed_until && Date.parse(ticket.snoozed_until) > now) return 'snoozed';
  if (ticket.scheduled_send_at) return 'scheduled';
  const facts = safeJson(ticket.order_facts_json);
  if (kind === 'tracking' && (!facts?.found || (!facts.tracking?.number && ticket.template_key !== 'track.processing'))) return 'no order or tracking';
  if (kind !== 'info' && !facts?.found) return 'no order';
  const draft = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticket.id);
  if (!draft || !draft.body) return 'no draft';
  if (draft.qa_ok !== 1 || String(draft.qa_reasons || '').trim()) return 'QA warnings';
  if (PLACEHOLDER.test(draft.body)) return 'unresolved placeholder';
  const action = safeJson(ticket.action_json);
  if (action?.type && action.type !== 'none') return 'action needed';
  // A customer message newer than the draft means the draft answers an older question.
  const lastIn = db.prepare(`SELECT MAX(COALESCE(sent_at, created_at)) AS at FROM cs_messages WHERE ticket_id = ? AND direction = 'in'`).get(ticket.id)?.at;
  if (lastIn && draft.created_at && String(lastIn) > String(draft.created_at)) return 'newer customer message';
  // Photos usually mean damage or a wrong item: a person looks.
  const lastAttach = db.prepare(`SELECT attachments_json FROM cs_messages WHERE ticket_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1`).get(ticket.id)?.attachments_json;
  if (lastAttach && lastAttach !== '[]' && safeJson(lastAttach)?.length) return 'has photos';
  // Anything the desk would flag for a manager (parcel stuck 21+ days, unshipped too long,
  // threats, high-value order) waits for a person.
  const messages = db.prepare('SELECT direction, body_text, attachments_json, sent_at, created_at FROM cs_messages WHERE ticket_id = ? ORDER BY id').all(ticket.id);
  const flag = edgeFlags({ ticket, facts, messages, store, now }).find((f) => f.manager);
  if (flag) return `needs a person: ${flag.label}`;
  return null;
}

// ---- Autopilot settings + tick -------------------------------------------------------

export function autopilotSettings(db) {
  const get = (key) => db.prepare('SELECT value FROM cs_settings WHERE key = ?').get(key)?.value;
  const kinds = String(get('autopilot_kinds') ?? 'tracking').split(',').map((k) => k.trim()).filter((k) => AUTOPILOT_KINDS[k]);
  const hold = Number(get('autopilot_hold_minutes') ?? 10);
  const cap = Number(get('autopilot_daily_cap') ?? 150);
  return {
    kinds,
    hold_minutes: Number.isFinite(hold) ? Math.min(1440, Math.max(0, hold)) : 10,
    daily_cap: Number.isFinite(cap) ? Math.min(2000, Math.max(0, cap)) : 150,
  };
}

export function sentByAutopilotToday(db, storeSlug, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  return db.prepare(`SELECT COUNT(*) AS n FROM cs_events WHERE kind = 'auto_sent' AND store_slug = ? AND created_at >= ?`).get(storeSlug, `${day}T00:00:00.000Z`).n;
}

// Every few minutes: send drafts that passed the hold window. -> { sent, held, blocked }
export async function runAutopilot(db, { now = Date.now(), adapterFor = realGmailAdapter, mock, allowMock, max = 100 } = {}) {
  const settings = autopilotSettings(db);
  const out = { sent: 0, held: 0, blocked: 0, capped: 0 };
  if (!settings.kinds.length) return out;
  const rows = db.prepare(`SELECT t.id, t.store_slug, d.created_at AS drafted_at FROM cs_tickets t
      JOIN cs_stores s ON s.store_slug = t.store_slug AND s.auto_send_low_risk = 1 AND s.enabled = 1
      JOIN cs_drafts d ON d.id = (SELECT id FROM cs_drafts WHERE ticket_id = t.id ORDER BY version DESC LIMIT 1)
      WHERE t.status = 'drafted' ORDER BY t.last_inbound_at ASC LIMIT ?`).all(max);
  for (const row of rows) {
    if (now - Date.parse(row.drafted_at || '') < settings.hold_minutes * 60000) { out.held += 1; continue; }
    if (sentByAutopilotToday(db, row.store_slug, now) >= settings.daily_cap) { out.capped += 1; continue; }
    const result = await maybeAutoSend(db, row.id, { now, adapterFor, mock, allowMock, kinds: settings.kinds });
    if (result.sent) out.sent += 1; else out.blocked += 1;
  }
  return out;
}

// -> { sent: bool, blocked?: reason, error? }
export async function maybeAutoSend(db, ticketId, { now = Date.now(), adapterFor = realGmailAdapter, mock, allowMock, kinds } = {}) {
  const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(ticketId));
  const allow = allowMock ?? String(process.env.SUPPORT_AUTO_SEND_IN_MOCK || '').trim() === '1';
  const blocked = autoSendBlocker(db, ticket ? { ...ticket } : null, { now, allowMock: allow, kinds: kinds || autopilotSettings(db).kinds });
  if (blocked) return { sent: false, blocked };
  const draft = db.prepare('SELECT id FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticket.id);
  const stamp = new Date(now).toISOString();
  db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, edited_body, note, reviewer, created_at)
    VALUES (?, ?, 'auto', 'approve', NULL, 'autopilot', 'autopilot', ?)`).run(ticket.id, draft.id, stamp);
  db.prepare(`UPDATE cs_tickets SET status = 'approved', updated_at = ? WHERE id = ?`).run(stamp, ticket.id);
  const result = await sendTicket(db, ticket.id, { adapterFor, ...(mock === undefined ? {} : { mock }) });
  if (result.error) return { sent: false, error: result.error }; // sendTicket already logged send_error; stays approved
  logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'auto_sent', detail: `${kindOf(ticket) || 'tracking'} · draft ${draft.id}`, now });
  return { sent: true };
}
