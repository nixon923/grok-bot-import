// Bulk review board: the desk version of the v7 review sheet. One card per open reply, each with
// the whole story (what they said, their order, what code decided, any warning) and one plain
// "what to do". Cards fall into three groups:
//
//   go    Good to go: Claude/Grok checked it, or (no AI needed) the code rules call it safe.
//         Ticked by default. Money offers stay here but show the amount.
//   you   Needs you: a question to answer, a mistake to fix, a reply nobody checked yet, or the
//         customer wrote again. Never ticked until the person acts.
//   desk  Do in the Inbox: chargebacks, "not my order", Shopify-first steps, still writing.
//         Cannot be ticked.
//
// Sending re-checks every card on the server: the exact draft version and body the person saw,
// the same blockers as chat (review.js), and VA limits (money is manager work). Nothing here
// refunds, cancels or edits an order.
import crypto from 'node:crypto';
import { chargebackRisk } from './approach.js';
import { cleanEmailText } from './cleanText.js';
import { attachmentsOf, buildSupplierMessage, edgeFlags, waiting, whatsappLink } from './desk.js';
import { photoLinksFor } from './photoLinks.js';
import { stripQuoted } from './prompts.js';
import { qaDraft } from './qa.js';
import { offersFor } from './refunds.js';
import { insertDraft } from './revise.js';
import {
  answerOwner, blockerFor, decisionLine, inputs, latestDraft, MONEY_RX, openTickets, orderLine, PLACEHOLDER, reviewFor, ReviewError,
} from './review.js';
import { getCsStore, listCsStores, storeDisplayName } from './schema.js';
import { sendBody, sendTicket } from './send.js';
import { INTENT_PLAIN } from './steps.js';
import { customerTrust } from './trust.js';
import { clearSchedule, logEvent, MONEY_ACTIONS } from './workflow.js';

const iso = (ms) => new Date(ms).toISOString();
const SAFE_RISK = new Set(['', 'none', 'vip']);
const OPEN_FOR_EDIT = new Set(['drafted', 'needs_info', 'escalated', 'qa_hold', 'approved', 'qa_approved']);

function clip(text, max) {
  const s = String(text || '').replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
function money(n, currency) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  const sym = { USD: '$', CAD: '$', AUD: '$', GBP: '£', EUR: '€' }[String(currency || '').toUpperCase()] ?? '';
  return `${sym}${v.toFixed(2)}`;
}
function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}
// A short fingerprint of the exact text the person read. Sending checks it again.
export function bodySig(body) {
  return crypto.createHash('sha1').update(String(body || '')).digest('hex').slice(0, 12);
}

// "2nd refund this year. A) 30% keep it  B) return only" -> { text, options: [{ key, text }] }
export function parseQuestion(question) {
  const raw = String(question || '').trim();
  if (!raw) return null;
  const options = [];
  const rx = /(?:^|\s)([A-D])\)\s*(.+?)(?=\s+[A-D]\)|$)/gs;
  let first = -1;
  for (const m of raw.matchAll(rx)) {
    if (first < 0) first = m.index;
    options.push({ key: m[1], text: m[2].trim().replace(/[.;,]$/, '') });
  }
  const text = (first > 0 ? raw.slice(0, first) : options.length ? '' : raw).trim().replace(/[:\-–]\s*$/, '');
  return { text: text || 'Which one?', options };
}

// The blockers from review.js, in words anyone understands, plus what can be done here.
function plainBlocker(why) {
  const w = String(why || '');
  if (w === 'still writing') return { kind: 'writing', todo: 'The reply is still being written. It shows up here when ready.' };
  if (w === 'no draft yet') return { kind: 'writing', todo: 'No reply written yet. Open it in the Inbox to write one.' };
  if (w.startsWith('chargeback')) return { kind: 'desk', todo: 'They filed a chargeback. Answer this one in the Inbox.' };
  if (w.startsWith('not their order')) return { kind: 'desk', todo: 'They say it is not their order. Cancel and refund it in Shopify first, then reply.' };
  if (w.startsWith('Shopify step')) return { kind: 'desk', todo: 'Needs a cancel or address change in Shopify first. Do it in the Inbox.' };
  if (w.startsWith('customer wrote again')) return { kind: 'stale', todo: 'They wrote again after this reply was written. Write a new reply, or edit this one.' };
  if (w.startsWith('code QA')) return { kind: 'fix', todo: `The reply has a fact that is not on the order: ${w.replace(/^code QA:\s*/, '')}. Edit it to fix.` };
  if (w.startsWith('draft has a placeholder')) return { kind: 'fix', todo: 'The reply still has a blank to fill in (like [Name]). Edit it to fix.' };
  return { kind: 'desk', todo: clip(w, 140) || 'Open it in the Inbox.' };
}

