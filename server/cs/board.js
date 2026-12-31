// Review all (R121): one short line per open reply, per store. What is wrong, what we answer
// (server/cs/brief.js, code, no AI), a tick to send it and a flag to hand it to a person.
// place says what can happen with a card:
//
//   send     can go. Ticked when Claude/Grok, a person or the code rules checked it
//   ask      a question only the owner can answer
//   rewrite  needs a new reply first: they wrote again, or a fact is wrong
//   desk     a Shopify step, a chargeback, not their order: done in the inbox
//   flag     a person set it aside. Nothing sends it until the flag is off or it is done in the inbox
//   writing  the reply is still being written
//
// Sending re-checks every card on the server: the exact draft version and body the person saw,
// the same blockers as chat (review.js), and VA limits (money is manager work). Nothing here
// refunds, cancels or edits an order.
import crypto from 'node:crypto';
import { chargebackRisk } from './approach.js';
import { answerLine, issueLine } from './brief.js';
import { edgeFlags, waiting } from './desk.js';
import { sentences } from './gist.js';
import { qaDraft } from './qa.js';
import { offersFor } from './refunds.js';
import { insertDraft, namedStep } from './revise.js';
import {
  answerOwner, blockerFor, clip, closeQuietly, inputs, isFlagged, latestDraft, money, MONEY_RX, openTickets, otherStoresOf, PLACEHOLDER, reviewFor, ReviewError,
} from './review.js';
import { getCsStore, storeDisplayName } from './schema.js';
import { sendBody, sendTicket } from './send.js';
import { customerTrust } from './trust.js';
import { clearSchedule, logEvent, MONEY_ACTIONS } from './workflow.js';

const iso = (ms) => new Date(ms).toISOString();
const SAFE_RISK = new Set(['', 'none', 'vip']);
const OPEN_FOR_EDIT = new Set(['drafted', 'needs_info', 'escalated', 'qa_hold', 'approved', 'qa_approved']);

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

// The blockers from review.js, in words anyone understands, and where the card goes.
function plainBlocker(why) {
  const w = String(why || '');
  if (w === 'still writing' || w === 'no draft yet') return { kind: 'writing', place: 'writing', todo: 'The reply is still being written.' };
  if (w.startsWith('flagged')) return { kind: 'flag', place: 'flag', todo: 'Set aside for a person' };
  if (w.startsWith('chargeback')) return { kind: 'desk', place: 'desk', todo: 'Answer the chargeback in Shopify' };
  if (w.startsWith('BBB')) return { kind: 'desk', place: 'desk', todo: 'BBB notice. Answer it on bbb.org' };
  if (w.startsWith('not their order')) return { kind: 'desk', place: 'desk', todo: 'Cancel and refund in Shopify first' };
  if (w.startsWith('Shopify step')) return { kind: 'desk', place: 'desk', todo: 'Do it in Shopify first' };
  if (w.startsWith('customer wrote again')) return { kind: 'stale', place: 'rewrite', todo: 'They wrote again, needs a new reply' };
  if (w.startsWith('code QA')) return { kind: 'fix', place: 'rewrite', todo: `Not on the order: ${w.replace(/^code QA:\s*/, '')}` };
  if (w.startsWith('draft has a placeholder')) return { kind: 'fix', place: 'rewrite', todo: 'A blank is still open, like [Name]' };
  return { kind: 'desk', place: 'desk', todo: clip(w, 140) || 'Open it in the inbox' };
}

