// R120: the manager check. Before a person looks, Claude or Grok reads every new reply the way a
// customer service manager would, for very few tokens:
//   - only replies nobody has checked in their current version, and only ones that can be sent
//   - code has already done what code can (amounts, codes, order numbers, the offer, spelling) and
//     says what it found, so the model only judges what needs judgement
//   - plain text, no JSON; quoted mail, greetings, sign-offs and repeats are cut
//   - the answer is by exception: a list of ids that are fine, and small find/replace edits
// The money line gives what we earned on the order, so "does this protect us?" has numbers.
// Nothing here sends. qaSubmit (review.js) stores the verdicts and re-checks every edit.
import { chargebackRisk } from './approach.js';
import { attachmentsOf, edgeFlags } from './desk.js';
import { playbookText } from './deskSettings.js';
import { bodyCore, ownWords, stackOf } from './gist.js';
import { foldRepeats } from './person.js';
import { offersFor } from './refunds.js';
import { blockerFor, clip, decisionLine, inputs, latestDraft, money, openTickets, orderLine, reviewFor, short } from './review.js';
import { listCsStores, storeDisplayName } from './schema.js';
import { sendBody } from './send.js';
import { customerTrust } from './trust.js';

export const MANAGER_RULES = `You are the customer service manager. Each block is one email we are about to send.
Code has already checked amounts, codes, order numbers, store names and spelling. Judge only what code cannot:
1. Does it answer everything they asked, and the last message first?
2. Does it give more than "plan"? No extra money, replacement, label or promise. Cheapest fair fix first. A full refund only when the item comes back or never shipped. A replacement only for damaged, wrong, missing or lost, and never called free. A size or change-of-mind request gets three options: keep it with money back, exchange (return + new order, or wait for the return), return.
3. Does it ask for something they already gave, repeat our last reply, or offer again what they refused?
4. Would it calm this person? With chargeback risk it needs a concrete next step and a date.
5. Never: admit fault in a legal sense, blame them, mention risk, trust or our supplier, ask them to post anything to China, or contradict an earlier reply. Saying we ship from China is honest and fine.
Most replies are fine. Do not rewrite for taste.
Answer with ONE cs_qa_submit call:
ok ["41v3", ...] fine as written
fix [{id, find, replace, why}] a small edit: find is an exact piece of the reply (body instead of find/replace only when most of it is wrong)
ask [{id, question}] only when the owner must decide: "2nd refund this year. A) 30% keep it  B) return only"
hold [{id, why}] wrong, and you cannot fix it from this text
no_reply ["50v1"] a pitch, an automatic notice or a thank-you: closed without an answer`;