// The whole conversation, newest last, readable (no quoted history, no HTML).
function conversation(messages) {
  const list = messages.filter((m) => m.direction === 'in' || m.direction === 'out').slice(-10);
  const lastInId = [...list].reverse().find((m) => m.direction === 'in')?.id;
  return {
    earlier: Math.max(0, messages.length - list.length),
    messages: list.map((m) => {
      const atts = attachmentsOf(m).map((a, index) => ({ index, filename: a.filename || '', mime_type: a.mime_type || '', size: a.size || 0, content_id: a.content_id || null }));
      return {
        id: m.id,
        who: m.direction === 'out' ? 'us' : 'them',
        at: m.sent_at || m.created_at,
        text: clip(stripQuoted(cleanEmailText(m.body_text || '')), m.id === lastInId ? 3000 : 900),
        ...(m.translation_en ? { en: clip(m.translation_en, 1500) } : {}),
        ...(atts.length ? { attachments: atts } : {}),
        latest: m.id === lastInId,
      };
    }),
  };
}

// No AI needed: a draft the code alone calls safe. No money, no risk, no manager flag, facts
// checked, the writer did not fall back to a template, and the customer is not on watch.
function rulesSafe({ ticket, draft, decision, flags, trust, risk }) {
  if (!['drafted', 'needs_info'].includes(ticket.status)) return false;
  if (!draft?.qa_ok || draft.model === 'template-fallback') return false;
  if (MONEY_RX.test(String(decision?.action_type || '')) || MONEY_ACTIONS.has(ticket.action_type)) return false;
  if (['escalate_other', 'escalate_dispute'].includes(decision?.action_type)) return false;
  if (!SAFE_RISK.has(String(ticket.risk ?? ''))) return false;
  if (ticket.needs_manager || ticket.manager_escalated) return false;
  if (flags.some((f) => f.manager)) return false;
  if (trust.level !== 'normal') return false;
  if (['high', 'filed'].includes(risk.level)) return false;
  return true;
}

function moneyOffer(ticket, decision, facts) {
  const fromDecision = MONEY_RX.test(String(decision?.action_type || '')) ? decision.action : null;
  const a = fromDecision || (MONEY_ACTIONS.has(ticket.action_type) && ticket.action_type !== 'cancel_order' ? safeJson(ticket.action_json) : null);
  if (!a) return null;
  const currency = a.currency || facts?.currency;
  const amount = Number(a.amount);
  return {
    amount: Number.isFinite(amount) ? amount : null,
    currency: currency || null,
    pct: a.pct ?? null,
    text: Number.isFinite(amount) ? `Offers ${money(amount, currency)} back${a.pct ? ` (${a.pct}%)` : ''}` : 'Offers money back',
  };
}

