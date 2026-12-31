// v7: how much to trust this customer's claim. Code only, from the desk's own history and
// the Shopify facts already on the ticket: no model call, no extra Shopify call.
//   normal  nothing unusual
//   watch   push back politely: proof first, one ladder step at a time
//   high    a person decides any money (repeat refunds, story does not match the carrier)
// Never shown to the customer and never used to accuse anyone.
import { caseOf } from './person.js';
import { attachmentsOf } from './desk.js';
import { newText } from './approach.js';

const DAY = 86400000;
const NOT_RECEIVED = /(?:not|never|didn'?t|haven'?t|hasn'?t) (?:yet )?(?:received|got|arrived|come|shown up)|never (?:came|arrived)|missing parcel|lost (?:in the )?(?:post|mail)/i;
const WANTS_MONEY = /\brefund|money back|reimburse|compensat/i;

function money(n, currency) {
  const sym = { USD: '$', CAD: '$', AUD: '$', GBP: '£', EUR: '€' }[String(currency || '').toUpperCase()] ?? '';
  return `${sym}${Number(n || 0).toFixed(2).replace(/\.00$/, '')}`;
}

// customerTrust(db, ticket, { facts, messages, now }) -> { level, reasons[], pushback, text }
export function customerTrust(db, ticket, { facts = null, messages = null, now = Date.now() } = {}) {
  const reasons = [];
  let score = 0;
  const email = String(ticket?.customer_email || '').trim().toLowerCase();
  const since = new Date(now - 365 * DAY).toISOString();
  if (email) {
    const others = db.prepare(`SELECT id FROM cs_tickets WHERE lower(customer_email) = ? AND id != ? AND created_at >= ? AND status != 'spam'`).all(email, ticket.id, since);
    const ids = others.map((r) => r.id);
    if (ids.length) {
      const marks = ids.map(() => '?').join(',');
      const refunds = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS s, MAX(currency) AS c FROM cs_refunds WHERE status = 'done' AND ticket_id IN (${marks})`).get(...ids);
      const accepted = db.prepare(`SELECT COUNT(*) AS n FROM cs_offers WHERE status = 'accepted' AND ticket_id IN (${marks})`).get(...ids).n;
      if (refunds.n >= 2) { score += 3; reasons.push(`${refunds.n} refunds before (${money(refunds.s, refunds.c)})`); }
      else if (refunds.n === 1) { score += 1; reasons.push(`1 refund before (${money(refunds.s, refunds.c)})`); }
      if (accepted && !refunds.n) { score += 1; reasons.push(`took a partial refund before`); }
      // The same question sent three ways is one ticket, not three.
      const group = caseOf(db, ticket, { now });
      const same = new Set([...group.covered, ...group.past].map((t) => t.id));
      const separate = ids.filter((id) => !same.has(id)).length;
      if (separate >= 3) { score += 1; reasons.push(`${separate + 1}th ticket this year`); }
    }
  }
  const list = messages || db.prepare('SELECT direction, body_text, attachments_json, sent_at, created_at FROM cs_messages WHERE ticket_id = ? ORDER BY id').all(ticket.id);
  const inbound = list.filter((m) => m.direction === 'in');
  const text = inbound.map((m) => newText(m)).join('\n');
  const delivered = facts?.delivered_at ? String(facts.delivered_at).slice(0, 10) : '';
  if (delivered && NOT_RECEIVED.test(text)) { score += 2; reasons.push(`says not received; carrier shows delivered ${delivered}`); }
  // We asked for a photo twice (or more) and none came, but they still want money.
  const asks = list.filter((m) => m.direction === 'out' && /\bphoto|picture|image\b/i.test(String(m.body_text || ''))).length;
  const photos = inbound.some((m) => attachmentsOf(m).length);
  if (asks >= 2 && !photos && WANTS_MONEY.test(text)) { score += 1; reasons.push('no photo after 2 asks'); }
  // A partial refund already went out on this order and they ask for more.
  if (Array.isArray(facts?.refunds) && facts.refunds.length && WANTS_MONEY.test(text)) {
    score += 1; reasons.push('already got money back on this order');
  }
  const level = score >= 3 ? 'high' : score >= 1 ? 'watch' : 'normal';
  return {
    level,
    reasons,
    pushback: level !== 'normal',
    text: level === 'normal' ? 'normal' : `${level}: ${reasons.join(' · ')}`,
  };
}

// The line the writer gets (never quoted to the customer).
export function trustInstruction(trust) {
  if (!trust || trust.level === 'normal') return '';
  return `CUSTOMER TRUST (internal, never mention it): ${trust.text}. Push back politely: ask for clear photos (item, size label, packaging, shipping label) and the exact problem before any money; offer only the decided ladder step, never more; never promise a full refund without the item coming back; never accuse them.${trust.level === 'high' ? ' A manager approves any money on this ticket.' : ''}`;
}
