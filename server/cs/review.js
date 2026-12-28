// v7: the QA manager. Claude or Grok reviews 20-50 drafted replies in one pass over MCP,
// leaves a one-line summary per ticket (and fixes or questions), and the owner answers one
// sheet: "send 1-12, 15 · 7: offer 50% · 17: A". Code still decides money and checks facts.
//
//   qaBatch      compact packets to review (~250 tokens each), the QA rules and the playbook
//   qaSubmit     verdict per ticket: ok | fixed (with the corrected body) | hold | ask (question)
//   reviewSheet  one numbered line per ticket, grouped by what the owner has to do
//   sendReviewed sends exactly the draft versions the owner saw. Off unless CS_MCP_SEND=1
//   answerOwner  the owner's answer to a question, optionally saved as a playbook rule
//
// Never refunds, cancels or edits an order: those stay clicks in the desk.
import { chargebackRisk } from './approach.js';
import { cleanEmailText } from './cleanText.js';
import { attachmentsOf, buildSupplierMessage, edgeFlags, whatsappLink } from './desk.js';
import { playbookText, upsertPlaybookRule } from './deskSettings.js';
import { activeOrderCheck } from './orderCheck.js';
import { photoLinksFor } from './photoLinks.js';
import { decide } from './policy.js';
import { stripQuoted } from './prompts.js';
import { qaDraft } from './qa.js';
import { offersFor } from './refunds.js';
import { returnWindow } from './returnWindow.js';
import { insertDraft } from './revise.js';
import { getCsStore, listCsStores, storeDisplayName } from './schema.js';
import { sendBody, sendTicket } from './send.js';
import { INTENT_PLAIN } from './steps.js';
import { customerTrust } from './trust.js';
import { clearSchedule, logEvent } from './workflow.js';

export const VERDICTS = ['ok', 'fixed', 'hold', 'ask'];
export const REVIEWABLE = ['drafted', 'needs_info', 'escalated', 'qa_hold', 'approved', 'qa_approved'];
const SENDABLE_FROM = new Set(REVIEWABLE);
export const MONEY_RX = /offer_partial_refund|issue_refund/;
const SHOPIFY_FIRST = new Set(['cancel_order', 'change_address']);
export const PLACEHOLDER = /\{\{[^}]*\}\}|\[(?:Name|First Name|Order Number|ESCALATE|HIGH RISK|SUPPLIER WHATSAPP|SKIP)\]/i;
const DAY = 86400000;