// One card. manager: the person may send money offers (VAs may not).
export function boardCard(db, ticketOrId, { now = Date.now(), manager = true } = {}) {
  const ticket = typeof ticketOrId === 'object' ? ticketOrId : db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(ticketOrId));
  if (!ticket) return null;
  const t = { ...ticket };
  const { store, messages, facts, decision, draft } = inputs(db, t, now);
  const review = draft ? reviewFor(db, t.id, draft.id) : null;
  const blocked = blockerFor(db, t, { draft, decision, facts, messages });
  const trust = customerTrust(db, t, { facts, messages, now });
  const risk = chargebackRisk({ ticket: t, facts, messages, offers: offersFor(db, t.id), store, now });
  const flags = edgeFlags({ ticket: t, facts, messages, store, now });
  const offer = moneyOffer(t, decision, facts);
  const body = draft ? sendBody(db, t.id) : '';
  const human = /^person/.test(String(review?.reviewer || ''));
  const reviewer = human ? 'you' : review ? (/grok/i.test(review.reviewer || '') ? 'Grok' : 'Claude') : null;

  let group = 'you';
  let kind;
  let todo = '';
  let checkedBy = null;
  let canTick = true;
  if (blocked) {
    const b = plainBlocker(blocked);
    kind = b.kind;
    todo = b.todo;
    canTick = false;
    group = ['fix', 'stale'].includes(kind) ? 'you' : 'desk';
  } else if (review?.verdict === 'ask' && !review.answer) {
    kind = 'ask';
    todo = 'Answer the question below. Then the reply can go.';
    canTick = false;
  } else if (review?.verdict === 'ask' && review.answer) {
    kind = 'answered';
    todo = `You answered "${clip(review.answer, 80)}". Make sure the reply matches: edit it or tap Change it. Then tick it.`;
  } else if (review?.verdict === 'hold') {
    kind = 'flagged';
    todo = `${reviewer || 'The checker'} flagged it: ${clip(review.issues || 'it could not fix the reply', 160)}. Edit it, or tick it if you think it is fine.`;
  } else if (review && ['ok', 'fixed'].includes(review.verdict)) {
    group = 'go';
    kind = offer ? 'money' : 'ready';
    checkedBy = reviewer;
  } else if (rulesSafe({ ticket: t, draft, decision, flags, trust, risk })) {
    group = 'go';
    kind = 'ready';
    checkedBy = 'rules';
  } else {
    kind = 'read';
    todo = offer ? `${offer.text}. Nobody has checked it yet: read it, then tick it.` : 'Nobody has checked this reply yet. Read it, then tick it if it is right.';
  }
  // VAs never send money offers; a manager does (the same rule as the Inbox).
  if (canTick && !manager && (offer || t.status === 'escalated' || t.manager_escalated || t.status === 'qa_hold')) {
    canTick = false;
    if (group === 'go') group = 'you';
    todo = offer ? `${offer.text}. A manager sends replies that offer money.` : 'This one is waiting for a manager.';
  }

  const warnings = [];
  if (facts?.has_open_dispute) warnings.push({ level: 'red', text: 'Chargeback filed' });
  else if (['high', 'filed'].includes(risk.level)) warnings.push({ level: 'red', text: `Chargeback risk${risk.reasons?.[0] ? `: ${clip(risk.reasons[0], 70)}` : ''}` });
  if (trust.level === 'high') warnings.push({ level: 'red', text: `Be careful: ${clip(trust.text, 110)}` });
  else if (trust.level === 'watch') warnings.push({ level: 'amber', text: `Watch: ${clip(trust.text, 110)}` });
  for (const f of flags) if (f.manager && !warnings.some((w) => w.text === f.label)) warnings.push({ level: 'amber', text: f.label });
  if (offer) warnings.unshift({ level: 'money', text: offer.text });

  const wait = waiting(t, store?.sla_hours, now);
  const wants = INTENT_PLAIN[String(t.intent || decision.intent || '').toUpperCase()] || 'Needs a read';
  const supplier = (() => {
    if (t.supplier_sent_at) return false;
    try {
      const msg = buildSupplierMessage({ ticket: t, facts, store, now, messages, photos: photoLinksFor(db, t.id, { now }) });
      const text = msg?.text || t.claude_supplier_note || '';
      return text ? { text, problem: msg?.problem || 'Supplier', whatsapp_url: whatsappLink(store?.supplier_whatsapp, text) } : false;
    } catch { return false; }
  })();
  return {
    id: t.id,
    v: draft?.version ?? null,
    sig: draft ? bodySig(body) : null,
    group,
    kind,
    can_tick: canTick && Boolean(draft),
    ticked: group === 'go' && canTick && Boolean(draft),
    checked_by: checkedBy,
    todo,
    store_slug: t.store_slug,
    store_name: store ? storeDisplayName(store) : t.store_slug,
    customer: t.customer_name || t.customer_email || 'Customer',
    email: t.customer_email || '',
    subject: t.subject || '',
    wants,
    headline: clip(review?.line || `${wants} → ${decisionLine(decision, facts)}`, 120),
    waited: wait.label,
    late: wait.late,
    order: { found: Boolean(facts?.found), number: facts?.found ? facts.order_number : null, line: orderLine(facts, store, now) },
    decided: (() => { const line = decisionLine(decision, facts); return line.endsWith('…') && decision?.reason ? clip(decision.reason, 500) : line; })(),
    money: offer,
    warnings,
    question: kind === 'ask' ? parseQuestion(review.question) : null,
    answer: review?.answer || null,
    thread: conversation(messages),
    reply: draft ? { body, version: draft.version, by: draft.draft_source || draft.model || '', en: draft.draft_translation_en || null } : null,
    supplier,
  };
}

const GROUP_ORDER = { you: 0, go: 1, desk: 2 };

