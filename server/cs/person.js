// R120: one person, one row. Some customers write the same thing from three places (a reply, a
// new email, the contact form). Gmail makes a thread of each, the desk made a ticket of each,
// and each got its own, sometimes contradicting, reply.
//
// Nothing is merged in the database: every Gmail thread keeps its ticket. A "case" is worked out
// when it is read: the open tickets of one person in one store about one order (or no known order).
//   primary  the newest one. It is the row in the inbox, it gets the reply.
//   covered  the older open ones the same reply answers. They leave with it.
//   past     threads we answered in the last weeks: part of the conversation, never touched.
// Another order of the same person is another case with its own reply.
import { arrangeFacts } from './items.js';
import { stripQuoted } from './prompts.js';
import { cleanEmailText } from './cleanText.js';

const DAY = 86400000;
const PAST_DAYS = 21;
const CLOSED = new Set(['sent', 'closed', 'spam']);
const GMAIL = new Set(['gmail.com', 'googlemail.com']);
// Machine addresses many customers share: never one person.
const SHARED = /^(?:no-?reply|do-?not-?reply|mailer|notifications?|postmaster|mailer-daemon|bounce)\b|@(?:[\w-]+\.)*(?:shopify|shopifyemail|paypal|stripe|klarna|ebay|amazon)\.\w+$/i;

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}
const when = (m) => String(m?.sent_at || m?.created_at || '');
const lastAt = (t) => String(t?.last_inbound_at || t?.created_at || '');

// "Jo.Smith+shop@Gmail.com" -> "josmith@gmail.com". '' when it is not one person's address.
export function personKey(email) {
  const text = String(email || '').trim().toLowerCase();
  const at = text.lastIndexOf('@');
  if (at < 1 || SHARED.test(text)) return '';
  let local = text.slice(0, at).split('+')[0];
  let domain = text.slice(at + 1);
  if (!local || !domain) return '';
  if (GMAIL.has(domain)) { local = local.replace(/\./g, ''); domain = 'gmail.com'; }
  return `${local}@${domain}`;
}

// The order this ticket is surely about. An order found only by their email is a guess: unknown.
function orderKey(ticket) {
  const facts = safeJson(ticket.order_facts_json);
  if (facts?.found && ['email', 'name'].includes(facts.matched_by)) return '';
  return String(ticket.order_number || facts?.order_number || '').replace(/\D/g, '');
}

function ticketsOf(db, ticket) {
  const key = personKey(ticket.customer_email);
  if (!key) return [];
  const [local, domain] = key.split('@');
  const like = GMAIL.has(domain) ? ['%@g%mail.com', `${local}%`] : [`${local}%@${domain}`, '%'];
  return db.prepare(`SELECT id, store_slug, status, customer_email, subject, intent, order_number, order_facts_json, last_inbound_at, created_at, updated_at, snoozed_until, supplier_sent_at, manager_escalated, manager_escalated_by
      FROM cs_tickets WHERE store_slug = ? AND lower(customer_email) LIKE ? AND replace(lower(customer_email), '.', '') LIKE ? AND id != ?`)
    .all(ticket.store_slug, like[0], GMAIL.has(domain) ? like[1] : '%', ticket.id)
    .filter((t) => personKey(t.customer_email) === key)
    .map((t) => ({ ...t }));
}

// Open tickets of one person -> [[newest, …older about the same order], …].
export function splitCases(tickets) {
  const cases = [];
  const sorted = [...tickets].sort((a, b) => lastAt(b).localeCompare(lastAt(a)) || b.id - a.id);
  for (const t of sorted) {
    const order = orderKey(t);
    const home = order ? cases.find((c) => c.order === order) || cases.find((c) => !c.order) : cases[0];
    if (!home) { cases.push({ order, list: [t] }); continue; }
    home.list.push(t);
    home.order = home.order || order;
  }
  return cases;
}