// No AI needed: a draft the code alone calls safe. No money, no risk, no manager flag, facts
// checked, the writer did not fall back to a template, and the customer is not on watch.
function rulesSafe({ ticket, draft, body, offer, decision, flags, trust, risk }) {
  if (offer || GIVES_MONEY.test(body)) return false;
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

const COSTS = /\b(?:back|refund|new one|credit|code|off)\b/i;
const BACK = /refund|back|keep|reimburse|erstatt|rembours|reembols|terugbetal|rimbors/i;
// "We will refund you", "a replacement": it costs us, so the code rules alone never tick it.
const GIVES_MONEY = /\bfree (?:replacement|of charge)|\b(?:send|sending|ship|shipping|arranging|resend|resending|re-?ship\w*) (?:you |out )?(?:a|the|another) (?:free |new )*(?:replacement|new one|correct|right)\b|\b(?:a|your|the) replacement\b|\bat no (?:extra )?cost\b|\bfull refund\b|\b(?:will|'ll|\u2019ll|have|can)\s+(?:gladly |happily |now |also )?(?:refund|reimburse)\b|\brefund (?:you|your order|the (?:full|order))\b/i;

// What the reply itself offers wins over the plan: a person or the manager may have moved one
// ladder step (30% to 50%), and the number on this page has to be the number in the email.
function offerInReply(body, facts, store) {
  const ladder = [Number(store?.ladder_first_pct ?? 30), Number(store?.ladder_label_pct ?? 50)];
  const text = String(body || '');
  const line = sentences(text).find((s) => BACK.test(s) && [...s.matchAll(/(\d{1,3})\s?%/g)].some((m) => ladder.includes(Number(m[1]))));
  if (!line) return null;
  const pct = [...line.matchAll(/(\d{1,3})\s?%/g)].map((m) => Number(m[1])).find((n) => ladder.includes(n));
  const paid = Math.max(0, (Number(facts?.paid_total) || 0) - (facts?.refunds || []).reduce((sum, r) => sum + (Number(r?.amount) || 0), 0));
  const right = paid ? Math.round(paid * pct) / 100 : undefined;
  // "30% back ($18.00)": the amount next to it is what the customer will hold us to.
  const beside = line.match(new RegExp(`\\b${pct}\\s?%[^%]{0,40}?[$£€]\\s?(\\d[\\d,]*(?:\\.\\d{1,2})?)`));
  const written = beside ? Number(beside[1].replace(/,/g, '')) : null;
  const amount = written ?? right;
  return { pct, amount, currency: facts?.currency, ...(written && right && Math.abs(written - right) > 1 ? { right } : {}) };
}

function moneyOffer(ticket, decision, facts, body, store) {
  const written = offerInReply(body, facts, store);
  const fromDecision = written || (MONEY_RX.test(String(decision?.action_type || '')) ? decision.action : null);
  const a = fromDecision || (MONEY_ACTIONS.has(ticket.action_type) && ticket.action_type !== 'cancel_order' ? safeJson(ticket.action_json) : null);
  if (!a) return null;
  const currency = a.currency || facts?.currency;
  const amount = Number(a.amount);
  return {
    amount: Number.isFinite(amount) ? amount : null,
    currency: currency || null,
    pct: a.pct ?? null,
    wrong: a.right ? `${a.pct}% is ${money(a.right, currency)}, the reply says ${money(amount, currency)}` : null,
    text: Number.isFinite(amount) ? `Offers ${money(amount, currency)} back${a.pct ? ` (${a.pct}%)` : ''}` : 'Offers money back',
  };
}

// The one thing to know before sending, if any: a chargeback risk, a repeat refunder, a flag.
function careLine({ facts, risk, trust, flags, offer }) {
  if (offer?.wrong) return { level: 'red', text: offer.wrong };
  if (facts?.has_open_dispute) return { level: 'red', text: 'Chargeback filed' };
  if (['high', 'filed'].includes(risk.level)) return { level: 'red', text: `Chargeback risk${risk.reasons?.[0] ? `: ${clip(risk.reasons[0], 70)}` : ''}` };
  if (trust.level !== 'normal') return { level: trust.level === 'high' ? 'red' : 'amber', text: clip(trust.reasons?.[0] || trust.text, 90) };
  const flag = flags.find((f) => f.manager);
  return flag ? { level: 'amber', text: flag.label } : null;
}

// One card. manager: the person may send money offers (VAs may not).
export function boardCard(db, ticketOrId, { now = Date.now(), manager = true } = {}) {
  const ticket = typeof ticketOrId === 'object' ? ticketOrId : db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(ticketOrId));
  if (!ticket) return null;
  const t = { ...ticket };
  const { store, messages, facts, decision, draft, group } = inputs(db, t, now);
  const review = draft ? reviewFor(db, t.id, draft.id) : null;
  const blocked = blockerFor(db, t, { draft, decision, facts, messages, group });
  const trust = customerTrust(db, t, { facts, messages, now });
  const risk = chargebackRisk({ ticket: t, facts, messages, offers: offersFor(db, t.id), store, now });
  const flags = edgeFlags({ ticket: t, facts, messages, store, now });
  const body = draft ? sendBody(db, t.id) : '';
  const offer = moneyOffer(t, decision, facts, body, store);
  const human = /^person/.test(String(review?.reviewer || ''));
  const reviewer = human ? 'you' : review ? (/grok/i.test(review.reviewer || '') ? 'Grok' : 'Claude') : null;
  // Not a customer: a pitch, a notice, a thank-you. It leaves without an email.
  const quiet = !isFlagged(t, group) && !facts?.has_open_dispute && (review?.verdict === 'no_reply' || (!review && t.claude_is_spam === 1));

  let place = 'send';
  let kind;
  let todo = '';
  let checkedBy = null;
  let ticked = false;
  if (quiet) {
    kind = 'noreply';
    checkedBy = review ? reviewer : null;
    ticked = Boolean(review);
  } else if (blocked) {
    ({ kind, place, todo } = plainBlocker(blocked));
  } else if (review?.verdict === 'ask' && !review.answer) {
    kind = 'ask';
    place = 'ask';
  } else if (review?.verdict === 'ask') {
    kind = 'answered';
    todo = `You said: ${clip(review.answer, 80)}`;
  } else if (review?.verdict === 'hold') {
    kind = 'held';
    todo = `${reviewer || 'The check'}: ${clip(review.issues || 'read it once more', 160)}`;
  } else if (review && ['ok', 'fixed'].includes(review.verdict)) {
    kind = offer ? 'money' : 'ready';
    checkedBy = reviewer;
    ticked = true;
  } else if (rulesSafe({ ticket: t, draft, body, offer, decision, flags, trust, risk })) {
    kind = 'ready';
    checkedBy = 'rules';
    ticked = true;
  } else {
    kind = 'read';
  }
  // VAs never send money offers; a manager does (the same rule as the Inbox).
  if (place === 'send' && !quiet && !manager && (offer || t.status === 'escalated' || t.manager_escalated || t.status === 'qa_hold')) {
    place = 'desk';
    ticked = false;
    todo = offer ? `${offer.text}. A manager sends replies that offer money` : 'This one waits for a manager';
  }

  const wait = waiting(t, store?.sla_hours, now);
  const canTick = place === 'send';
  const care = careLine({ facts, risk, trust, flags, offer: quiet ? null : offer });
  // One line for the answer. If it gives something the words above did not catch, it says so.
  let answer = draft && !quiet ? answerLine(draft.draft_translation_en || body, { agent: store?.agent_name || '' }) : '';
  if (answer && (offer || GIVES_MONEY.test(body)) && !COSTS.test(answer)) answer = `${answer} · gives money back`;
  return {
    id: t.id,
    v: draft?.version ?? null,
    sig: draft ? bodySig(body) : null,
    place,
    kind,
    can_tick: canTick,
    ticked: canTick && ticked && !(offer?.wrong && !quiet),
    checked_by: checkedBy,
    todo,
    store_slug: t.store_slug,
    store_name: store ? storeDisplayName(store) : t.store_slug,
    customer: t.customer_name || t.customer_email || 'Customer',
    order: facts?.found ? facts.order_number : null,
    waited: wait.label,
    late: wait.late,
    emails: 1 + group.covered.length,
    issue: issueLine(messages, { subject: t.subject }),
    answer,
    money: quiet ? null : offer,
    care,
    question: kind === 'ask' ? parseQuestion(review.question) : null,
    reply: draft ? { body, version: draft.version, en: draft.draft_translation_en || null } : null,
  };
}

// Order inside a store: the riskiest first, then what needs a person, then what can just go.
// What was set aside goes last: a person already has it.
function rank(c) {
  if (c.place === 'flag') return 9;
  if (c.care?.level === 'red') return 0;
  if (c.place === 'ask') return 1;
  if (c.place === 'desk') return 2;
  if (c.place === 'rewrite') return 3;
  if (c.place === 'writing') return 8;
  if (c.kind === 'noreply') return 7;
  if (!c.ticked) return 4;
  return c.money ? 5 : 6;
}

const PLACES = ['send', 'ask', 'rewrite', 'desk', 'flag', 'writing'];

// The whole board: every open reply, riskiest first, then oldest. The page makes one folder per store.
export function reviewBoard(db, { store, limit = 600, now = Date.now(), manager = true } = {}) {
  const cap = Math.min(600, Math.max(1, Math.floor(Number(limit)) || 600));
  const cards = [];
  for (const ticket of openTickets(db, { store, limit: cap })) {
    try {
      const card = boardCard(db, ticket, { now, manager });
      if (card) cards.push(card);
    } catch (error) {
      cards.push({ id: ticket.id, v: null, sig: null, place: 'desk', kind: 'desk', can_tick: false, ticked: false, todo: `Could not read this one (${clip(error.message, 80)})`, store_slug: ticket.store_slug, customer: ticket.customer_name || ticket.customer_email || 'Customer', issue: ticket.subject || 'New message', answer: '', emails: 1 });
    }
  }
  cards.sort((a, b) => rank(a) - rank(b)); // stable: oldest first within
  return {
    total: cards.length,
    counts: Object.fromEntries(PLACES.map((p) => [p, cards.filter((c) => c.place === p).length])),
    cards,
  };
}

function needsSample(ticket, store, random) {
  if (MONEY_ACTIONS.has(ticket.action_type)) return true;
  if (ticket.risk && !SAFE_RISK.has(String(ticket.risk))) return true;
  return random() < Number(store?.qa_sample_rate ?? 0.1);
}

// items: [{ ticket_id, draft_version, sig, no_reply? }]. Re-checks every card; sends only what can go.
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
    const none = card?.kind === 'noreply';
    // "No reply needed" was on screen as such: if that changed, the person looks again.
    if (Boolean(item.no_reply) !== none) { skip('This one changed since you looked. Read it again.'); continue; }
    if (none) {
      closeQuietly(db, ticket, { actor, now });
      results.push({ ticket_id: id, sent: false, closed: true });
      continue;
    }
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
  const closed = results.filter((r) => r.closed).length;
  return { sent, closed, not_sent: results.length - sent - closed, results };
}