// The whole board: every open reply (oldest waiting first), grouped, with plain counts.
export function reviewBoard(db, { store, limit = 60, now = Date.now(), manager = true } = {}) {
  const cap = Math.min(100, Math.max(1, Math.floor(Number(limit)) || 60));
  const cards = [];
  for (const ticket of openTickets(db, { store, limit: cap })) {
    try {
      const card = boardCard(db, ticket, { now, manager });
      if (card) cards.push(card);
    } catch (error) {
      cards.push({ id: ticket.id, group: 'desk', kind: 'desk', can_tick: false, ticked: false, todo: `Could not read this one (${clip(error.message, 80)}). Open it in the Inbox.`, customer: ticket.customer_name || ticket.customer_email || 'Customer', headline: ticket.subject || '', warnings: [], thread: { earlier: 0, messages: [] }, order: { line: '' } });
    }
  }
  const count = (g) => cards.filter((c) => c.group === g).length;
  const go = count('go');
  const you = count('you');
  const desk = count('desk');
  const moneyCount = cards.filter((c) => c.group === 'go' && c.money).length;
  const parts = [];
  if (go) parts.push(`${go} look${go === 1 ? 's' : ''} good and ${go === 1 ? 'is' : 'are'} ticked`);
  if (you) parts.push(`${you} need${you === 1 ? 's' : ''} you`);
  if (desk) parts.push(`${desk} must be done in the Inbox`);
  return {
    total: cards.length,
    counts: { go, you, desk, money: moneyCount },
    summary: cards.length ? `${cards.length} email${cards.length === 1 ? '' : 's'} waiting. ${parts.join(', ')}.` : 'Nothing waiting. All caught up.',
    stores: listCsStores(db).map((s) => ({ store_slug: s.store_slug, name: storeDisplayName(s) })),
    cards: cards.sort((a, b) => GROUP_ORDER[a.group] - GROUP_ORDER[b.group]),
  };
}

function needsSample(ticket, store, random) {
  if (MONEY_ACTIONS.has(ticket.action_type)) return true;
  if (ticket.risk && !SAFE_RISK.has(String(ticket.risk))) return true;
  return random() < Number(store?.qa_sample_rate ?? 0.1);
}

// items: [{ ticket_id, draft_version, sig }]. Re-checks every card; sends only what can go.
export async function boardSend(db, { items = [], actor = 'owner', manager = true, adapterFor, random = Math.random, now = Date.now() } = {}) {
  const list = (Array.isArray(items) ? items : []).slice(0, 100);
  const results = [];
  for (const item of list) {
    const id = Number(item?.ticket_id);
    const skip = (reason) => results.push({ ticket_id: id, sent: false, reason });
    const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id);
    if (!ticket) { skip('Not found.'); continue; }
    if (!OPEN_FOR_EDIT.has(ticket.status)) { skip(ticket.status === 'sent' ? 'Already sent.' : `It is ${ticket.status} now.`); continue; }
    let card;
    try { card = boardCard(db, ticket, { now, manager }); } catch (error) { skip(`Could not check it: ${error.message}`); continue; }
    if (!card?.reply || Number(item.draft_version) !== card.v || (item.sig && item.sig !== card.sig)) { skip('The reply changed since you looked. Read it again.'); continue; }
    if (!card.can_tick) { skip(card.todo || 'It cannot be sent from here.'); continue; }
    const store = getCsStore(db, ticket.store_slug);
    const stamp = iso(now);
    const draft = latestDraft(db, id);
    db.prepare(`INSERT INTO cs_reviews (ticket_id, draft_id, role, decision, edited_body, note, reviewer, created_at)
      VALUES (?, ?, ?, 'approve', NULL, ?, ?, ?)`).run(id, draft.id, manager ? 'manager' : 'va', `bulk review (${card.kind}${card.checked_by ? `, checked by ${card.checked_by}` : ''})`, clip(actor, 60), stamp);
    // A VA's approvals are sampled for a manager, as in the Inbox.
    if (!manager && needsSample(ticket, store, random)) {
      db.prepare(`UPDATE cs_tickets SET status = 'qa_hold', updated_at = ? WHERE id = ?`).run(stamp, id);
      logEvent(db, { ticketId: id, storeSlug: ticket.store_slug, kind: 'approved', detail: 'qa_hold (bulk review sample)', now });
      results.push({ ticket_id: id, sent: false, held: true, reason: 'Picked for a manager spot check. A manager sends it.' });
      continue;
    }
    db.prepare(`UPDATE cs_tickets SET status = 'approved', updated_at = ? WHERE id = ?`).run(stamp, id);
    clearSchedule(db, id);
    const result = await sendTicket(db, id, adapterFor ? { adapterFor } : {});
    if (result.error) { results.push({ ticket_id: id, sent: false, reason: `Email failed: ${result.error}` }); continue; }
    logEvent(db, { ticketId: id, storeSlug: ticket.store_slug, kind: 'board_sent', detail: `draft v${card.v} (${card.kind})`, now });
    results.push({ ticket_id: id, sent: true, ...(result.sent === 'mock' ? { mock: true } : {}), ...(result.warning ? { warning: result.warning } : {}) });
  }
  const sent = results.filter((r) => r.sent).length;
  if (list.length) logEvent(db, { kind: 'bulk_send', detail: `board ${sent}/${list.length}`, now });
  return { sent, not_sent: results.length - sent, results };
}