// What this order earned us, from the supplier invoice when we have it.
export function orderMoney(db, storeSlug, facts) {
  if (!facts?.found || !(Number(facts.paid_total) > 0)) return null;
  const paid = Number(facts.paid_total);
  const refunded = (facts.refunds || []).reduce((sum, r) => sum + (Number(r?.amount) || 0), 0);
  let cost = null;
  try {
    const key = String(facts.order_number || '').toUpperCase().replace(/[#\s]/g, '');
    const row = db.prepare(`SELECT SUM(amount_store) AS cost FROM pnl_cogs_invoice_lines WHERE store_slug = ? AND replace(replace(upper(order_name), '#', ''), ' ', '') = ?`).get(storeSlug, key);
    if (Number(row?.cost) > 0) cost = Number(row.cost);
  } catch { /* no P&L on this database */ }
  return { paid, refunded, cost, left: cost === null ? null : Math.round((paid - refunded - cost) * 100) / 100 };
}

function moneyLine(m, facts, decision) {
  if (!m) return '';
  const cur = facts.currency;
  const offer = /offer_partial_refund|issue_refund/.test(String(decision?.action_type || '')) ? Number(decision.action?.amount) : 0;
  const parts = [];
  if (m.refunded > 0) parts.push(`already refunded ${money(m.refunded, cur)}`);
  if (m.cost !== null) parts.push(`cost us ${money(m.cost, cur)}, ${money(m.left, cur)} left before ads`);
  if (offer > 0 && m.cost !== null) parts.push(`${money(m.left - offer, cur)} after this offer`);
  return parts.join(' · ');
}

const first = (name) => String(name || '').trim().split(/\s+/)[0].toLowerCase();
function wrongName(body, ticket, facts) {
  const hello = String(body || '').trim().match(/^(?:hi|hello|hey|dear)\s+([\p{Lu}][\p{L}'-]+)/iu)?.[1];
  if (!hello || /^(?:there|sir|madam|customer|friend|mr|mrs|ms|miss|dr)$/i.test(hello)) return '';
  const known = [ticket.customer_name, facts?.customer_first_name].filter(Boolean);
  if (!known.length || known.some((n) => String(n).toLowerCase().split(/\s+/).includes(hello.toLowerCase()) || first(n).startsWith(hello.toLowerCase()))) return '';
  return `greets "${hello}" but the customer is ${known[0]}`;
}

function threadText(messages) {
  const list = foldRepeats(messages);
  const shown = list.slice(-4);
  const lines = shown.map((m) => {
    const us = m.direction === 'out';
    const files = attachmentsOf(m).length;
    const text = clip(bodyCore(m.translation_en || ownWords(m.body_text)), us ? 280 : 600).replace(/\s*\n+\s*/g, ' / ');
    const extra = [files ? `${files} file${files > 1 ? 's' : ''}` : '', m.times ? `sent ${m.times} times` : '', m.other_subject ? 'other email' : ''].filter(Boolean).join(', ');
    return `${us ? 'WE' : 'THEY'} ${short(m.sent_at || m.created_at)}${extra ? ` [${extra}]` : ''}: ${text || '(no text)'}`;
  });
  if (list.length > shown.length) lines.unshift(`(${list.length - shown.length} earlier)`);
  return lines;
}

// One reply, as few words as a manager needs.
export function managerPacket(db, ticket, { now = Date.now(), data = inputs(db, ticket, now) } = {}) {
  const { store, messages, facts, decision, draft } = data;
  const risk = chargebackRisk({ ticket, facts, messages, offers: offersFor(db, ticket.id), store, now });
  const trust = customerTrust(db, ticket, { facts, messages, now });
  const flags = edgeFlags({ ticket, facts, messages, store, now }).filter((f) => f.manager).map((f) => f.label);
  const body = sendBody(db, ticket.id);
  const care = [
    risk.level !== 'low' ? `chargeback risk ${risk.level}${risk.reasons.length ? `: ${risk.reasons.slice(0, 2).join('; ')}` : ''}` : '',
    trust.level !== 'normal' ? `trust ${trust.text}` : '',
    ...flags.slice(0, 2),
  ].filter(Boolean);
  const code = [draft.qa_ok ? '' : draft.qa_reasons || 'fact check failed', wrongName(body, ticket, facts)].filter(Boolean);
  const earned = moneyLine(orderMoney(db, ticket.store_slug, facts), facts, decision);
  return [
    `== ${ticket.id}v${draft.version} · ${store ? storeDisplayName(store) : ticket.store_slug} · ${stackOf({ decision })}`,
    `order: ${orderLine(facts, store, now)}`,
    earned ? `money: ${earned}` : '',
    `plan: ${decisionLine(decision, facts)}`,
    care.length ? `care: ${care.join(' | ')}` : '',
    code.length ? `code found: ${code.join('; ')}` : '',
    ...threadText(messages),
    `REPLY: ${clip(bodyCore(body, { agent: store?.agent_name || '' }), 2000)}`,
  ].filter(Boolean).join('\n');
}

function storeLine(store) {
  const cur = { USD: '$', GBP: '£', EUR: '€', CAD: 'C$', AUD: 'A$' }[store.currency] || store.currency;
  return `${storeDisplayName(store)}: ${cur}, ${store.locale}, signed ${store.agent_name}. Offers ${store.ladder_first_pct ?? 30}% then ${store.ladder_label_pct ?? 50}% to keep it, one step at a time. Returns ${store.return_window_days ?? 30} days after delivery, they pay postage.`;
}

function ownerSaid(db) {
  return db.prepare('SELECT question, answer FROM cs_qa_reviews WHERE answer IS NOT NULL ORDER BY answered_at DESC LIMIT 6').all()
    .map((r) => `- ${clip(r.question, 110)} -> ${clip(r.answer, 90)}`);
}

// The batch as one text. Oldest first. Replies already checked in this version never come back,
// so a scheduled run with nothing new costs a few tokens.
export function managerBatch(db, { store, limit = 30, includeReviewed = false, includePlaybook = false, now = Date.now() } = {}) {
  const cap = Math.min(50, Math.max(1, Math.floor(Number(limit)) || 30));
  const packets = [];
  const slugs = new Set();
  let writing = 0;
  let more = 0;
  for (const ticket of openTickets(db, { store, limit: 100 })) {
    if (ticket.draft_status === 'pending_claude') { writing += 1; continue; }
    const draft = latestDraft(db, ticket.id);
    if (!draft || (!includeReviewed && reviewFor(db, ticket.id, draft.id))) continue;
    const data = inputs(db, ticket, now);
    if (data.decision.intent === 'OUTREACH') continue; // we write first: no customer message to check it against
    const blocked = blockerFor(db, ticket, data);
    if (blocked && !/^(?:code QA|draft has a placeholder)/.test(blocked)) continue; // a person does these in the inbox
    if (packets.length >= cap) { more += 1; continue; }
    slugs.add(ticket.store_slug);
    packets.push(managerPacket(db, ticket, { now, data }));
  }
  const tail = [writing ? `${writing} still being written` : '', more ? `${more} more after these: call cs_qa_batch again` : ''].filter(Boolean).join('. ');
  if (!packets.length) return { count: 0, writing, more, text: `Nothing to check.${tail ? ` ${tail}.` : ''}` };
  const said = ownerSaid(db);
  return {
    count: packets.length,
    writing,
    more,
    text: [
      MANAGER_RULES,
      '',
      ...listCsStores(db).filter((s) => slugs.has(s.store_slug)).map(storeLine),
      ...(said.length ? ['', 'The owner already decided (apply it, do not ask again):', ...said] : []),
      ...(includePlaybook ? ['', 'PLAYBOOK', playbookText(db, store ? String(store) : null)] : []),
      '',
      `${packets.length} to check${tail ? ` (${tail})` : ''}`,
      '',
      packets.join('\n\n'),
    ].join('\n'),
  };
}