// -> { primary_id, covered: [tickets], past: [tickets], others: [tickets of another case] }
export function caseOf(db, ticket, { now = Date.now() } = {}) {
  const alone = { primary_id: ticket.id, covered: [], past: [], others: [] };
  const siblings = ticketsOf(db, ticket);
  if (!siblings.length) return alone;
  const open = siblings.filter((t) => !CLOSED.has(t.status));
  if (CLOSED.has(ticket.status)) return { ...alone, others: open };
  const cases = splitCases([ticket, ...open]);
  const mine = cases.find((c) => c.list.some((t) => t.id === ticket.id));
  const since = new Date(now - PAST_DAYS * DAY).toISOString();
  const past = siblings.filter((t) => ['sent', 'closed'].includes(t.status) && t.intent !== 'ORDER_CHECK' && String(t.updated_at || '') >= since
    && (!mine.order || !orderKey(t) || orderKey(t) === mine.order)
    && db.prepare(`SELECT 1 FROM cs_messages WHERE ticket_id = ? AND direction = 'out' LIMIT 1`).get(t.id));
  return {
    primary_id: mine.list[0].id,
    covered: mine.list.filter((t) => t.id !== ticket.id),
    past,
    others: cases.filter((c) => c !== mine).flatMap((c) => c.list),
  };
}

// Only the newest email of a case gets a reply; the older ones leave with it.
export function isPrimary(db, ticket, opts) {
  return CLOSED.has(ticket.status) || caseOf(db, ticket, opts).primary_id === ticket.id;
}

export function onlyPrimaries(db, tickets, opts) {
  return tickets.filter((t) => isPrimary(db, t, opts));
}

// The whole conversation of a case, oldest first: their emails and our replies from every thread.
export function caseMessages(db, ticket, { now = Date.now(), group = caseOf(db, ticket, { now }) } = {}) {
  const own = db.prepare('SELECT * FROM cs_messages WHERE ticket_id = ? ORDER BY id').all(ticket.id).map((m) => ({ ...m }));
  const extra = [...group.covered, ...group.past];
  if (!extra.length) return own;
  const subjects = new Map(extra.map((t) => [t.id, t.subject || '']));
  const marks = extra.map(() => '?').join(',');
  const theirs = db.prepare(`SELECT * FROM cs_messages WHERE ticket_id IN (${marks}) ORDER BY id`).all(...extra.map((t) => t.id))
    .map((m) => ({ ...m, other_subject: subjects.get(m.ticket_id) || 'Another email' }));
  return [...own, ...theirs].sort((a, b) => when(a).localeCompare(when(b)) || a.id - b.id);
}

// The same words sent twice (form and email): shown once, the newest, with how often.
export function foldRepeats(messages) {
  const seen = new Map();
  const out = [];
  for (const m of [...messages].reverse()) {
    const text = m.direction === 'in' ? stripQuoted(cleanEmailText(m.body_text || '')).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim() : '';
    const files = m.attachments_json && m.attachments_json !== '[]';
    const first = text.length > 15 && !files ? seen.get(text) : null;
    if (first) { first.times = (first.times || 1) + 1; continue; }
    const copy = { ...m };
    if (text.length > 15) seen.set(text, copy);
    out.push(copy);
  }
  return out.reverse();
}

// What code decides on: their latest words, plus what they asked in the other emails nobody answered.
export function caseText(ticket, messages, group) {
  const lastIn = [...messages].reverse().find((m) => m.direction === 'in');
  const parts = [`${ticket.subject || ''}\n${stripQuoted(lastIn?.body_text)}`];
  for (const t of group?.covered || []) {
    const last = messages.filter((m) => m.ticket_id === t.id).pop();
    if (last?.direction === 'in' && last.id !== lastIn?.id) parts.push(`${t.subject || ''}\n${stripQuoted(last.body_text)}`);
  }
  return parts.join('\n\n');
}

// Their order: this ticket's, or the one we found on another email of the same case.
export function caseFacts(ticket, group) {
  const own = safeJson(ticket.order_facts_json);
  if (own?.found) return arrangeFacts(own);
  for (const t of [...(group?.covered || []), ...(group?.past || [])]) {
    const facts = safeJson(t.order_facts_json);
    if (facts?.found) return arrangeFacts(facts);
  }
  return own;
}

// Everything a writer, a check or the desk needs about one case.
export function caseInputs(db, ticket, { now = Date.now() } = {}) {
  const group = caseOf(db, ticket, { now });
  const messages = caseMessages(db, ticket, { now, group });
  const facts = caseFacts(ticket, group);
  // R122: a case we opened ourselves, and they have not written yet: nothing to answer (policy.js).
  const weWriteFirst = ticket.routed_by === 'outreach' && !messages.some((m) => m.direction === 'in');
  return {
    group,
    messages,
    lastIn: [...messages].reverse().find((m) => m.direction === 'in') || null,
    text: caseText(ticket, messages, group),
    facts: weWriteFirst ? { ...(facts || { found: false }), outreach: true } : facts,
    supplier_sent_at: [ticket, ...group.covered, ...group.past].map((t) => t.supplier_sent_at).filter(Boolean).sort().pop() || null,
  };
}

