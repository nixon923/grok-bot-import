// v7, lighter in R120: the customer service manager. Claude or Grok reads the drafted replies in
// one pass over MCP (manager.js builds the text), and answers with exceptions only. Code still
// decides money and checks facts.
//
//   qaSubmit     ok | fixed (whole body or find/replace) | hold | ask (question) | no_reply
//   reviewSheet  one numbered line per ticket for the owner in chat
//   sendReviewed sends exactly the draft versions the owner saw. Off unless CS_MCP_SEND=1
//   answerOwner  the owner's answer to a question, optionally saved as a playbook rule
//
// Never refunds, cancels or edits an order: those stay clicks in the desk.
import { caseInputs, onlyPrimaries, settleCovered } from './person.js';
import { sortItems } from './items.js';
import { chargebackRisk } from './approach.js';
import { supplierFor, whatsappLink } from './desk.js';
import { upsertPlaybookRule } from './deskSettings.js';
import { activeOrderCheck } from './orderCheck.js';
import { photoLinksFor } from './photoLinks.js';
import { decide } from './policy.js';
import { qaDraft } from './qa.js';
import { offersFor } from './refunds.js';
import { returnWindow } from './returnWindow.js';
import { insertDraft, ladderStep } from './revise.js';
import { getCsStore, listCsStores, storeDisplayName } from './schema.js';
import { sendBody, sendTicket } from './send.js';
import { INTENT_PLAIN } from './steps.js';
import { customerTrust } from './trust.js';
import { clearSchedule, logEvent } from './workflow.js';

export const VERDICTS = ['ok', 'fixed', 'hold', 'ask', 'no_reply'];
export const REVIEWABLE = ['drafted', 'needs_info', 'escalated', 'qa_hold', 'approved', 'qa_approved'];
const SENDABLE_FROM = new Set(REVIEWABLE);
export const MONEY_RX = /offer_partial_refund|issue_refund/;
const SHOPIFY_FIRST = new Set(['cancel_order', 'change_address']);
export const PLACEHOLDER = /\{\{[^}]*\}\}|\[(?:Name|First Name|Order Number|ESCALATE|HIGH RISK|SUPPLIER WHATSAPP|SKIP)\]/i;
const DAY = 86400000;

export class ReviewError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const iso = (ms) => new Date(ms).toISOString();
export function short(iso8601) {
  const t = Date.parse(iso8601 || '');
  return Number.isFinite(t) ? new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }) : '';
}
export function money(n, currency) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  const sym = { USD: '$', CAD: '$', AUD: '$', GBP: '£', EUR: '€' }[String(currency || '').toUpperCase()] ?? '';
  return `${sym}${v.toFixed(2)}`;
}
export function clip(text, max) {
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
  const cap = Math.min(600, Math.max(1, Math.floor(Number(limit)) || 50));
  const rows = db.prepare(`SELECT t.* FROM cs_tickets t WHERE ${where} ORDER BY t.last_inbound_at ASC, t.id ASC LIMIT 1000`).all(...args).map((r) => ({ ...r }));
  return onlyPrimaries(db, rows).slice(0, cap); // one reply per person and order: the newest email
}

export const otherStoresOf = (db, store) => listCsStores(db).filter((s) => s.store_slug !== store?.store_slug);

// A draft that failed the fact check when it was written is checked again with today's order and
// the whole conversation: a tracking number that has shown up since is no longer a problem.
function freshCheck(db, draft, { decision, facts, store, messages }) {
  if (!draft || draft.qa_ok || draft.model === 'template-fallback') return draft;
  const again = qaDraft(draft.body, { decision, facts, store, thread: messages, otherStores: otherStoresOf(db, store) });
  return { ...draft, qa_ok: again.ok ? 1 : 0, qa_reasons: again.reasons.join('; ') || null };
}

// Everything a reviewer or the sheet needs about one ticket, from the desk's own data.
export function inputs(db, ticket, now) {
  const store = getCsStore(db, ticket.store_slug);
  const { messages, facts, lastIn, text, group, supplier_sent_at: told } = caseInputs(db, ticket, { now });
  const decision = decide({ text, facts, store, now, orderCheck: activeOrderCheck(db, ticket.id), messages });
  const draft = freshCheck(db, latestDraft(db, ticket.id), { decision, facts, store, messages });
  return { store, messages, facts, lastIn, decision, draft, group, told };
}