// The person rewrote the reply. The code fact check runs on it: a pass counts as reviewed by a
// person (it can go, ticked); a fail is saved but cannot be sent until fixed.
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
  const { store, messages, facts, decision: planned } = inputs(db, t, now);
  // A manager who types "30% back" decided it. The amount must still be the right one.
  const decision = manager ? namedStep(planned, facts, store, text) : planned;
  const qa = PLACEHOLDER.test(text)
    ? { ok: false, reasons: ['has a blank to fill in'] }
    : qaDraft(text, { decision, facts, store, thread: messages, otherStores: otherStoresOf(db, store) });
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

// The flag: set aside for a person. No bulk send, Autopilot or chat sends it while it is on.
export function boardFlag(db, { ticket_id: ticketId, on = true, actorId = null, manager = true, now = Date.now() } = {}) {
  const id = Number(ticketId);
  const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(id);
  if (!ticket) throw new ReviewError(404, 'Not found.');
  if (!OPEN_FOR_EDIT.has(ticket.status)) throw new ReviewError(409, `It is ${ticket.status} now.`);
  const { group } = inputs(db, { ...ticket }, now);
  const all = [ticket, ...group.covered];
  if (on) {
    db.prepare(`UPDATE cs_tickets SET manager_escalated = 1, manager_escalated_by = ?, manager_reason = 'Flagged in Review', manager_resolved_at = NULL,
      status = 'escalated', updated_at = ? WHERE id = ?`).run(actorId, iso(now), id);
    clearSchedule(db, id);
  } else {
    // A VA takes back their own flag; a manager's (or anyone else's) stays.
    if (!manager && all.some((t) => t.manager_escalated && t.manager_escalated_by !== actorId)) throw new ReviewError(403, 'A manager takes this flag off.');
    for (const t of all) db.prepare(`UPDATE cs_tickets SET manager_escalated = 0, manager_resolved_at = ?,
      status = CASE WHEN status = 'escalated' THEN 'drafted' ELSE status END, updated_at = ? WHERE id = ?`).run(iso(now), iso(now), t.id);
  }
  logEvent(db, { ticketId: id, storeSlug: ticket.store_slug, kind: on ? 'escalated_manager' : 'manager_resolved', detail: 'flag in Review', now });
  return { card: boardCard(db, id, { now, manager }) };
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