// The person rewrote the reply. The code fact check runs on it: a pass counts as reviewed by a
// person (it moves to Good to go); a fail is saved but cannot be sent until fixed.
export function boardEdit(db, { ticket_id: ticketId, draft_version: version, body, actor = 'owner', manager = true, now = Date.now() } = {}) {
  const id = Number(ticketId);
  const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id);
  if (!ticket) throw new ReviewError(404, 'Not found.');
  if (!OPEN_FOR_EDIT.has(ticket.status)) throw new ReviewError(409, `It is ${ticket.status} now.`);
  const text = String(body || '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new ReviewError(400, 'The reply is empty.');
  if (text.length > 8000) throw new ReviewError(400, 'The reply is too long.');
  const before = latestDraft(db, id);
  if (before && version != null && Number(version) !== before.version) throw new ReviewError(409, 'The reply changed while you were editing. Reload and try again.');
  if (before && text === String(sendBody(db, id)).trim()) return { card: boardCard(db, id, { now, manager }), changed: false };
  const t = { ...ticket };
  const { store, facts, decision } = inputs(db, t, now);
  const qa = PLACEHOLDER.test(text)
    ? { ok: false, reasons: ['has a blank to fill in'] }
    : qaDraft(text, { decision, facts, store, otherStores: listCsStores(db).filter((s) => s.store_slug !== store?.store_slug) });
  const draftId = insertDraft(db, id, { body: text, model: 'human', source: 'human', qa, now });
  const prior = before ? reviewFor(db, id, before.id) : null;
  if (['approved', 'qa_approved', 'qa_hold'].includes(ticket.status)) db.prepare(`UPDATE cs_tickets SET status = 'drafted', updated_at = ? WHERE id = ?`).run(iso(now), id);
  clearSchedule(db, id);
  if (ticket.draft_status === 'pending_claude') db.prepare(`UPDATE cs_tickets SET draft_status = 'drafted' WHERE id = ?`).run(id);
  if (qa.ok) {
    const draft = latestDraft(db, id);
    db.prepare(`INSERT INTO cs_qa_reviews (ticket_id, draft_id, draft_version, verdict, line, issues, question, reviewer, created_at)
      VALUES (?, ?, ?, 'fixed', ?, NULL, NULL, ?, ?)`).run(id, draftId, draft.version, prior?.line || null, `person:${clip(actor, 30)}`, iso(now));
  }
  logEvent(db, { ticketId: id, storeSlug: ticket.store_slug, kind: 'board_edit', detail: qa.ok ? 'edited, facts ok' : `edited, facts: ${qa.reasons.join('; ')}`, now });
  return { card: boardCard(db, id, { now, manager }), changed: true, facts_ok: qa.ok, problems: qa.reasons };
}

// The person answered the checker's question. remember: save it to the playbook for next time.
export function boardAnswer(db, { ticket_id: ticketId, answer, remember = false, actor = 'owner', manager = true, now = Date.now() } = {}) {
  const id = Number(ticketId);
  const open = db.prepare(`SELECT question FROM cs_qa_reviews WHERE ticket_id = ? AND verdict = 'ask' AND answer IS NULL ORDER BY id DESC LIMIT 1`).get(id);
  const ticket = db.prepare('SELECT store_slug FROM cs_tickets WHERE id = ?').get(id);
  const rule = remember && open ? {
    title: clip(`Owner answer: ${parseQuestion(open.question)?.text || open.question}`, 120),
    body: `When: ${clip(open.question, 600)}\nDo: ${clip(answer, 600)}`,
    store_slug: ticket?.store_slug || null,
  } : null;
  const out = answerOwner(db, { ticket_id: id, answer, rule, actor, now });
  return { card: boardCard(db, id, { now, manager }), rule_saved: Boolean(out.rule_saved) };
}