function note(db, ticket, kind, detail, stamp) {
  db.prepare('INSERT INTO cs_events (ticket_id, store_slug, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)').run(ticket.id, ticket.store_slug, kind, detail, stamp);
}

// The primary left the inbox (sent, done, spam): the older emails it answers leave too.
// only: ids the person had on screen. An email that came in after that is never closed unseen.
export function settleCovered(db, ticket, { status = 'closed', only = null, now = Date.now() } = {}) {
  const stamp = new Date(now).toISOString();
  const open = { ...ticket, status: 'drafted' };
  const seen = Array.isArray(only) ? new Set(only.map(Number)) : null;
  const list = caseOf(db, open, { now }).covered.filter((t) => (!seen || seen.has(t.id)) && lastAt(t) <= lastAt(ticket));
  for (const t of list) {
    db.prepare(`UPDATE cs_tickets SET status = ?, manager_escalated = 0, scheduled_send_at = NULL, scheduled_by = NULL, scheduled_draft_id = NULL, updated_at = ? WHERE id = ?`).run(status, stamp, t.id);
    note(db, t, 'answered_together', `#${ticket.id}`, stamp);
  }
  return list.map((t) => t.id);
}

export function snoozeCovered(db, ticket, until, { by = null, now = Date.now() } = {}) {
  const list = caseOf(db, ticket, { now }).covered;
  for (const t of list) db.prepare('UPDATE cs_tickets SET snoozed_until = ?, snoozed_by = ? WHERE id = ?').run(until, until ? by : null, t.id);
  return list.map((t) => t.id);
}

// Undo: the emails that left with this one come back with it.
export function reopenCovered(db, ticket, { now = Date.now() } = {}) {
  const stamp = new Date(now).toISOString();
  const rows = db.prepare(`SELECT t.* FROM cs_tickets t WHERE t.status IN ('sent', 'closed', 'spam') AND t.id IN (SELECT ticket_id FROM cs_events WHERE kind = 'answered_together' AND detail = ?)
    AND (SELECT detail FROM cs_events e WHERE e.ticket_id = t.id AND e.kind IN ('answered_together', 'reopened') ORDER BY e.id DESC LIMIT 1) = ?`).all(`#${ticket.id}`, `#${ticket.id}`);
  for (const t of rows) {
    const drafted = db.prepare('SELECT 1 FROM cs_drafts WHERE ticket_id = ? LIMIT 1').get(t.id);
    db.prepare('UPDATE cs_tickets SET status = ?, updated_at = ? WHERE id = ?').run(drafted ? 'drafted' : 'new', stamp, t.id);
    note(db, t, 'reopened', `with #${ticket.id}`, stamp);
  }
  return rows.map((t) => t.id);
}

// They wrote again in another thread: a planned send or a snooze on the older email no longer holds.
export function onNewEmail(db, ticket, { now = Date.now() } = {}) {
  const stamp = new Date(now).toISOString();
  for (const t of caseOf(db, ticket, { now }).covered) {
    const row = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(t.id);
    if (row.scheduled_send_at) note(db, row, 'schedule_dropped', 'customer wrote another email', stamp);
    db.prepare(`UPDATE cs_tickets SET snoozed_until = NULL, snoozed_by = NULL, scheduled_send_at = NULL, scheduled_by = NULL, scheduled_draft_id = NULL,
      status = CASE WHEN status IN ('approved', 'qa_approved') THEN 'drafted' ELSE status END WHERE id = ?`).run(t.id);
  }
}

// Inbox rows: one per person and store. Rows come in newest first or oldest first and keep that order.
// mergeRow(primary, all) lets the caller carry marks over.
export function groupRows(rows, mergeRow = (row) => row) {
  const by = new Map();
  for (const row of rows) {
    const key = personKey(row.customer_email);
    const id = key ? `${row.store_slug}|${key}` : `#${row.id}`;
    if (!by.has(id)) by.set(id, []);
    by.get(id).push(row);
  }
  const keep = new Map();
  for (const list of by.values()) {
    const newest = [...list].sort((a, b) => lastAt(b).localeCompare(lastAt(a)) || b.id - a.id)[0];
    keep.set(newest.id, list);
  }
  return rows.filter((r) => keep.has(r.id)).map((r) => mergeRow(r, keep.get(r.id)));
}