export class ReviewError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// The QA checklist the reviewer applies. Short on purpose: it is sent once per batch.
export const QA_RULES = [
  'You are the QA manager. For each ticket check the draft against the thread, the order line and the decision. Profit matters: no money we did not decide, no promises we cannot keep.',
  'ok: answers the LATEST customer message, every fact matches the order line (order #, item, dates, tracking), offers exactly the decision (amount, %), right language and spelling for the store, warm and clear, signed off. Never re-asks for something they gave, never repeats our last reply, never re-offers what they refused.',
  'fixed: you corrected it. Send the full new body. Keep the decision, amounts, codes and sign-off. Never add money, codes, dates or addresses that are not in the packet.',
  'hold: wrong and you cannot fix it from the packet. Say why in issues.',
  'ask: a judgment call only the owner can make (an exception, a goodwill amount, an unclear story, a rule we do not have). One-line question with options: "A) 30% keep it  B) return only". Check owner_answers first: if a past answer covers it, apply it instead of asking.',
  'Order: if the order is not found or the email has several orders and the message does not say which, the reply MUST ask for the order number (never guess).',
  'Push back: first reply to a return or refund ask gets no money, it asks what is wrong and for photos. A fault claim needs a photo before any offer. One ladder step at a time (30% keep it, then 50%, then return). A full refund only comes with the item back, except an order that never shipped. trust watch/high: stricter, proof first, never above the decided step. Never mention trust, risk or flags to the customer, never accuse.',
  'Tracking: give the latest scan and a date for the next update. Delivered but "not received": delivery date, check neighbours and mailbox, then a carrier claim after 48 hours. No refund on a delivered parcel without a manager.',
  'line: max 90 characters, plain words, what they want → what we reply, with the amount when money is offered. Example: "Too small → keep it with 30% (£12.60) or return to us".',
].join('\n');

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}
const iso = (ms) => new Date(ms).toISOString();
function short(iso8601) {
  const t = Date.parse(iso8601 || '');
  return Number.isFinite(t) ? new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : '';
}
function money(n, currency) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  const sym = { USD: '$', CAD: '$', AUD: '$', GBP: '£', EUR: '€' }[String(currency || '').toUpperCase()] ?? '';
  return `${sym}${v.toFixed(2)}`;
}
function clip(text, max) {
  const s = String(text || '').replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
function storeTag(store) {
  const name = store ? storeDisplayName(store) : '';
  return name.split(/\s+/).map((w) => w[0]).join('').toUpperCase() || '?';
}

export function latestDraft(db, ticketId) {
  const row = db.prepare('SELECT * FROM cs_drafts WHERE ticket_id = ? ORDER BY version DESC LIMIT 1').get(ticketId);
  return row ? { ...row } : null;
}

// The newest QA review made on this exact draft (a redraft makes old reviews stale).
export function reviewFor(db, ticketId, draftId) {
  if (!draftId) return null;
  const row = db.prepare('SELECT * FROM cs_qa_reviews WHERE ticket_id = ? AND draft_id = ? ORDER BY id DESC LIMIT 1').get(ticketId, draftId);
  return row ? { ...row } : null;
}

export function openTickets(db, { store, limit = 50, ids = null } = {}) {
  const args = [];
  let where = `t.status IN (${REVIEWABLE.map(() => '?').join(',')})`;
  args.push(...REVIEWABLE);
  where += ` AND (t.snoozed_until IS NULL OR t.snoozed_until <= ?)`;
  args.push(iso(Date.now()));
  if (store) { where += ' AND t.store_slug = ?'; args.push(String(store)); }
  if (ids?.length) { where += ` AND t.id IN (${ids.map(() => '?').join(',')})`; args.push(...ids.map(Number)); }
  const cap = Math.min(100, Math.max(1, Math.floor(Number(limit)) || 50));
  return db.prepare(`SELECT t.* FROM cs_tickets t WHERE ${where} ORDER BY t.last_inbound_at ASC, t.id ASC LIMIT ?`).all(...args, cap).map((r) => ({ ...r }));
}

// Everything a reviewer or the sheet needs about one ticket, from the desk's own data.
export function inputs(db, ticket, now) {
  const store = getCsStore(db, ticket.store_slug);
  const messages = db.prepare('SELECT * FROM cs_messages WHERE ticket_id = ? ORDER BY id').all(ticket.id).map((m) => ({ ...m }));
  const facts = safeJson(ticket.order_facts_json);
  const lastIn = [...messages].reverse().find((m) => m.direction === 'in');
  const decision = decide({ text: `${ticket.subject || ''}\n${lastIn?.body_text || ''}`, facts, store, now, orderCheck: activeOrderCheck(db, ticket.id), messages });
  const draft = latestDraft(db, ticket.id);
  return { store, messages, facts, lastIn, decision, draft };
}

// "#AH1452 · $59.99 paid · 1x Linen Shirt (M) · shipped Dec 2 YunExpress · in transit 18d · returns open 12d"
export function orderLine(facts, store, now = Date.now()) {
  if (!facts?.found) return facts?.lookup_error ? `no order found (${clip(facts.lookup_error, 60)})` : 'no order found';
  const parts = [`${facts.order_number}`];
  const refunded = (facts.refunds || []).reduce((s, r) => s + (Number(r?.amount) || 0), 0);
  parts.push(`${money(facts.paid_total, facts.currency)} ${facts.financial_status || 'paid'}${refunded > 0 ? ` (refunded ${money(refunded, facts.currency)})` : ''}`);
  const items = (facts.line_items || []).slice(0, 3).map((i) => `${i.qty || 1}x ${clip(i.title, 40)}${i.variant ? ` (${clip(i.variant, 20)})` : ''}`);
  if (items.length) parts.push(items.join(', '));
  if (facts.cancelled_at) parts.push(`cancelled ${short(facts.cancelled_at)}`);
  const t = facts.tracking;
  if (facts.delivered_at) parts.push(`delivered ${short(facts.delivered_at)}`);
  else if (t?.number) {
    const days = Math.floor((now - Date.parse(t.shipped_at || facts.created_at)) / DAY);
    parts.push(`shipped ${short(t.shipped_at)}${t.carrier ? ` ${t.carrier}` : ''} ${t.number}${Number.isFinite(days) ? ` · in transit ${days}d` : ''}`);
    if (t.events?.[0]) parts.push(`last scan ${short(t.events[0].at)} ${clip(t.events[0].message || t.events[0].status, 50)}`);
  } else {
    const age = Math.floor((now - Date.parse(facts.created_at)) / DAY);
    parts.push(`not shipped${Number.isFinite(age) ? ` (${age}d since order)` : ''}`);
  }
  if (facts.has_open_dispute) parts.push('CHARGEBACK OPEN');
  const win = returnWindow(facts, store, now);
  if (win?.status === 'open' && win.days_left != null) parts.push(`returns open ${win.days_left}d`);
  else if (win?.status === 'closed') parts.push('returns closed');
  if (facts.matched_by === 'email') parts.push((facts.email_orders || []).length > 1 ? `found by email, ${facts.email_orders.length} orders: ${facts.email_orders.map((o) => o.name).join(', ')}` : 'found by email');
  return parts.join(' · ');
}

// What the code decided, in a few words.
export function decisionLine(decision, facts) {
  const a = decision?.action || {};
  const cur = a.currency || facts?.currency;
  switch (decision?.action_type) {
    case 'offer_partial_refund_30':
    case 'offer_partial_refund_50': return `offer ${a.pct}% (${money(a.amount, cur)}) to keep it${decision.include_full_return ? ', full return allowed (UK/EU)' : ''}`;
    case 'ask_order_number': return a.orders?.length ? `ask which order (${a.orders.join(', ')})` : 'ask for the order number';
    case 'ask_photo': return a.pushback ? 'push back: ask what is wrong + photos, no money yet' : 'ask for a photo first';
    case 'issue_discount_code': return `delay code ${a.code} (${a.pct}% off next order)`;
    case 'cancel_order': return a.fraud ? 'not their order: cancel + full refund in Shopify first' : 'cancel it (inside the window): do it in Shopify';
    case 'change_address': return a.needs_address ? 'ask for the full new address' : 'change the address in Shopify';
    case 'escalate_dispute': return 'chargeback: calm, facts, no refund until a manager checks';
    case 'escalate_other': return decision.needs_model ? 'unclear: read it' : clip(decision.reason, 90);
    default: return clip(decision?.reason || 'answer the question', 90);
  }
}

function threadLines(messages, { max = 4 } = {}) {
  const list = messages.slice(-max);
  const older = messages.length - list.length;
  const lines = list.map((m) => {
    const who = m.direction === 'out' ? 'us' : 'customer';
    const files = attachmentsOf(m).length;
    const text = clip(stripQuoted(cleanEmailText(m.body_text || '')), who === 'us' ? 350 : 700);
    return { who, at: short(m.sent_at || m.created_at), text, ...(files ? { photos: files } : {}), ...(m.translation_en ? { en: clip(m.translation_en, 500) } : {}) };
  });
  return { older, lines };
}

// One compact packet for the reviewer.
export function reviewPacket(db, ticket, { now = Date.now() } = {}) {
  const { store, messages, facts, decision, draft } = inputs(db, ticket, now);
  const offers = offersFor(db, ticket.id);
  const risk = chargebackRisk({ ticket, facts, messages, offers, store, now });
  const trust = customerTrust(db, ticket, { facts, messages, now });
  const flags = edgeFlags({ ticket, facts, messages, store, now }).map((f) => f.label);
  const thread = threadLines(messages);
  const body = draft ? sendBody(db, ticket.id) : '';
  return {
    id: ticket.id,
    store: storeTag(store),
    lang: store?.locale || 'en-US',
    agent: store?.agent_name || '',
    customer: ticket.customer_name || '',
    wants: INTENT_PLAIN[String(ticket.intent || decision.intent || '').toUpperCase()] || 'Needs a read',
    order: orderLine(facts, store, now),
    decision: decisionLine(decision, facts),
    ...(risk.level !== 'low' ? { chargeback_risk: `${risk.level}${risk.reasons.length ? `: ${risk.reasons.slice(0, 3).join('; ')}` : ''}` } : {}),
    ...(trust.level !== 'normal' ? { trust: trust.text } : {}),
    ...(flags.length ? { flags } : {}),
    ...(thread.older ? { earlier_messages: thread.older } : {}),
    thread: thread.lines,
    draft: draft ? {
      v: draft.version,
      by: draft.draft_source || draft.model,
      body: clip(body, 2200),
      ...(draft.draft_translation_en ? { en: clip(draft.draft_translation_en, 1500) } : {}),
      code_qa: draft.qa_ok ? 'ok' : (draft.qa_reasons || 'check'),
    } : null,
  };
}

function ownerAnswers(db, limit = 10) {
  return db.prepare(`SELECT question, answer FROM cs_qa_reviews WHERE answer IS NOT NULL ORDER BY answered_at DESC LIMIT ?`).all(limit)
    .map((r) => `${clip(r.question, 140)} → ${clip(r.answer, 140)}`);
}

// Tickets with a draft that no reviewer has looked at in its current version (oldest first).
export function qaBatch(db, { store, limit = 30, includeReviewed = false, includePlaybook = true, now = Date.now() } = {}) {
  const cap = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 30));
  const tickets = [];
  let waiting = 0;
  for (const ticket of openTickets(db, { store, limit: 100 })) {
    if (ticket.draft_status === 'pending_claude') { waiting += 1; continue; }
    const draft = latestDraft(db, ticket.id);
    if (!draft) continue;
    if (!includeReviewed && reviewFor(db, ticket.id, draft.id)) continue;
    if (tickets.length >= cap) break;
    tickets.push(reviewPacket(db, ticket, { now }));
  }
  return {
    count: tickets.length,
    still_writing: waiting,
    rules: QA_RULES,
    owner_answers: ownerAnswers(db),
    ...(includePlaybook ? { playbook: playbookText(db, store ? String(store) : null) } : {}),
    tickets,
    next: 'Call cs_qa_submit once with every verdict, then cs_review_sheet and show the owner its text exactly.',
  };
}