// "#AH1452 · $59.99 paid · 1x Linen Shirt (M) · shipped Dec 2 YunExpress · in transit 18d · returns open 12d"
export function orderLine(facts, store, now = Date.now()) {
  if (!facts?.found) return facts?.lookup_error ? `no order found (${clip(facts.lookup_error, 60)})` : 'no order found';
  const parts = [`${facts.order_number}`];
  const refunded = (facts.refunds || []).reduce((s, r) => s + (Number(r?.amount) || 0), 0);
  parts.push(`${money(facts.paid_total, facts.currency)} ${facts.financial_status || 'paid'}${refunded > 0 ? ` (refunded ${money(refunded, facts.currency)})` : ''}`);
  const items = sortItems(facts.line_items).slice(0, 3).map((i) => `${i.qty || 1}x ${clip(i.title, 40)}${i.variant ? ` (${clip(i.variant, 20)})` : ''}`);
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

// The owner said "offer 50%": another rung of the store's own ladder, amount worked out in
// code on what is still paid. Anything else (a custom amount, 100%) stays a desk decision.
export function ownerStep(decision, facts, store, pct) {
  if (pct == null) return decision;
  const steps = [Number(store?.ladder_first_pct ?? 30), Number(store?.ladder_label_pct ?? 50)];
  if (!steps.includes(Number(pct))) throw new ReviewError(400, `owner_offer_pct must be one of ${steps.join(', ')} (other amounts: use the desk)`);
  if (!facts?.found) throw new ReviewError(400, 'no order: cannot offer money');
  return ladderStep(decision, facts, store, pct);
}

// "41v3" -> { ticket_id: 41, draft_version: 3 }. The version is required: a verdict is about one text.
function ref(value) {
  const m = String(value ?? '').trim().match(/^#?(\d+)\s*v\s*(\d+)$/i);
  if (!m) throw new ReviewError(400, `"${clip(value, 20)}" is not a reply id (use the id from cs_qa_batch, like 41v3)`);
  return { ticket_id: Number(m[1]), draft_version: Number(m[2]) };
}

// The short form the manager answers with -> the same reviews the long form gives.
function expand({ ok = [], fix = [], ask = [], hold = [], no_reply: noReply = [], reviews = [] }) {
  const out = [];
  const add = (id, build) => { try { out.push({ ...ref(id), ...build() }); } catch (error) { out.push({ bad: String(id), error: error.message }); } };
  for (const id of ok) add(id, () => ({ verdict: 'ok' }));
  for (const id of noReply) add(id, () => ({ verdict: 'no_reply' }));
  for (const h of hold) add(h?.id, () => ({ verdict: 'hold', issues: h.why }));
  for (const a of ask) add(a?.id, () => ({ verdict: 'ask', question: a.question }));
  // Several edits of one reply count as one fix.
  const byId = new Map();
  for (const f of fix) byId.set(String(f?.id), [...(byId.get(String(f?.id)) || []), f]);
  for (const [id, edits] of byId) add(id, () => ({ verdict: 'fixed', edits, issues: edits.map((e) => e.why).filter(Boolean).join('; ') || undefined, owner_offer_pct: edits.find((e) => e.owner_offer_pct)?.owner_offer_pct }));
  return [...out, ...(Array.isArray(reviews) ? reviews : [])];
}

// Small edits instead of the whole email: find must be in the reply exactly once.
function applyEdits(body, edits) {
  let out = String(body || '');
  for (const e of edits) {
    if (e.body) { out = String(e.body); continue; }
    const find = String(e.find || '');
    if (!find) throw new ReviewError(400, 'a fix needs find and replace (or body)');
    const n = out.split(find).length - 1;
    if (n !== 1) throw new ReviewError(400, n ? `"${clip(find, 40)}" is in the reply ${n} times: use a longer piece` : `"${clip(find, 40)}" is not in the reply`);
    out = out.replace(find, () => String(e.replace ?? ''));
  }
  return out.replace(/\n{3,}/g, '\n\n').trim();
}

// ok / no_reply: ["41v3"] · fix: [{ id, find, replace }] · ask: [{ id, question }] · hold: [{ id, why }]
// reviews: the long form, [{ ticket_id, draft_version, verdict, line, body?, issues?, question? }]
export function qaSubmit(db, { reviewer = 'claude', now = Date.now(), ...input } = {}) {
  const results = [];
  for (const r of expand(input).slice(0, 100)) {
    if (r.bad) { results.push({ ticket_id: null, error: r.error }); continue; }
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
      const fixedBody = verdict !== 'fixed' ? '' : r.edits ? applyEdits(sendBody(db, id), r.edits) : String(r.body || '').trim();
      if (verdict === 'fixed') {
        const body = fixedBody;
        if (!body) throw new ReviewError(400, 'fixed needs body');
        if (PLACEHOLDER.test(body)) throw new ReviewError(400, 'body has a placeholder or flag');
        const { store, messages, facts, decision: decided } = inputs(db, { ...ticket }, now);
        const decision = ownerStep(decided, facts, store, r.owner_offer_pct);
        const qa = qaDraft(body, { decision, facts, store, thread: messages, otherStores: otherStoresOf(db, store) });
        // A fix that fails the fact check never replaces the draft: the review becomes hold.
        if (!qa.ok) {
          finalVerdict = 'hold';
          issues.push(`your fix failed the code fact check: ${qa.reasons.join('; ')}`);
        }
      }
      if (verdict === 'fixed' && finalVerdict === 'fixed') {
        const body = fixedBody;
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
// Set aside for a person, on this email or on another open one of the same case.
export const isFlagged = (ticket, group) => Boolean(ticket.manager_escalated || group?.covered?.some((t) => t.manager_escalated));

export function blockerFor(db, ticket, { draft, decision, facts, messages, group = null }) {
  if ((group?.primary_id ?? ticket.id) !== ticket.id) return 'they sent a newer email: answer that one, it covers this';
  if (isFlagged(ticket, group)) return 'flagged: a person has it';
  if (ticket.draft_status === 'pending_claude') return 'still writing';
  if (!draft) return 'no draft yet';
  if (messages.some((m) => m.direction === 'in' && /@(?:[\w-]+\.)*bbb\.org\b/i.test(m.from_email || ''))) return 'BBB notice: answer it on bbb.org, not by email';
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
  const { store, messages, facts, decision, draft, group, told } = inputs(db, ticket, now);
  const review = draft ? reviewFor(db, ticket.id, draft.id) : null;
  const blocked = blockerFor(db, ticket, { draft, decision, facts, messages, group });
  const trust = customerTrust(db, ticket, { facts, messages, now });
  const risk = chargebackRisk({ ticket, facts, messages, offers: offersFor(db, ticket.id), store, now });
  let lane;
  const fixable = blocked && /^(code QA|draft has a placeholder)/.test(blocked);
  if (fixable) lane = 'hold';
  else if (blocked && (review?.verdict !== 'no_reply' || facts?.has_open_dispute)) lane = 'desk';
  else if (review?.verdict === 'ask' && !review.answer) lane = 'ask';
  else if (review?.verdict === 'hold') lane = 'hold';
  else if (review?.verdict === 'no_reply') lane = 'close';
  else if (!review) lane = decision.intent === 'OUTREACH' ? 'ours' : 'unreviewed'; // R122: written with the owner, nothing to review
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
      if (told) return null;
      const photos = (() => { try { return photoLinksFor(db, ticket.id, { now }); } catch { return []; } })();
      const msg = supplierFor({ ticket, facts, store, now, photos, messages });
      if (!msg?.text) return null;
      return { text: msg.text, whatsapp: store?.supplier_whatsapp || null, contact: store?.supplier_contact || null };
    })(),
  };
}

const LANES = [
  ['ready', 'READY: send as written'],
  ['money', 'MONEY: the reply offers money (the refund itself stays a desk click when they accept)'],
  ['close', 'NO REPLY NEEDED: closed without an email'],
  ['ask', 'ASK YOU: answer with the letter or your words'],
  ['ours', 'OUR OWN EMAILS: we write first, name the number to send it'],
  ['hold', 'HOLD: needs a rewrite (say what to change)'],
  ['unreviewed', 'NOT REVIEWED YET'],
  ['desk', 'IN THE DESK: needs a Shopify click or is not ready'],
];

// The owner's sheet: one numbered line per ticket. items maps the numbers to ticket ids and
// draft versions; pass those exact pairs to cs_send_reviewed.
export function reviewSheet(db, { store, limit = 50, now = Date.now() } = {}) {
  const rows = openTickets(db, { store, limit: Math.min(100, Number(limit) || 50) }).map((t) => sheetRow(db, t, now));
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
      const text = group.map((r) => r.supplier.text).join('\n\n');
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
      '"send all" = every READY, MONEY and NO REPLY item; never ASK, OUR OWN, HOLD, NOT REVIEWED or IN THE DESK unless the owner names that number.',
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
    const { decision, facts, messages, draft, group } = inputs(db, { ...ticket }, now);
    if (!draft || Number(item.draft_version) !== draft.version) { skip(`draft changed (now v${draft?.version ?? '-'}): show the new line first`); continue; }
    const review = reviewFor(db, id, draft.id);
    if (review?.verdict === 'no_reply' && !facts?.has_open_dispute) {
      closeQuietly(db, ticket, { actor, now });
      results.push({ ticket_id: id, sent: false, closed: true });
      continue;
    }
    const blocked = blockerFor(db, { ...ticket }, { draft, decision, facts, messages, group });
    if (blocked) { skip(blocked); continue; }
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
  return { sent: results.filter((r) => r.sent).length, closed: results.filter((r) => r.closed).length, skipped: results.filter((r) => !r.sent && !r.closed).length, results };
}

// A pitch, a notice, a thank-you: out of the inbox without an email. Reopen brings it back.
export function closeQuietly(db, ticket, { actor = 'owner', now = Date.now() } = {}) {
  db.prepare(`UPDATE cs_tickets SET status = 'closed', updated_at = ? WHERE id = ?`).run(iso(now), ticket.id);
  clearSchedule(db, ticket.id);
  logEvent(db, { ticketId: ticket.id, storeSlug: ticket.store_slug, kind: 'closed_by_desk', detail: `${clip(actor, 40)}: no reply needed`, now });
  settleCovered(db, ticket, { now });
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
