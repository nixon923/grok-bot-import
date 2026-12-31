import { returnWindow } from './returnWindow.js';
import { customerText, customerWant, supplierMistake } from './supplierText.js';
// Deterministic policy engine. The model never decides money — this file does.
// Input: inbound text, the order fact bundle, the cs_stores row. Output: intent,
// action JSON (with computed amounts), risk, template key and a short reason.

const DAY_MS = 24 * 60 * 60 * 1000;

// --- Intent rules (cheap, ordered; first hit wins) ---------------------------

// "I will ask my bank for the money back" is a chargeback threat in plain words.
const BANK = String.raw`(?:ask|contact|call|tell|go (?:to|through)|speak (?:to|with)|take (?:it|this) (?:to|up with)) my (?:bank|card (?:company|issuer|provider))`;
const DISPUTE_SENTENCE = new RegExp(`[^.!?\\n]*(?:chargeback|charge back|payment dispute|dispute|${BANK})[^.!?\\n]*[.!?]?`, 'gi');

const RULES = [
  ['DISPUTE', new RegExp(`chargeback|charge back|payment dispute|dispute (?:with|through) (?:my bank|paypal)|opened a dispute|${BANK}`, 'i')],
  ['LEGAL', /\b(?:lawyer|attorney|solicitor|legal action|sue you|lawsuit|trading standards|consumer protection agency|injur(?:y|ed)|better business bureau|bbb complaint|customer complaint notice|consumer complaint)\b/i],
  ['ABUSE', /\b(?:you (?:scammers|thieves|criminals)|f\*+k|fuck you|piece of shit)\b/i],
  ['PRIVACY', /delete my (?:data|account|information)|\bgdpr\b|right to be forgotten|stop emailing me|unsubscribe me/i],
  ['CANCEL', /\bcancel(?:l(?:ing|ed))?\b.{0,40}\border\b|\border\b.{0,40}\bcancel/i],
  ['MODIFY', /(?:wrong|change|update|fix|correct).{0,30}\b(?:address|apartment|zip|postcode)\b|\baddress\b.{0,30}\b(?:wrong|change|update|incorrect)|change.{0,30}\b(?:size|colou?r|variant)\b.{0,40}before/i],
  ['REFUND_STATUS', /where(?:'s| is) my refund|refund status|still (?:haven't|not) (?:received|gotten|got).{0,20}refund|(?:haven'?t|have not|not|never) (?:yet )?(?:received|gotten|got|seen) (?:my|the|a|any|that) refund|refund (?:hasn'?t|not) (?:arrived|shown)/i],
  ['MISSING_ITEM', /\bmissing\b.{0,30}\b(?:item|product|piece)|only received \d|item (?:was |is )?missing/i],
  ['WRONG_ITEM', /wrong (?:item|product|colou?r)|not what i ordered|received (?:a |the )?different/i],
  ['DEFECT', /\b(?:damaged|broken|defective|ripped|torn|stained|hole|faulty|arrived (?:damaged|broken))\b/i],
  ['NAD', /not as described|nothing like the (?:photo|picture)|looks (?:completely |totally )?different|poor quality|cheap(?:ly made| material)|misleading/i],
  ['SIZE_LABEL', /\b(?:label|tag)\b.{0,40}\b(?:says|shows|reads|different|wrong)|says? [xsml]{1,3} but/i],
  ['SIZE', /(?:too (?:small|big|large|tight|loose))|(?:doesn'?t|does not|didn'?t) fit|wrong size|size (?:up|down|exchange)/i],
  ['RETURN_LABEL', /(?:prepaid|pre-paid|return|shipping) label|label (?:to|for) (?:return|send)/i],
  // "Have not received … please refund" is a lost / unshipped order, not a return.
  ['NOT_RECEIVED', /(?:have not|haven'?t|has not|hasn'?t|never|still not|did not|didn'?t|not yet)\s+(?:yet\s+)?(?:been\s+)?(?:received|arrived|got(?:ten)?|come|shown up|been delivered)(?!\s+(?:a |an |any |your |the |my )?(?:reply|response|answer|e-?mail|message|label|return label|refund|back|code|call))|(?:to date|still|yet to)\s+(?:have\s+)?not\s+(?:been\s+)?(?:received|arrived|delivered)|never (?:came|showed up)|(?:yet to|still to) (?:receive|arrive)/i],
  ['RETURN_COM', /\breturn\b|money back|\brefund\b|changed my mind|no longer (?:want|need)/i],
  ['CUSTOMS', /\bcustoms\b|import (?:tax|dut(?:y|ies))|held (?:at|by) (?:the )?border/i],
  ['FAILDEL', /failed delivery|delivery (?:attempt|failed)|pick[- ]?up point|held at (?:the )?(?:depot|post office)|couldn'?t deliver/i],
  ['BILLING', /charged (?:more|twice|in [a-z]{3})|double[- ]charge|currency|exchange rate|why (?:was|is) (?:the|my) (?:charge|total)/i],
  ['DISCOUNT', /\b(?:discount|promo|coupon|voucher)\b.{0,30}\b(?:code|work|apply|expired)|price drop(?:ped)?|went on sale/i],
  ['ORIGIN', /where (?:do(?:es)? (?:you|it)|is (?:this|it)) ship(?:ped)? from|ships? from (?:china|where)|where are you (?:based|located)/i],
  ['DELAY', /\b(?:late|delay(?:ed)?)\b|taking (?:so |too )?long|no movement|stuck in transit|(?:hasn'?t|has not|not) moved/i],
  ['WISMO', /where(?:'s| is) my (?:order|package|parcel)|\btrack(?:ing)?\b|order status|hasn'?t (?:arrived|shipped)|not (?:arrived|received)|when will (?:it|my order)/i],
  ['PRESALE', /\b(?:do you|will you|is this|are these)\b.{0,60}\?|size chart|material|what.{0,20}made of|ship(?:ping)? (?:to|time)/i],
];

export function classifyIntent(text) {
  const source = String(text || '');
  for (const [intent, rx] of RULES) {
    if (rx.test(source)) {
      if (intent === 'RETURN_LABEL') return { intent: 'RETURN_COM', label_requested: true, confidence: 0.9 };
      if (intent === 'NOT_RECEIVED') {
        const delay = RULES.find(([k]) => k === 'DELAY')[1].test(source);
        return { intent: delay ? 'DELAY' : 'WISMO', label_requested: false, not_received: true, confidence: 0.85 };
      }
      return { intent, label_requested: false, confidence: intent === 'PRESALE' ? 0.5 : 0.85 };
    }
  }
  return { intent: '', label_requested: false, confidence: 0 };
}

// --- Helpers -----------------------------------------------------------------

function round2(value) {
  return Math.round(value * 100) / 100;
}

function hoursSince(iso, now) {
  if (!iso) return Infinity;
  return (now - Date.parse(iso)) / (60 * 60 * 1000);
}

function daysSince(iso, now) {
  if (!iso) return Infinity;
  return (now - Date.parse(iso)) / DAY_MS;
}

function isFulfilled(facts) {
  const status = String(facts?.fulfillment_status || '').toLowerCase();
  return status === 'fulfilled' || status === 'partial' || Boolean(facts?.tracking?.number);
}

const NOT_RECEIVED_RX = RULES.find(([k]) => k === 'NOT_RECEIVED')[1];

// v7: what the thread itself tells the policy. Shopify facts never knew a photo had come
// in (photo_provided was always false, so a customer with a photo was asked for one again).
//   photo_provided  the customer attached a file (photo) in any message
//   we_replied      we already answered once (push back happens on the first reply only)
export function threadFacts(facts, messages = []) {
  if (!facts) return facts;
  const attached = (m) => { try { return (JSON.parse(m.attachments_json || '[]') || []).length > 0; } catch { return false; } };
  const list = Array.isArray(messages) ? messages : [];
  return {
    ...facts,
    photo_provided: Boolean(facts.photo_provided) || list.some((m) => m.direction === 'in' && attached(m)),
    we_replied: Boolean(facts.we_replied) || list.some((m) => m.direction === 'out'),
  };
}

// v7: the order was found only by their email and they have more than one recent order.
// Never guess which one before an offer, a cancel or an address change: ask.
export function ambiguousOrder(facts) {
  if (!facts?.found || facts.matched_by !== 'email') return false;
  return (facts.email_orders || []).length > 1;
}
const WANTS_REFUND_RX = /\brefund|money back|reimburse|charge ?back|dispute/i;

/** The customer cannot have the item: Shopify shows no fulfilment, no tracking and no delivery. */
function unshipped(facts) {
  return Boolean(facts?.found) && !isFulfilled(facts) && !facts?.delivered_at;
}

/** Days past which an unshipped order is late: processing (default 5 business days) + weekends and grace. */
function lateAfterDays(store) {
  return Number(store?.processing_days_max ?? 5) + 4;
}

// Shipped over 21 days ago, not delivered, and no carrier scan in the last 10 days.
export function parcelLost(facts, now = Date.now()) {
  const shippedAt = Date.parse(facts?.tracking?.shipped_at || '');
  if (!facts?.found || facts.delivered_at || !Number.isFinite(shippedAt) || now - shippedAt <= 21 * DAY_MS) return false;
  const lastScan = Date.parse(facts.tracking.events?.[0]?.at || '');
  return !Number.isFinite(lastScan) || now - lastScan > 10 * DAY_MS;
}

function escalate(intent, actionType, reason, extra = {}) {
  return {
    intent,
    action_type: actionType,
    action: { type: actionType, ...extra },
    risk: extra.risk || 'none',
    escalate: true,
    template_key: extra.template_key || '',
    reason,
  };
}

// --- Decision ----------------------------------------------------------------

// decide({ text, intent, label_requested, facts, store, now }) -> decision
// facts: { found, order_number, created_at, paid_total, currency, fulfillment_status,
//          tracking: {number,url,shipped_at}|null, delivered_at, has_open_dispute,
//          photo_provided, new_address }
// Replies to our "we've received your order, tell us if you did not place it" email.
const DENIED_RX = /\b(?:not me|wasn['’]?t me|was not me|did(?:n['’]?t| not|nt) (?:place|make|order|buy|authori[sz]e|do)|(?:have|has)(?:n['’]?t| not) (?:placed|ordered|made|bought)|never (?:placed|ordered|made|bought)|fraud\w*|do(?:n['’]?t| not) recogni[sz]e|unauthori[sz]ed|stolen|hacked|not my order|no,? i did(?:n['’]?t| not)?|(?:do not|don['’]?t) know (?:anything )?about this)/i;
const PLACED_RX = /\b(?:it was me|that was me|it['’]?s me|i (?:did )?placed? (?:it|this|that|the|my)|(?:order|it|this)(?: is|['’]s) (?:legit|genuine|mine))\b/i;
const CONFIRMED_RX = /\b(?:yes|yeah|yep|yup|correct|confirm(?:ed)?|i (?:did )?place[d]?|i made|i ordered|my order|legit|genuine|that['’]?s right|ja|oui|s[ií])\b/i;
const THANKS_RX = /^(?:hi|hello|hey)?[\s,!.]*(?:[\w'’-]+[\s,!.]+){0,2}?(?:ok(?:ay)?|great|perfect|thanks?|thank you|thx|cheers|all good|looks good)\b[^?]{0,60}$/i;

// Only what they typed above our quoted email. Our own words ("if you did NOT place this order")
// in the quote once turned a "Yes, it was me" into fraud. When they typed below or between the
// quoted lines, those lines alone are dropped.
export function replyOnly(text) {
  const source = String(text || '').replace(/\r\n?/g, '\n');
  const starts = [/(?:^|\n)[ \t]*On [^\n]{4,200}(?:\n[^\n]{0,120})?wrote:/i, /(?:^|\n)[ \t]*Am [^\n]{4,160}(?:\n[^\n]{0,120})?schrieb[^\n]*:/i, /(?:^|\n)-{2,}\s*Original Message/i, /(?:^|\n)_{6,}[ \t]*\n/, /(?:^|\n)\*?From:\*? [^\n]+\n\*?(?:Sent|Date|To):/i, /(?:^|\n)[ \t]*>/, /Thank you for your order with |Thank you so much for your order #/i];
  const cut = Math.min(...starts.map((rx) => { const i = source.search(rx); return i < 0 ? source.length : i; }));
  const above = source.slice(0, cut).replace(/^\s*(?:sent from (?:my|yahoo|outlook|aol)|get outlook for)[^\n]*$/gim, '').trim();
  if (/[\p{L}\p{N}]/u.test(above)) return above;
  return source.split('\n').filter((line) => !/^\s*>/.test(line) && !/wrote:\s*$|^\s*On .{4,200}$/i.test(line)).join('\n').trim();
}

// asked: we asked again "did you place it yourself, yes or no?", so a bare no is an answer.
export function classifyOrderCheckReply(text, { asked = false } = {}) {
  const body = replyOnly(text);
  if (DENIED_RX.test(body)) return PLACED_RX.test(body) && !/\bnot me|(?:n['’]?t|not|never)\b[^.!?\n]{0,12}\b(?:me|plac\w+|order\w*|ma[dk]e|bought|buy|authori\w+|recogni\w+)/i.test(body) ? 'confirmed' : 'denied';
  if (asked && /^\W*(?:(?:hi|hello|hey)\b[^\n]{0,30}\n+\s*)?no(?:pe)?\b/i.test(body)) return 'denied';
  if (PLACED_RX.test(body) || CONFIRMED_RX.test(body) || THANKS_RX.test(body)) return 'confirmed';
  return 'unclear';
}

export function decide({ text = '', intent = '', labelRequested = false, facts: rawFacts = null, store, now = Date.now(), orderCheck = null, messages = null }) {
  const facts = messages ? threadFacts(rawFacts, messages) : rawFacts;
  const found = Boolean(facts?.found);
  const classified = intent ? { intent, label_requested: labelRequested, confidence: 1 } : classifyIntent(text);
  let code = classified.intent;
  const wantsLabel = classified.label_requested || labelRequested;
  const notReceived = Boolean(classified.not_received) || NOT_RECEIVED_RX.test(text);
  const wantsRefund = WANTS_REFUND_RX.test(text);

  // Open dispute trumps everything money-related.
  if (facts?.has_open_dispute || (code === 'DISPUTE' && /opened a (?:dispute|chargeback)|filed a (?:dispute|chargeback)/i.test(text))) {
    return escalate('DISPUTE', 'escalate_dispute', 'Open payment dispute; stay neutral, no refund or return until cleared.', {
      risk: 'dispute',
      template_key: 'chargeback.open',
    });
  }
  // R122: we write first (cs_write_email). Nothing to answer, so no offer, cancel or question follows
  // from the subject line; the person who asked for the email decided what it says.
  if (facts?.outreach && !(messages || []).some((m) => m?.direction === 'in')) {
    return { intent: 'OUTREACH', risk: 'none', escalate: false, action_type: 'none', action: { type: 'none' }, template_key: '', reason: 'We write first: check the email, then send it.' };
  }
  // An answer to our order email: "not me / fraud" is a cancel, not a chargeback threat.
  if (orderCheck) {
    const last = (messages || []).filter((m) => m?.direction === 'in').pop();
    const own = replyOnly(last ? last.body_text : text);
    const answer = classifyOrderCheckReply(own, { asked: orderCheck.round === 2 });
    const base = { intent: 'ORDER_CHECK', escalate: false, order_check: answer };
    if (answer === 'denied') {
      if (isFulfilled(facts)) return { ...base, risk: 'fraud', escalate: true, action_type: 'escalate_other', action: { type: 'escalate_other', order_number: orderCheck.order_number, fraud: true }, template_key: 'order_check.denied_shipped', reason: `Customer says they did NOT place ${orderCheck.order_number}, but it already shipped. A manager decides: stop the parcel if possible, then refund.` };
      return { ...base, risk: 'fraud', escalate: true, action_type: 'cancel_order', action: { type: 'cancel_order', order_number: orderCheck.order_number, fraud: true }, template_key: 'order_check.denied', reason: `Customer says they did NOT place ${orderCheck.order_number}. Cancel and fully refund it in Shopify before sending.` };
    }
    // "Yes, it was me, but please change the address": they need the answer to that, not a thank-you.
    if (!classifyIntent(own).intent) {
      if (answer === 'confirmed') return { ...base, risk: 'none', action_type: 'none', action: { type: 'none' }, template_key: isFulfilled(facts) ? 'order_check.confirmed_shipped' : 'order_check.confirmed', reason: `Customer confirmed they placed ${orderCheck.order_number}. Thank them; if the order is on hold in Shopify, release it.` };
      return { ...base, risk: 'low_confidence', action_type: 'none', action: { type: 'none' }, template_key: 'order_check.unclear', reason: `Reply to the order email for ${orderCheck.order_number} is unclear: read it and decide.` };
    }
    const inner = decide({ text: own, facts, store, now, messages });
    return { ...inner, order_check: answer, reason: `${answer === 'confirmed' ? `They placed ${orderCheck.order_number}. ` : ''}${inner.reason}` };
  }
  // v5: a chargeback THREAT (or a mention) is not an open dispute. Telling a customer "there is an
  // open chargeback" when there isn't one is wrong and makes it worse. Answer their real problem
  // fast and kindly; a manager confirms because the risk is high.
  if (code === 'DISPUTE') {
    const stripped = String(text).replace(DISPUTE_SENTENCE, ' ');
    const under = classifyIntent(stripped).intent;
    if (under && under !== 'DISPUTE') {
      const inner = decide({ text: stripped, labelRequested, facts, store, now, messages });
      return { ...inner, risk: 'dispute', escalate: true, chargeback_threat: true, reason: `Chargeback mentioned (none open on Shopify). ${inner.reason}` };
    }
    return escalate('DISPUTE', 'escalate_dispute', 'Chargeback mentioned (none open on Shopify): answer their problem calmly and fast.', {
      risk: 'dispute',
      template_key: 'chargeback.threat',
      chargeback_threat: true,
    });
  }
  if (code === 'ABUSE') return escalate('ABUSE', 'escalate_abuse', 'Threats or abuse.', { risk: 'abuse' });
  if (code === 'LEGAL') return escalate('LEGAL', 'escalate_other', 'Legal mention.', { risk: 'legal' });
  if (code === 'PRIVACY') return escalate('PRIVACY', 'escalate_other', 'Privacy / data request.');
  // R119: our supplier's clear mistake (wrong size or item, missing, damaged) is never handled as a
  // return, whatever words the customer uses. Once we asked and they chose a replacement, confirm it.
  const mistake = found && ['', 'SIZE', 'RETURN_COM', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM'].includes(code) && !unshipped(facts)
    ? supplierMistake([...(messages?.length ? customerText(messages) : []), text]) : null;
  if (mistake) {
    if (code === 'SIZE' || code === 'RETURN_COM') code = 'WRONG_ITEM';
    const sent = (messages || []).filter((m) => m?.direction === 'out').pop();
    const waitingForPhoto = sent && /\bphotos?\b|\bpictures?\b/i.test(String(sent.body_text || '')) && !facts.photo_provided;
    const gone = facts.cancelled_at || String(facts.financial_status || '') === 'refunded' || ambiguousOrder(facts);
    if (sent && !waitingForPhoto && !gone && customerWant(customerText(messages).slice(-1), String(sent.body_text || '')) === 'replacement') {
      return { intent: code || 'WRONG_ITEM', risk: 'none', escalate: false, action_type: 'none', action: { type: 'none', replacement: true }, template_key: 'fault.replace', reason: 'Supplier mistake and they chose a replacement: confirm it, then message the supplier. No return.' };
    }
  }
  if (!code) {
    return { intent: 'OTHER', action_type: 'escalate_other', action: { type: 'escalate_other' }, risk: 'low_confidence', escalate: true, needs_model: true, template_key: '', reason: 'Rules unsure; classify with the model or escalate.' };
  }

  const vip = found && Number(facts.paid_total) >= Number(store?.vip_order_value ?? 250);
  const baseRisk = vip ? 'vip' : 'none';
  const currency = facts?.currency || store?.currency || 'USD';
  const refundedSum = (facts?.refunds || []).reduce((sum, r) => sum + (Number(r?.amount) || 0), 0);
  // v5: offers are worked out on what the customer still has paid (after earlier refunds).
  const paid = Math.max(0, round2((Number(facts?.paid_total) || 0) - refundedSum));

  const decision = { intent: code, risk: baseRisk, escalate: false, template_key: '', reason: '', action_type: 'none', action: { type: 'none' } };

  const needOrder = ['WISMO', 'DELAY', 'CUSTOMS', 'FAILDEL', 'CANCEL', 'MODIFY', 'RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'REFUND_STATUS', 'SIZE_LABEL'];
  if (!found && needOrder.includes(code)) {
    return { ...decision, action_type: 'ask_order_number', action: { type: 'ask_order_number' }, template_key: 'track.no_order', reason: 'No order matched; ask for the order number.' };
  }

  const pickIntents = ['CANCEL', 'MODIFY', 'RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'SIZE_LABEL'];
  if (pickIntents.includes(code) && ambiguousOrder(facts)) {
    const list = facts.email_orders.map((o) => o.name).join(', ');
    return { ...decision, action_type: 'ask_order_number', action: { type: 'ask_order_number', orders: facts.email_orders.map((o) => o.name) }, template_key: 'track.which_order', reason: `${facts.email_orders.length} orders on this email (${list}); ask which one before any offer.`, ambiguous_order: true };
  }

  // v5: an order that is already fully refunded or cancelled gets no new offer, return or
  // cancel: the reply confirms what already happened (an offer here was money given twice).
  const moneyIntents = ['RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'SIZE_LABEL', 'CANCEL', 'MODIFY', 'REFUND_STATUS', 'WISMO', 'DELAY'];
  if (found && moneyIntents.includes(code)) {
    const fullyRefunded = String(facts.financial_status || '') === 'refunded' || (Number(facts.paid_total) > 0 && refundedSum >= Number(facts.paid_total) - 0.5);
    const lastRefund = (facts.refunds || []).map((r) => String(r?.created_at || '').slice(0, 10)).filter(Boolean).sort().pop() || '';
    if (facts.cancelled_at) {
      return { ...decision, template_key: 'order.cancelled', reason: `Order was cancelled on ${String(facts.cancelled_at).slice(0, 10)}${fullyRefunded ? ' and refunded' : ''}. Confirm it; no new offer.`, already: 'cancelled' };
    }
    if (fullyRefunded) {
      return { ...decision, template_key: 'order.already_refunded', reason: `Already fully refunded${lastRefund ? ` on ${lastRefund}` : ''} (${refundedSum.toFixed(2)} ${currency}). Confirm it; no new offer.`, already: 'refunded' };
    }
  }

  // Item-in-hand intents (return, size, fault) on an order that never shipped: never
  // offer a keep-it refund or a return address. Not received → tracking path; a fresh
  // order → cancel rules; anything else → a person checks fulfilment first.
  const inHand = ['RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'SIZE_LABEL'];
  if (inHand.includes(code) && unshipped(facts)) {
    if (notReceived) code = 'WISMO';
    else if (code === 'RETURN_COM' && hoursSince(facts.created_at, now) <= Number(store?.cancel_window_hours ?? 3)) code = 'CANCEL';
    else {
      return {
        ...decision,
        intent: code,
        action_type: 'escalate_other',
        action: { type: 'escalate_other' },
        escalate: true,
        risk: baseRisk === 'none' ? 'low_confidence' : baseRisk,
        template_key: 'track.processing',
        reason: 'Shopify shows this order as not shipped, but the customer writes about the item. Check fulfilment before any offer.',
      };
    }
    decision.intent = code;
  }

  switch (code) {
    case 'WISMO':
    case 'DELAY': {
      const tracking = facts.tracking || null;
      if (facts.delivered_at) {
        return { ...decision, template_key: 'track.delivered', reason: `Delivered ${facts.delivered_at}.` };
      }
      if (!tracking?.number) {
        const age = daysSince(facts.created_at, now);
        if (Number.isFinite(age) && age > lateAfterDays(store)) {
          // Not shipped weeks after payment: an "item not received" chargeback the
          // store would lose. No partial refund, no return. A person decides.
          return {
            ...decision,
            action_type: 'escalate_other',
            action: { type: 'escalate_other', refund_requested: wantsRefund },
            escalate: true,
            risk: 'late_unshipped',
            template_key: 'track.overdue',
            refund_requested: wantsRefund,
            reason: `Not shipped ${Math.floor(age)} days after the order${wantsRefund ? '; customer asks for a refund' : ''}. No partial refund or return. Manager: ship now and send tracking, or cancel with a full refund.`,
          };
        }
        return { ...decision, template_key: 'track.processing', reason: 'No tracking yet; still processing.' };
      }
      const transitDays = daysSince(tracking.shipped_at || facts.created_at, now);
      const threshold = Number(store?.delay_comp_threshold_days ?? 7) + 10; // expected transit + grace
      // R119: over 21 days and the carrier has gone quiet: treat it as lost. The supplier reships or
      // refunds, so the reply asks which one they would like instead of sending a code.
      if (parcelLost(facts, now)) {
        return { ...decision, action: { type: 'none', lost: true }, template_key: 'track.lost', reason: `In transit ${Math.floor(transitDays)} days with no carrier update for 10+ days: treat as lost. Ask: replacement or refund. The supplier covers it.` };
      }
      if (code === 'DELAY' && transitDays >= threshold) {
        return {
          ...decision,
          action_type: 'issue_discount_code',
          action: { type: 'issue_discount_code', code: store?.delay_code || 'THANKS15OFF', pct: Number(store?.delay_code_pct ?? 15) },
          template_key: 'track.extreme_delay',
          reason: `In transit ${Math.floor(transitDays)} days; offer the delay code.`,
        };
      }
      return { ...decision, template_key: 'track.in_transit', reason: 'Tracking exists; share it.' };
    }

    case 'CUSTOMS':
      return { ...decision, template_key: 'unique.customs_hold', reason: 'Customs hold; customer contacts customs.' };

    case 'FAILDEL':
      return { ...decision, template_key: 'unique.failed_delivery', reason: 'Carrier failed delivery; pick up at depot.' };

    case 'CANCEL': {
      const age = hoursSince(facts.created_at, now);
      const window = Number(store?.cancel_window_hours ?? 3);
      if (!isFulfilled(facts) && age <= window) {
        return { ...decision, action_type: 'cancel_order', action: { type: 'cancel_order', order_number: facts.order_number }, template_key: 'mod.cancel', reason: `Unfulfilled, ${age.toFixed(1)}h old, inside the ${window}h window.`, allowed: true };
      }
      return { ...decision, template_key: 'mod.cancel', reason: isFulfilled(facts) ? 'Already shipped; refuse and point at returns.' : `Outside the ${window}h window; refuse politely.`, allowed: false };
    }

    case 'MODIFY': {
      const age = hoursSince(facts.created_at, now);
      const window = Number(store?.cancel_window_hours ?? 3);
      if (!isFulfilled(facts) && age <= window) {
        const action = facts.new_address
          ? { type: 'change_address', order_number: facts.order_number, new_address: facts.new_address }
          : { type: 'change_address', order_number: facts.order_number, needs_address: true };
        return { ...decision, action_type: 'change_address', action, template_key: 'mod.address', reason: 'Unfulfilled and inside the window.', allowed: true };
      }
      return { ...decision, template_key: 'mod.cancel', reason: 'Shipped or outside the window; refuse, point at returns.', allowed: false };
    }

    case 'RETURN_COM':
    case 'SIZE': {
      // v5: 30 days (store setting) after delivery, returns are closed. No delivery date
      // (carrier Shopify can't follow) → estimated from the ship date; only a clear miss counts.
      const win = returnWindow(facts, store, now);
      const includeFullReturn = ['UK', 'EU'].includes(String(store?.jurisdiction || '').toUpperCase());
      if (win.status === 'closed' && (!win.estimated || win.days_over >= 7)) {
        return { ...decision, template_key: 'return.outside_window', reason: `Delivered ${win.delivered_on}${win.estimated ? ' (estimated)' : ''}; the ${win.window_days}-day return window closed ${win.days_over} days ago. Decline politely, no offer.`, return_window: win };
      }
      // v7: push back first. The first reply to a return or size ask gets no money yet: we ask
      // what is wrong and for photos (item, size label, tags). The ladder starts on their answer.
      if (Number(store?.pushback_first ?? 0) === 1 && !facts.we_replied && !facts.photo_provided) {
        return {
          ...decision,
          action_type: 'ask_photo',
          action: { type: 'ask_photo', pushback: true },
          template_key: code === 'SIZE' ? 'exchange.pushback' : 'return.pushback',
          reason: 'First reply: ask what is wrong and for photos before any offer (push back first).',
          pushback: true,
          include_full_return: includeFullReturn,
        };
      }
      if (code === 'SIZE' && !facts.photo_provided) {
        const pct = Number(store?.ladder_first_pct ?? 30);
        return {
          ...decision,
          action_type: 'offer_partial_refund_30',
          action: { type: 'offer_partial_refund_30', pct, amount: round2((paid * pct) / 100), currency, ask_photo: true },
          template_key: 'exchange.wrong_size',
          reason: 'Size issue; ladder step 1 plus a size-label photo. Three options: keep it, exchange, return.',
          include_full_return: includeFullReturn,
        };
      }
      if (wantsLabel) {
        const pct = Number(store?.ladder_label_pct ?? 50);
        return {
          ...decision,
          action_type: 'offer_partial_refund_50',
          action: { type: 'offer_partial_refund_50', pct, amount: round2((paid * pct) / 100), currency },
          template_key: 'return.label_request',
          reason: 'Label requested; no prepaid labels, offer ladder step 2.',
          include_full_return: includeFullReturn,
        };
      }
      const pct = Number(store?.ladder_first_pct ?? 30);
      return {
        ...decision,
        action_type: 'offer_partial_refund_30',
        action: { type: 'offer_partial_refund_30', pct, amount: round2((paid * pct) / 100), currency },
        template_key: 'return.standard',
        reason: 'Eligible change-of-mind; ladder step 1. Three options: keep it, exchange, return.',
        include_full_return: includeFullReturn,
      };
    }

    case 'NAD':
    case 'DEFECT':
    case 'WRONG_ITEM':
    case 'MISSING_ITEM': {
      // R119: our supplier's fault. No return is ever asked for: a photo first, plus what they would
      // like (replacement or money back); then the supplier is messaged with their answer.
      if (!facts.photo_provided) {
        return { ...decision, action_type: 'ask_photo', action: { type: 'ask_photo', fault: true }, template_key: 'fault.photo', reason: 'Fault claim: ask for a photo and what they would like (replacement or money back). No return.' };
      }
      const pct = Number(store?.ladder_first_pct ?? 30);
      return {
        ...decision,
        risk: baseRisk === 'none' ? 'low_confidence' : baseRisk,
        action_type: 'offer_partial_refund_30',
        action: { type: 'offer_partial_refund_30', pct, amount: round2((paid * pct) / 100), currency, fault: true },
        template_key: 'fault.options',
        reason: 'Fault with photo: replacement, or keep it with a partial refund. No return; the supplier covers it.',
      };
    }

    case 'REFUND_STATUS':
      return { ...decision, template_key: 'return.standard', reason: 'Refund timing: 3–5 business days after inspection.' };

    case 'BILLING':
      return { ...decision, template_key: 'general.currency', reason: `Store charges ${store?.currency || currency}; bank conversion explains the difference.` };

    case 'SIZE_LABEL':
      return { ...decision, template_key: 'general.size_label', reason: 'International label size vs ordered size.' };

    case 'ORIGIN':
      return { ...decision, template_key: 'general.ships_from', reason: 'Use the ships-from statement only.' };

    case 'PRESALE':
      return { ...decision, template_key: 'track.no_order', reason: 'Pre-sale question; answer from store facts only.' };

    case 'DISCOUNT':
      return { ...decision, template_key: 'track.no_order', reason: 'Discount question; no new codes unless policy granted one.' };

    default:
      return { ...decision, action_type: 'escalate_other', action: { type: 'escalate_other' }, escalate: true, risk: 'low_confidence', reason: 'Unhandled intent.' };
  }
}
