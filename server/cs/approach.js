// v6: the three things a person needs before they read a word of the thread.
//   story(...)          what happened so far, as a short dated timeline
//   chargebackRisk(...) how likely this ends in a chargeback, and why (low / medium / high / filed)
//   handleGuide(...)    how to answer this kind of customer: three plain tips
// All computed from the thread, Shopify facts, offers and refunds. No model call, no cost.
import { cleanEmailText } from './cleanText.js';
import { stripQuoted } from './prompts.js';
import { customerText, hasItem } from './supplierText.js';

const DAY = 86400000;

const RX = {
  threat: /charge ?back|dispute (?:it|this|the charge)|(?:call|contact|tell|ask|go (?:to|through)|speak (?:to|with)|report (?:you |this )?to|take (?:it|this) (?:to|up with)) (?:my|the) (?:bank|credit card|card (?:company|issuer|provider))|paypal (?:claim|dispute)|file a (?:claim|dispute)/i,
  opened: /\b(?:opened|filed|started|raised|made|submitted|lodged)\b(?:\s+\w+){0,2}?\s+(?:charge ?back|dispute)\b/i,
  legal: /\b(?:lawyer|attorney|solicitor|legal action|sue|lawsuit|small claims|trading standards|bbb|better business bureau|consumer (?:protection|rights)|ftc)\b/i,
  angry: /\b(?:scam|scammer|fraud(?:ulent)?|ridiculous|disgusting|unacceptable|worst|furious|joke|liars?|rip-?off|never again|pathetic|useless|terrible|horrible)\b|!!!/i,
  upset: /\b(?:disappoint\w*|unhappy|frustrat\w*|annoy\w*|still (?:no|not|waiting|haven'?t)|(?:it'?s been|been waiting|for) (?:\d+|two|three|four|several|many|over \w+) (?:weeks|days)|no (?:reply|response|answer)|haven'?t (?:heard|received a reply)|ignored|upset|worried|concerned)\b/i,
  notMe: /\b(?:did ?n[o']t (?:place|make|order)|not me|wasn'?t me|never (?:ordered|placed)|unauthori[sz]ed|someone (?:else )?used my card)\b/i,
  sentBack: /\b(?:sent|shipped|mailed|posted|dropped off|returned)\b[\s\S]{0,60}?\b(?:back|by (?:UPS|USPS|FedEx|DHL|Royal Mail|Canada Post|Evri|Hermes|DPD|post|mail|courier))\b|\breturn(?:ed)? (?:it|them|the (?:item|parcel|package))\b[\s\S]{0,20}\b(?:today|yesterday|already)\b/i,
  refund: /\brefund/i,
  ret: /\breturn/i,
  cancel: /\bcancel/i,
  size: /\b(?:too (?:small|big|large|tight|loose|short|long)|size|exchange|doesn'?t fit|didn'?t fit|fit)\b/i,
  damaged: /\b(?:damaged|broken|defect\w*|ripped|torn|stain\w*|faulty|hole|scratched|cracked)\b/i,
  wrong: /\bwrong (?:item|size|colou?r|product|order)\b|\bnot what i ordered\b/i,
  notArrived: /(?:not|never|didn'?t|haven'?t|hasn'?t) (?:yet )?(?:received|got|arrived|come|shown up)|where is|tracking|status of|any update|when will/i,
  agree: /\b(?:i(?:'?d| would) like (?:to|the)|i'?ll take|i accept|accepted|okay|ok\b|sounds good|that works|yes,? please|go ahead|happy (?:with|to))\b/i,
  decline: /\b(?:not (?:happy|ok|okay) with|no(?:,| thanks| thank you)|i (?:don'?t|do not) want (?:a )?(?:partial|discount|\d+%)|full refund|not enough|unacceptable offer|i want my money back)\b/i,
  thanks: /\b(?:thanks?|thank you|cheers|appreciate)\b/i,
  offerPct: /\b(\d{2})\s?%/,
};
const RETURN_TRACKING = /\b(1Z[0-9A-Z]{16}|[A-Z]{2}\d{9}[A-Z]{2}|\d{12,22})\b/;
const CARRIER = /\b(UPS|USPS|FedEx|DHL|Royal Mail|Canada Post|Evri|Hermes|DPD|Australia Post|Purolator)\b/i;

function at(m) { return m?.sent_at || m?.created_at || ''; }
function ms(iso) { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : null; }
export function shortDate(iso, locale = 'en-US') {
  const t = ms(iso);
  if (t === null) return '';
  return new Date(t).toLocaleDateString(String(locale).startsWith('en-GB') ? 'en-GB' : 'en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}
function money(amount, currency) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '';
  const sym = { USD: '$', CAD: '$', AUD: '$', GBP: '£', EUR: '€' }[String(currency || '').toUpperCase()] ?? '';
  return `${sym}${n.toFixed(2).replace(/\.00$/, '')}`;
}

// "I didn't file a chargeback" / "there is no dispute" are not threats.
const NEGATED_THREAT = /\b(?:did ?n[o']t|did not|never|not|no|without|won'?t|will not|haven'?t|have not|isn'?t|is no)\b(?:\s+\w+){0,4}?\s+(?:a\s+|any\s+)?(?:charge ?back|dispute)s?\b/gi;

// The new part of one message, without HTML, quotes, long links or negated threats.
export function newText(message) {
  return stripQuoted(cleanEmailText(message?.body_text || '')).replace(NEGATED_THREAT, ' ');
}

// What one customer message is about, in two to five words.
function gistIn(text, { afterOurReply, offerOpen }) {
  if (RX.notMe.test(text)) return { text: 'Says they did not place it', tone: 'red' };
  if (RX.opened.test(text)) return { text: 'Says they opened a chargeback', tone: 'red' };
  if (RX.threat.test(text)) return { text: 'Threatened a chargeback', tone: 'red' };
  if (RX.legal.test(text)) return { text: 'Mentioned legal action', tone: 'red' };
  if (RX.sentBack.test(text) || (afterOurReply && RETURN_TRACKING.test(text) && RX.ret.test(text))) {
    const code = (text.match(RETURN_TRACKING) || [])[1];
    const carrier = (text.match(CARRIER) || [])[1];
    return { text: `Sent it back${carrier ? ` by ${carrier}` : ''}${code ? ` · ${code}` : ''}`, tone: 'blue' };
  }
  if (afterOurReply && RX.agree.test(text) && RX.ret.test(text)) return { text: 'Chose to return it', tone: 'blue' };
  if (afterOurReply && offerOpen && RX.decline.test(text)) return { text: 'Said no to our offer', tone: 'amber' };
  if (afterOurReply && RX.agree.test(text)) {
    if (RX.ret.test(text) || RX.refund.test(text)) return { text: RX.ret.test(text) ? 'Chose to return it' : 'Wants the refund', tone: 'blue' };
    return { text: 'Agreed', tone: 'green' };
  }
  if (RX.wrong.test(text)) return { text: 'Got the wrong item', tone: 'amber' };
  if (RX.damaged.test(text)) return { text: 'Says it is damaged', tone: 'amber' };
  if (RX.cancel.test(text)) return { text: 'Asked to cancel', tone: 'amber' };
  if (RX.size.test(text) && (RX.ret.test(text) || RX.refund.test(text))) return { text: 'Wants to return it (fit)', tone: 'amber' };
  if (RX.refund.test(text)) return { text: 'Asked for a refund', tone: 'amber' };
  if (RX.ret.test(text)) return { text: 'Asked how to return it', tone: 'amber' };
  if (RX.size.test(text)) return { text: 'Asked about size', tone: null };
  if (RX.notArrived.test(text)) return { text: 'Asked where the order is', tone: null };
  if (RX.thanks.test(text) && text.length < 160) return { text: 'Said thanks', tone: 'green' };
  return { text: 'Wrote to us', tone: null };
}

function gistOut(text) {
  const pct = (text.match(RX.offerPct) || [])[1];
  if (pct && /refund|back|keep/i.test(text)) return `We offered ${pct}% back`;
  if (/return (?:it|them)? ?to|ship (?:it|them) to|return address/i.test(text)) return 'We sent the return steps';
  if (/tracking|track (?:it|your)/i.test(text)) return 'We sent tracking';
  return 'We replied';
}

/**
 * story(...) -> [{ at, date, text, tone, who }] oldest first, at most `limit` (newest kept).
 * tone: red / amber / blue / green / null (plain). who: 'them' | 'us' | 'shop'.
 */
export function story({ facts = null, messages = [], offers = [], refunds = [], locale = 'en-US', limit = 7 } = {}) {
  const events = [];
  const add = (iso, text, who, tone = null) => { if (ms(iso) !== null && text) events.push({ at: iso, text, who, tone }); };
  if (facts?.found) {
    add(facts.created_at, `Ordered${facts.paid_total ? ` · ${money(facts.paid_total, facts.currency)}` : ''}`, 'shop');
    if (facts.tracking?.shipped_at) add(facts.tracking.shipped_at, `Shipped${facts.tracking.carrier ? ` · ${facts.tracking.carrier}` : ''}`, 'shop');
    if (facts.delivered_at) add(facts.delivered_at, 'Delivered', 'shop', 'green');
    if (facts.cancelled_at) add(facts.cancelled_at, 'Order cancelled', 'shop', 'amber');
    for (const r of facts.refunds || []) add(r.created_at, `Refunded ${money(r.amount, facts.currency)}`, 'shop', 'blue');
  }
  let lastOutAt = null;
  let offerOpen = false;
  let unanswered = 0;
  const sorted = [...messages].sort((a, b) => String(at(a)).localeCompare(String(at(b))));
  for (const m of sorted) {
    const text = newText(m);
    if (m.direction === 'out') {
      const g = gistOut(text);
      offerOpen = offerOpen || /offered/.test(g);
      add(at(m), g, 'us');
      lastOutAt = at(m);
      unanswered = 0;
      continue;
    }
    unanswered += 1;
    const gist = gistIn(text, { afterOurReply: Boolean(lastOutAt), offerOpen });
    const again = unanswered > 1 && gist.text === 'Wrote to us';
    add(at(m), again ? 'Wrote again, no reply yet' : gist.text, 'them', again ? 'amber' : gist.tone);
  }
  for (const o of offers) {
    if (o.status === 'accepted') add(o.decided_at || o.offered_at, `Accepted ${o.pct}% back`, 'them', 'green');
    if (o.status === 'declined') add(o.decided_at || o.offered_at, `Said no to ${o.pct}%`, 'them', 'amber');
  }
  for (const r of refunds) if (r.status === 'done' && !(facts?.refunds || []).length) add(r.created_at, `Refunded ${money(r.amount, r.currency)}`, 'shop', 'blue');
  if (facts?.has_open_dispute) add(facts.dispute_at || at(sorted[sorted.length - 1]) || facts.created_at, 'Chargeback open in Shopify', 'shop', 'red');
  events.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  // Merge "Wrote again" runs into one line with a count.
  const merged = [];
  for (const e of events) {
    const prev = merged[merged.length - 1];
    if (prev && prev.text.startsWith('Wrote again') && e.text.startsWith('Wrote again')) { prev.count = (prev.count || 1) + 1; prev.at = e.at; continue; }
    merged.push({ ...e });
  }
  return merged.slice(-limit).map((e) => ({ ...e, date: shortDate(e.at, locale), text: e.count ? `Wrote again ${e.count}×, no reply yet` : e.text }));
}

/**
 * chargebackRisk(...) -> { level: 'low'|'medium'|'high'|'filed', score: 0..100, reasons: [..] }
 * Speed, honesty and a fair offer are what stop chargebacks; the reasons say which is missing.
 */
export function chargebackRisk({ ticket = {}, facts = null, messages = [], offers = [], store = null, now = Date.now() } = {}) {
  if (facts?.has_open_dispute) return { level: 'filed', score: 100, reasons: ['A chargeback is open in Shopify'] };
  const inbound = messages.filter((m) => m.direction === 'in').sort((a, b) => String(at(a)).localeCompare(String(at(b))));
  const texts = inbound.map((m) => ({ m, text: newText(m) }));
  const parts = [];
  const add = (points, reason) => parts.push({ points, reason });

  if (texts.some((x) => RX.opened.test(x.text))) add(60, 'Says they opened a chargeback (not in Shopify yet)');
  const threatIdx = texts.findIndex((x) => RX.threat.test(x.text) && !RX.opened.test(x.text));
  if (ticket.risk === 'fraud' || texts.some((x) => RX.notMe.test(x.text))) add(45, 'They say they did not place the order');
  if (threatIdx >= 0) {
    const calmer = texts.slice(threatIdx + 1).some((x) => !RX.threat.test(x.text) && !RX.angry.test(x.text) && (RX.agree.test(x.text) || RX.thanks.test(x.text) || RX.sentBack.test(x.text)));
    add(calmer ? 25 : 50, `Threatened a chargeback ${shortDate(at(texts[threatIdx].m), store?.locale)}${calmer ? ', calmer since' : ''}`);
  } else if (ticket.intent === 'DISPUTE' || ticket.risk === 'dispute') add(40, 'Talks about a dispute');
  if (texts.some((x) => RX.legal.test(x.text)) || ticket.intent === 'LEGAL') add(30, 'Mentioned legal action');
  const last = texts[texts.length - 1]?.text || '';
  if (RX.angry.test(last)) add(15, 'Angry');
  else if (RX.upset.test(last)) add(6, 'Upset');

  // Waiting: no reply since their message, or several messages in a row.
  const lastOut = [...messages].filter((m) => m.direction === 'out').map(at).sort().pop() || '';
  const waitingSince = inbound.filter((m) => at(m) > lastOut);
  const sla = (Number(store?.sla_hours) || 24) * 3600000;
  const firstWaiting = ms(at(waitingSince[0]));
  if (firstWaiting !== null && now - firstWaiting > sla) {
    const hours = Math.floor((now - firstWaiting) / 3600000);
    add(12, `Waiting ${hours >= 48 ? `${Math.floor(hours / 24)} days` : `${hours}h`} for us`);
  }
  if (waitingSince.length >= 2) add(10, `${waitingSince.length} messages with no answer`);

  if (facts?.found) {
    const shippedAt = ms(facts.tracking?.shipped_at);
    const orderedAt = ms(facts.created_at);
    const maxDays = Number(store?.processing_days_max ?? 5) + 4;
    const shipped = Boolean(facts.tracking?.number) || ['fulfilled', 'partial'].includes(String(facts.fulfillment_status || '').toLowerCase());
    if (!shipped && !facts.cancelled_at && orderedAt !== null && now - orderedAt > maxDays * DAY) add(25, `Not shipped after ${Math.floor((now - orderedAt) / DAY)} days`);
    if (shippedAt !== null && !facts.delivered_at && now - shippedAt > 21 * DAY && !hasItem({ intent: ticket.intent, texts: [ticket.subject || '', ...customerText(messages)] })) add(18, `In transit ${Math.floor((now - shippedAt) / DAY)} days`);
    if (facts.delivered_at && texts.some((x) => RX.notArrived.test(x.text) && /(?:not|never)\b/i.test(x.text))) add(25, 'Shows delivered, they say it is not');
    if (Number(facts.paid_total) >= Number(store?.vip_order_value ?? 250)) add(8, 'High-value order');
    const refunded = (facts.refunds || []).reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    if (refunded > 0 && refunded >= Number(facts.paid_total) - 0.5) { add(-40, 'Already refunded in full'); parts.refundedFull = true; }
    if (facts.cancelled_at) add(-30, 'Order is cancelled');
  }
  if (['DEFECT', 'WRONG_ITEM', 'NAD', 'MISSING_ITEM'].includes(ticket.intent)) add(10, 'Item problem');
  if (offers.some((o) => o.status === 'declined')) add(10, 'Said no to our offer');
  if (offers.some((o) => o.status === 'accepted')) add(-20, 'Accepted our offer');

  // Money already back in full: there is nothing left to charge back.
  const score = Math.max(0, Math.min(parts.refundedFull ? 20 : 99, parts.reduce((sum, p) => sum + p.points, 0)));
  const level = score >= 55 ? 'high' : score >= 25 ? 'medium' : 'low';
  const reasons = parts.filter((p) => p.points > 0).sort((a, b) => b.points - a.points).map((p) => p.reason);
  const eased = parts.filter((p) => p.points < 0).map((p) => p.reason);
  // What lowers the risk always shows (after the top two reasons).
  return { level, score, reasons: [...reasons.slice(0, eased.length ? 2 : 4), ...eased].slice(0, 4) };
}

// The playbook for the situation in front of you. One card, three tips, most serious first.
const GUIDES = {
  filed: {
    title: 'Chargeback filed',
    tips: ['Do not refund now: you would lose the money twice.', 'Reply kindly with the facts. Never argue or threaten.', 'A manager sends the evidence in Shopify: tracking, photos, this thread.'],
  },
  not_me: {
    title: 'They did not place this order',
    tips: ['Cancel and refund in Shopify first, before it becomes a chargeback.', 'Confirm the cancel in one short, warm email.', 'Do not ask for card details.'],
  },
  threat: {
    title: 'Threatening a chargeback',
    tips: ['Answer now. Speed is what stops a chargeback.', 'Own the problem in one sentence, then give a clear fix and a date.', 'Offer to keep it with money back first; full refund once returned. Never mention the chargeback back.'],
  },
  legal: {
    title: 'Legal threat',
    tips: ['A manager answers this one.', 'Stay factual and polite. No admissions of fault.', 'Point to the policy and offer the fair fix.'],
  },
  declined: {
    title: 'Said no to the offer',
    tips: ['Thank them and accept the feeling: "I understand."', 'Offer the next step up once (for example 50%), then stop.', 'A full refund comes with a return, per policy. Be kind, stay firm.'],
  },
  angry: {
    title: 'Angry customer',
    tips: ['Start with one sincere sorry. No "we apologize for any inconvenience".', 'Agree with the feeling, not the blame. Short sentences, plain facts.', 'End with one clear next step and when it happens.'],
  },
  waiting: {
    title: 'Waited too long',
    tips: ['Thank them for their patience and say sorry for the wait.', 'Answer everything they asked, in one email.', 'Give a date for the next update, then keep it.'],
  },
  not_received: {
    title: 'Says it never arrived',
    tips: ['Share the delivery scan and date.', 'Ask them to check neighbours, the mailbox and the building office.', 'If it is still missing after 48 hours, open a carrier claim.'],
  },
  late: {
    title: 'Late and not shipped',
    tips: ['Be honest: it has not shipped yet.', 'Give the choice: we push it out now, or cancel with a full refund.', 'Chase the supplier today.'],
  },
  item_problem: {
    title: 'Damaged or wrong item',
    tips: ['Ask for one photo of the item and the label.', 'Offer a replacement, or keep it with money back.', 'Send the supplier the claim.'],
  },
  agreed: {
    title: 'They are on board',
    tips: ['Confirm exactly what happens next, and when.', 'Do not offer the options again.', 'Note any return tracking they sent.'],
  },
  return: {
    title: 'Return or exchange',
    tips: ['Lead with keep it and get money back: no trip to the post office.', 'Then exchange: the fastest way is to return it and place a new order, or we ship the new size once the return arrives.', 'Then the return, with the address.', 'Past the window: decline kindly, but help with faults.'],
  },
};

/** handleGuide(...) -> { key, title, tone, tips } or null when the case is routine. */
export function handleGuide({ ticket = {}, facts = null, messages = [], offers = [], risk = null, flags = [] } = {}) {
  const pick = (key, tone) => ({ key, tone, ...GUIDES[key] });
  const inbound = messages.filter((m) => m.direction === 'in');
  const texts = inbound.map(newText);
  const last = texts[texts.length - 1] || '';
  const has = (key) => flags.some((f) => f.key === key);
  if (facts?.has_open_dispute || risk?.level === 'filed') return pick('filed', 'red');
  if (ticket.risk === 'fraud' || texts.some((t) => RX.notMe.test(t))) return pick('not_me', 'red');
  if (texts.some((t) => RX.legal.test(t)) || ticket.intent === 'LEGAL') return pick('legal', 'red');
  const lastOut = messages.filter((m) => m.direction === 'out').map(at).sort().pop() || '';
  const afterUs = lastOut && inbound.length && at(inbound[inbound.length - 1]) > lastOut;
  const waitingTexts = inbound.filter((m) => !lastOut || at(m) > lastOut).map(newText);
  // A threat counts while it is unanswered, or when the risk is high.
  if (risk?.level === 'high' || waitingTexts.some((t) => RX.threat.test(t))) return pick('threat', 'red');
  if (afterUs && (RX.sentBack.test(last) || (RX.agree.test(last) && !RX.decline.test(last)))) return pick('agreed', 'green');
  if (offers.some((o) => o.status === 'declined') || (afterUs && offers.some((o) => o.status === 'offered') && RX.decline.test(last))) return pick('declined', 'amber');
  if (RX.angry.test(last) || ticket.intent === 'ABUSE' || has('angry')) return pick('angry', 'amber');
  if (has('late_unshipped')) return pick('late', 'amber');
  if (has('delivered_not_received')) return pick('not_received', 'amber');
  // They wrote again before we answered: the wait itself is the problem to fix.
  if (inbound.filter((m) => at(m) > lastOut).length >= 2) return pick('waiting', 'amber');
  if (['DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'NAD'].includes(ticket.intent)) return pick('item_problem', 'blue');
  if (['RETURN_COM', 'SIZE', 'RETURN_LABEL'].includes(ticket.intent)) return pick('return', 'blue');
  return null;
}

// One word for how they sound in their latest message.
export function moodOf(messages = []) {
  const last = [...messages].filter((m) => m.direction === 'in').map(newText).pop() || '';
  if (RX.angry.test(last) || RX.threat.test(last)) return 'angry';
  if (RX.upset.test(last)) return 'upset';
  if (RX.thanks.test(last) || RX.agree.test(last)) return 'calm';
  return 'neutral';
}