// The owner said "offer 50%": another rung of the store's own ladder, amount worked out in
// code on what is still paid. Anything else (a custom amount, 100%) stays a desk decision.
export function ownerStep(decision, facts, store, pct) {
  if (pct == null) return decision;
  const steps = [Number(store?.ladder_first_pct ?? 30), Number(store?.ladder_label_pct ?? 50)];
  if (!steps.includes(Number(pct))) throw new ReviewError(400, `owner_offer_pct must be one of ${steps.join(', ')} (other amounts: use the desk)`);
  if (!facts?.found) throw new ReviewError(400, 'no order: cannot offer money');
  const refunded = (facts.refunds || []).reduce((s, x) => s + (Number(x?.amount) || 0), 0);
  const paid = Math.max(0, (Number(facts.paid_total) || 0) - refunded);
  const amount = Math.round(paid * Number(pct)) / 100;
  return { ...decision, action_type: Number(pct) === steps[1] ? 'offer_partial_refund_50' : 'offer_partial_refund_30', action: { ...(decision.action || {}), type: 'offer', pct: Number(pct), amount, currency: facts.currency } };
}

// reviews: [{ ticket_id, draft_version, verdict, line, body?, issues?, question?, supplier_note? }]
export function qaSubmit(db, { reviews = [], reviewer = 'claude', now = Date.now() } = {}) {
  const results = [];
  for (const r of (Array.isArray(reviews) ? reviews : []).slice(0, 60)) {
    const id = Number(r?.ticket_id);
    try {
      const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id);
      if (!ticket) throw new ReviewError(404, 'not found');
      if (!REVIEWABLE.includes(ticket.status)) throw new ReviewError(409, `ticket is ${ticket.status}`);
      const verdict = String(r.verdict || '').toLowerCase();
      if (!VERDICTS.includes(verdict)) throw new ReviewError(400, `verdict must be ${VERDICTS.join('|')}`);
      let draft = latestDraft(db, id);
      if (!draft) throw new ReviewError(409, 'no draft');
      if (r.draft_version != null && Number(r.draft_version) !== draft.version) throw new ReviewError(409, `draft changed (now v${draft.version}): review it again`);
      let finalVerdict = verdict;
      const issues = [];
      if (r.issues) issues.push(clip(r.issues, 400));
      if (verdict === 'fixed') {
        const body = String(r.body || '').trim();
        if (!body) throw new ReviewError(400, 'fixed needs body');
        if (PLACEHOLDER.test(body)) throw new ReviewError(400, 'body has a placeholder or flag');
        const { store, facts, decision: decided } = inputs(db, { ...ticket }, now);
        const decision = ownerStep(decided, facts, store, r.owner_offer_pct);
        const qa = qaDraft(body, { decision, facts, store, otherStores: listCsStores(db).filter((s) => s.store_slug !== store?.store_slug) });
        // A fix that fails the fact check never replaces the draft: the review becomes hold.
        if (!qa.ok) {
          finalVerdict = 'hold';
          issues.push(`your fix failed the code fact check: ${qa.reasons.join('; ')}`);
        }
      }
      if (verdict === 'fixed' && finalVerdict === 'fixed') {
        const body = String(r.body || '').trim();
        const qa = { ok: true, reasons: [] };
        const draftId = insertDraft(db, id, { body: body.slice(0, 8000), model: `qa-${reviewer}`, source: 'claude', qa, translation: r.draft_translation_en || null, now });
        db.prepare(`INSERT INTO cs_revisions (ticket_id, instruction, source, status, from_draft_id, to_draft_id, actor, created_at, done_at)
          VALUES (?, ?, 'mcp', 'done', ?, ?, ?, ?, ?)`).run(id, clip(`QA fix: ${r.issues || 'corrected'}`, 500), draft.id, draftId, reviewer, iso(now), iso(now));
        if (['approved', 'qa_approved', 'qa_hold'].includes(ticket.status)) db.prepare(`UPDATE cs_tickets SET status = 'drafted', scheduled_send_at = NULL WHERE id = ?`).run(id);
        draft = latestDraft(db, id);
      }
      const question = finalVerdict === 'ask' ? clip(r.question || r.issues || 'What should we do?', 400) : null;
      if (r.supplier_note) db.prepare('UPDATE cs_tickets SET claude_supplier_note = ? WHERE id = ?').run(clip(r.supplier_note, 2000), id);
      db.prepare(`INSERT INTO cs_qa_reviews (ticket_id, draft_id, draft_version, verdict, line, issues, question, reviewer, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, draft.id, draft.version, finalVerdict, clip(r.line, 120) || null, issues.join(' | ') || null, question, clip(reviewer, 40), iso(now));
      logEvent(db, { ticketId: id, storeSlug: ticket.store_slug, kind: 'qa_review', detail: `${finalVerdict} v${draft.version} by ${reviewer}`, now });
      results.push({ ticket_id: id, verdict: finalVerdict, draft_version: draft.version, ...(issues.length ? { issues: issues.join(' | ') } : {}) });
    } catch (error) {
      results.push({ ticket_id: id, error: error.message });
    }
  }
  return {
    results,
    saved: results.filter((r) => !r.error).length,
    errors: results.filter((r) => r.error).length,
    next: 'Call cs_review_sheet and show the owner its text exactly.',
  };
}

// Why the owner cannot send this one from chat (or null when they can).
export function blockerFor(db, ticket, { draft, decision, facts, messages }) {
  if (ticket.draft_status === 'pending_claude') return 'still writing';
  if (!draft) return 'no draft yet';
  if (facts?.has_open_dispute) return 'chargeback filed: answer in the desk';
  if (ticket.risk === 'fraud' || decision?.action?.fraud) return 'not their order: cancel + refund in Shopify first';
  if (SHOPIFY_FIRST.has(decision?.action_type) && decision?.allowed !== false && !decision?.action?.needs_address) return 'Shopify step first (cancel / address): do it in the desk';
  const lastIn = messages.filter((m) => m.direction === 'in').map((m) => m.sent_at || m.created_at).sort().pop();
  if (lastIn && draft.created_at && String(lastIn) > String(draft.created_at)) return 'customer wrote again after this draft';
  if (!draft.qa_ok) return `code QA: ${clip(draft.qa_reasons || 'facts check failed', 80)}`;
  if (PLACEHOLDER.test(draft.body || '')) return 'draft has a placeholder';
  return null;
}

// One row of the sheet.
export function sheetRow(db, ticket, now) {
  const { store, messages, facts, decision, draft } = inputs(db, ticket, now);
  const review = draft ? reviewFor(db, ticket.id, draft.id) : null;
  const blocked = blockerFor(db, ticket, { draft, decision, facts, messages });
  const trust = customerTrust(db, ticket, { facts, messages, now });
  const risk = chargebackRisk({ ticket, facts, messages, offers: offersFor(db, ticket.id), store, now });
  let lane;
  const fixable = blocked && /^(code QA|draft has a placeholder)/.test(blocked);
  if (fixable) lane = 'hold';
  else if (blocked) lane = 'desk';
  else if (review?.verdict === 'ask' && !review.answer) lane = 'ask';
  else if (review?.verdict === 'hold') lane = 'hold';
  else if (!review) lane = 'unreviewed';
  else if (MONEY_RX.test(String(decision.action_type || ticket.action_type || ''))) lane = 'money';
  else lane = 'ready';
  const wants = INTENT_PLAIN[String(ticket.intent || decision.intent || '').toUpperCase()] || 'Needs a read';
  const order = facts?.found ? facts.order_number : 'no order';
  const line = review?.line || `${wants} → ${decisionLine(decision, facts)}`;
  const tags = [];
  if (['high', 'filed'].includes(risk.level)) tags.push(`chargeback ${risk.level}`);
  if (trust.level !== 'normal') tags.push(`trust ${trust.level}`);
  const wait = Math.floor((now - Date.parse(ticket.last_inbound_at || ticket.created_at)) / 3600000);
  if (wait >= 48) tags.push(`waiting ${Math.floor(wait / 24)}d`);
  return {
    id: ticket.id,
    v: draft?.version ?? null,
    lane,
    store: storeTag(store),
    order,
    line: clip(line, 110),
    tags,
    ...(lane === 'desk' || fixable ? { why: blocked } : {}),
    ...(lane === 'ask' ? { question: review.question } : {}),
    ...(lane === 'hold' && !fixable ? { why: clip(review?.issues || 'reviewer could not fix it', 120) } : {}),
    supplier: (() => {
      if (ticket.supplier_sent_at) return null;
      const photos = (() => { try { return photoLinksFor(db, ticket.id, { now }); } catch { return []; } })();
      const msg = buildSupplierMessage({ ticket, facts, store, now, photos });
      if (!msg && !ticket.claude_supplier_note) return null;
      return { text: msg?.text || ticket.claude_supplier_note, whatsapp: store?.supplier_whatsapp || null, contact: store?.supplier_contact || null };
    })(),
  };
}

const LANES = [
  ['ready', 'READY: send as written'],
  ['money', 'MONEY: the reply offers money (the refund itself stays a desk click when they accept)'],
  ['ask', 'ASK YOU: answer with the letter or your words'],
  ['hold', 'HOLD: needs a rewrite (say what to change)'],
  ['unreviewed', 'NOT REVIEWED YET'],
  ['desk', 'IN THE DESK: needs a Shopify click or is not ready'],
];

// The owner's sheet: one numbered line per ticket. items maps the numbers to ticket ids and
// draft versions; pass those exact pairs to cs_send_reviewed.
export function reviewSheet(db, { store, limit = 50, now = Date.now() } = {}) {
  const rows = openTickets(db, { store, limit }).map((t) => sheetRow(db, t, now));
  const manyStores = new Set(rows.map((r) => r.store)).size > 1;
  const items = [];
  const out = [`Support review · ${rows.length} open · ${new Date(now).toISOString().slice(0, 10)}`];
  let n = 0;
  for (const [lane, title] of LANES) {
    const group = rows.filter((r) => r.lane === lane);
    if (!group.length) continue;
    out.push('', `${title} (${group.length})`);
    for (const r of group) {
      n += 1;
      items.push({ n, ticket_id: r.id, draft_version: r.v, lane });
      const extra = r.question ? `\n     ? ${r.question}` : r.why ? ` — ${r.why}` : '';
      out.push(`${String(n).padStart(2)}. ${manyStores ? `${r.store} ` : ''}${r.order} · ${r.line}${r.tags.length ? ` [${r.tags.join(', ')}]` : ''}${extra}`);
    }
  }
  // Supplier: one WhatsApp message per number, every claim in it, photos as links.
  const supplierRows = rows.filter((r) => r.supplier);
  const suppliers = [];
  if (supplierRows.length) {
    const byNumber = new Map();
    for (const r of supplierRows) {
      const key = r.supplier.whatsapp || r.supplier.contact || 'supplier';
      if (!byNumber.has(key)) byNumber.set(key, []);
      byNumber.get(key).push(r);
    }
    out.push('', `SUPPLIER (${supplierRows.length}): tap the link, WhatsApp opens with the message, press send`);
    for (const [key, group] of byNumber) {
      const text = group.map((r, i) => `${i + 1})\n${r.supplier.text}`).join('\n\n');
      const link = whatsappLink(group[0].supplier.whatsapp, text);
      suppliers.push({ to: key, ticket_ids: group.map((r) => r.id), text, whatsapp_url: link });
      out.push(`  ${group.map((r) => r.order).join(', ')} → ${link || `no WhatsApp number set (Settings → supplier WhatsApp); message: see suppliers[].text`}`);
    }
  }
  const unreviewed = rows.filter((r) => r.lane === 'unreviewed').length;
  out.push('', 'Reply like: "send all" · "send 1-9, 12" · "7: offer 50%" · "4: A" · "skip 3" · "5: shorter, more sorry"');
  return {
    text: out.join('\n'),
    items,
    counts: Object.fromEntries(LANES.map(([lane]) => [lane, rows.filter((r) => r.lane === lane).length])),
    suppliers,
    send_enabled: mcpSendEnabled(),
    how: [
      'Show the owner `text` exactly. Keep `items` to map numbers to ticket ids.',
      '"send all" = every READY and MONEY item; never ASK, HOLD, NOT REVIEWED or IN THE DESK unless the owner names that number.',
      'A change ("7: offer 50%", "4: A", "5: shorter"): rewrite that draft and save it with cs_qa_submit verdict fixed (for another ladder step pass owner_offer_pct; any other amount is a desk decision), then show the owner the new line and send that new draft_version.',
      'When a question is answered, call cs_answer_owner (save_rule when it is a rule for next time).',
      'Then cs_send_reviewed with the exact { ticket_id, draft_version } pairs. Report sent / skipped with the reason.',
      ...(unreviewed ? [`${unreviewed} not reviewed: run cs_qa_batch + cs_qa_submit first.`] : []),
    ].join(' '),
  };
}

export function mcpSendEnabled() {
  return String(process.env.CS_MCP_SEND || '').trim() === '1';
}

function sendCap() {
  const n = Number(process.env.CS_MCP_SEND_CAP);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 150;
}

function sentFromChatToday(db, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  return db.prepare(`SELECT COUNT(*) AS n FROM cs_events WHERE kind = 'mcp_sent' AND created_at >= ?`).get(`${day}T00:00:00.000Z`).n;
}

// items: [{ ticket_id, draft_version, override? }]. override: the owner named an ASK / HOLD /
// unreviewed line. Facts, code QA, a newer customer message and Shopify-first steps always block.
export async function sendReviewed(db, { items = [], actor = 'owner (MCP)', adapterFor, now = Date.now() } = {}) {
  if (!mcpSendEnabled()) {
    throw new ReviewError(403, 'Sending from chat is off. Tony: set CS_MCP_SEND=1 on Railway to allow it. Until then press Send in the desk (Inbox → Ready → Send all).');
  }
  const list = (Array.isArray(items) ? items : []).slice(0, 100);
  const results = [];
  let budget = sendCap() - sentFromChatToday(db, now);
  for (const item of list) {
    const id = Number(item?.ticket_id);
    const skip = (reason) => results.push({ ticket_id: id, sent: false, skipped: reason });
    const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id);
    if (!ticket) { skip('not found'); continue; }
    if (!SENDABLE_FROM.has(ticket.status)) { skip(`ticket is ${ticket.status}`); continue; }
    if (budget <= 0) { skip(`daily cap reached (${sendCap()} from chat)`); continue; }
    const { decision, facts, messages, draft } = inputs(db, { ...ticket }, now);
    if (!draft || Number(item.draft_version) !== draft.version) { skip(`draft changed (now v${draft?.version ?? '-'}): show the new line first`); continue; }
    const blocked = blockerFor(db, { ...ticket }, { draft, decision, facts, messages });
    if (blocked) { skip(blocked); continue; }
    const review = reviewFor(db, id, draft.id);
    const reviewedOk = review && ['ok', 'fixed'].includes(review.verdict);
    if (!reviewedOk && !item.override) { skip(review ? `review says ${review.verdict}: needs the owner to name it` : 'not reviewed'); continue; }
    const stamp = iso(now);
    db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, edited_body, note, reviewer, created_at)
      VALUES (?, ?, 'manager', 'approve', NULL, ?, ?, ?)`).run(id, draft.id, item.override ? 'sent from chat (owner override)' : 'sent from chat (QA reviewed)', clip(actor, 60), stamp);
    db.prepare(`UPDATE cs_tickets SET status = 'approved', updated_at = ? WHERE id = ?`).run(stamp, id);
    clearSchedule(db, id);
    const result = await sendTicket(db, id, adapterFor ? { adapterFor } : {});
    if (result.error) { results.push({ ticket_id: id, sent: false, error: result.error }); continue; }
    budget -= 1;
    logEvent(db, { ticketId: id, storeSlug: ticket.store_slug, kind: 'mcp_sent', detail: `draft v${draft.version}${item.override ? ' override' : ''}`, now });
    results.push({ ticket_id: id, sent: true, ...(result.warning ? { warning: result.warning } : {}) });
  }
  return { sent: results.filter((r) => r.sent).length, skipped: results.filter((r) => !r.sent).length, results };
}

// The owner's answer to a reviewer question. rule: { title, body, store_slug? } saves it to the
// playbook (logged, undoable) so the next drafts and reviews follow it.
export function answerOwner(db, { ticket_id: ticketId, answer, rule = null, actor = 'owner (MCP)', now = Date.now() } = {}) {
  const id = Number(ticketId);
  const text = clip(answer, 1000);
  if (!text) throw new ReviewError(400, 'answer is required');
  const q = db.prepare(`SELECT * FROM cs_qa_reviews WHERE ticket_id = ? AND verdict = 'ask' AND answer IS NULL ORDER BY id DESC LIMIT 1`).get(id);
  if (!q) throw new ReviewError(404, 'no open question on this ticket');
  db.prepare('UPDATE cs_qa_reviews SET answer = ?, answered_at = ? WHERE id = ?').run(text, iso(now), q.id);
  db.prepare(`INSERT INTO cs_notes (ticket_id, author, body, created_at) VALUES (?, ?, ?, ?)`).run(id, clip(actor, 60), `Owner: ${text}`, iso(now));
  let saved = null;
  if (rule?.title && rule?.body) {
    const out = upsertPlaybookRule(db, { title: clip(rule.title, 120), body: clip(rule.body, 2000), store_slug: rule.store_slug || null }, { actor, source: 'mcp' });
    if (out.error) throw new ReviewError(400, out.error);
    saved = out.rule?.id ?? out.id ?? true;
  }
  return {
    answered: true,
    question: q.question,
    rule_saved: saved,
    next: 'Rewrite the draft to follow the answer and save it with cs_qa_submit (verdict fixed), then show the owner the new line.',
  };
}

export function markSupplierSent(db, { ticket_ids: ids = [], now = Date.now() } = {}) {
  const stamp = iso(now);
  let n = 0;
  for (const id of (Array.isArray(ids) ? ids : []).map(Number).filter(Number.isFinite).slice(0, 100)) {
    n += db.prepare('UPDATE cs_tickets SET supplier_sent_at = ?, updated_at = ? WHERE id = ? AND supplier_sent_at IS NULL').run(stamp, stamp, id).changes;
  }
  return { marked: n };
}
