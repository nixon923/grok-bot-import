// Deterministic policy engine. The model never decides money — this file does.
// Input: inbound text, the order fact bundle, the cs_stores row. Output: intent,
// action JSON (with computed amounts), risk, template key and a short reason.

const DAY_MS = 24 * 60 * 60 * 1000;

// --- Intent rules (cheap, ordered; first hit wins) ---------------------------

const RULES = [
  ['DISPUTE', /chargeback|charge back|payment dispute|dispute (?:with|through) (?:my bank|paypal)|opened a dispute/i],
  ['LEGAL', /\b(?:lawyer|attorney|solicitor|legal action|sue you|lawsuit|trading standards|consumer protection agency|injur(?:y|ed)|better business bureau|bbb complaint|customer complaint notice|consumer complaint)\b/i],
  ['ABUSE', /\b(?:you (?:scammers|thieves|criminals)|f\*+k|fuck you|piece of shit)\b/i],
  ['PRIVACY', /delete my (?:data|account|information)|\bgdpr\b|right to be forgotten|stop emailing me|unsubscribe me/i],
  ['CANCEL', /\bcancel(?:l(?:ing|ed))?\b.{0,40}\border\b|\border\b.{0,40}\bcancel/i],
  ['MODIFY', /(?:wrong|change|update|fix|correct).{0,30}\b(?:address|apartment|zip|postcode)\b|\baddress\b.{0,30}\b(?:wrong|change|update|incorrect)|change.{0,30}\b(?:size|colou?r|variant)\b.{0,40}before/i],
  ['REFUND_STATUS', /where(?:'s| is) my refund|refund status|still (?:haven't|not) (?:received|gotten|got).{0,20}refund|refund (?:hasn'?t|not) (?:arrived|shown)/i],
  ['MISSING_ITEM', /\bmissing\b.{0,30}\b(?:item|product|piece)|only received \d|item (?:was |is )?missing/i],
  ['WRONG_ITEM', /wrong (?:item|product|colou?r)|not what i ordered|received (?:a |the )?different/i],
  ['DEFECT', /\b(?:damaged|broken|defective|ripped|torn|stained|hole|faulty|arrived (?:damaged|broken))\b/i],
  ['NAD', /not as described|nothing like the (?:photo|picture)|looks (?:completely |totally )?different|poor quality|cheap(?:ly made| material)|misleading/i],
  ['SIZE_LABEL', /\b(?:label|tag)\b.{0,40}\b(?:says|shows|reads|different|wrong)|says? [xsml]{1,3} but/i],
  ['SIZE', /(?:too (?:small|big|large|tight|loose))|(?:doesn'?t|does not|didn'?t) fit|wrong size|size (?:up|down|exchange)/i],
  ['RETURN_LABEL', /(?:prepaid|pre-paid|return|shipping) label|label (?:to|for) (?:return|send)/i],
  ['RETURN_COM', /\breturn\b|money back|\brefund\b|changed my mind|no longer (?:want|need)/i],
  ['CUSTOMS', /\bcustoms\b|import (?:tax|dut(?:y|ies))|held (?:at|by) (?:the )?border/i],
  ['FAILDEL', /failed delivery|delivery (?:attempt|failed)|pick[- ]?up point|held at (?:the )?(?:depot|post office)|couldn'?t deliver/i],
  ['BILLING', /charged (?:more|twice|in [a-z]{3})|double[- ]charge|currency|exchange rate|why (?:was|is) (?:the|my) (?:charge|total)/i],
  ['DISCOUNT', /\b(?:discount|promo|coupon|voucher)\b.{0,30}\b(?:code|work|apply|expired)|price drop(?:ped)?|went on sale/i],
  ['ORIGIN', /where (?:do(?:es)? (?:you|it)|is (?:this|it)) ship(?:ped)? from|ships? from (?:china|where)|where are you (?:based|located)/i],
  ['DELAY', /\b(?:late|delay(?:ed)?)\b|taking (?:so |too )?long|no movement|stuck in transit|hasn'?t moved/i],
  ['WISMO', /where(?:'s| is) my (?:order|package|parcel)|\btrack(?:ing)?\b|order status|hasn'?t (?:arrived|shipped)|not (?:arrived|received)|when will (?:it|my order)/i],
  ['PRESALE', /\b(?:do you|will you|is this|are these)\b.{0,60}\?|size chart|material|what.{0,20}made of|ship(?:ping)? (?:to|time)/i],
];

export function classifyIntent(text) {
  const source = String(text || '');
  for (const [intent, rx] of RULES) {
    if (rx.test(source)) {
      if (intent === 'RETURN_LABEL') return { intent: 'RETURN_COM', label_requested: true, confidence: 0.9 };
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
export function decide({ text = '', intent = '', labelRequested = false, facts = null, store, now = Date.now() }) {
  const found = Boolean(facts?.found);
  const classified = intent ? { intent, label_requested: labelRequested, confidence: 1 } : classifyIntent(text);
  let code = classified.intent;
  const wantsLabel = classified.label_requested || labelRequested;

  // Open dispute trumps everything money-related.
  if (facts?.has_open_dispute || code === 'DISPUTE') {
    return escalate('DISPUTE', 'escalate_dispute', 'Open payment dispute; stay neutral, no refund or return until cleared.', {
      risk: 'dispute',
      template_key: 'chargeback.open',
    });
  }
  if (code === 'ABUSE') return escalate('ABUSE', 'escalate_abuse', 'Threats or abuse.', { risk: 'abuse' });
  if (code === 'LEGAL') return escalate('LEGAL', 'escalate_other', 'Legal mention.', { risk: 'legal' });
  if (code === 'PRIVACY') return escalate('PRIVACY', 'escalate_other', 'Privacy / data request.');
  if (!code) {
    return { intent: 'OTHER', action_type: 'escalate_other', action: { type: 'escalate_other' }, risk: 'low_confidence', escalate: true, needs_model: true, template_key: '', reason: 'Rules unsure; classify with the model or escalate.' };
  }

  const vip = found && Number(facts.paid_total) >= Number(store?.vip_order_value ?? 250);
  const baseRisk = vip ? 'vip' : 'none';
  const currency = facts?.currency || store?.currency || 'USD';
  const paid = Number(facts?.paid_total) || 0;

  const decision = { intent: code, risk: baseRisk, escalate: false, template_key: '', reason: '', action_type: 'none', action: { type: 'none' } };

  const needOrder = ['WISMO', 'DELAY', 'CUSTOMS', 'FAILDEL', 'CANCEL', 'MODIFY', 'RETURN_COM', 'SIZE', 'NAD', 'DEFECT', 'WRONG_ITEM', 'MISSING_ITEM', 'REFUND_STATUS', 'SIZE_LABEL'];
  if (!found && needOrder.includes(code)) {
    return { ...decision, action_type: 'ask_order_number', action: { type: 'ask_order_number' }, template_key: 'track.no_order', reason: 'No order matched; ask for the order number.' };
  }

  switch (code) {
    case 'WISMO':
    case 'DELAY': {
      const tracking = facts.tracking || null;
      if (facts.delivered_at) {
        return { ...decision, template_key: 'track.delivered', reason: `Delivered ${facts.delivered_at}.` };
      }
      if (!tracking?.number) {
        return { ...decision, template_key: 'track.processing', reason: 'No tracking yet; still processing.' };
      }
      const transitDays = daysSince(tracking.shipped_at || facts.created_at, now);
      const threshold = Number(store?.delay_comp_threshold_days ?? 7) + 10; // expected transit + grace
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
      const daysDelivered = facts.delivered_at ? daysSince(facts.delivered_at, now) : 0;
      const window = Number(store?.return_window_days ?? 30);
      const eligible = !facts.delivered_at || daysDelivered <= window;
      const includeFullReturn = ['UK', 'EU'].includes(String(store?.jurisdiction || '').toUpperCase());
      if (!eligible) {
        return { ...decision, action_type: 'escalate_other', action: { type: 'escalate_other' }, escalate: true, template_key: 'return.standard', reason: `Outside the ${window}-day window; flag for VA.`, include_full_return: includeFullReturn };
      }
      if (code === 'SIZE' && !facts.photo_provided) {
        const pct = Number(store?.ladder_first_pct ?? 30);
        return {
          ...decision,
          action_type: 'offer_partial_refund_30',
          action: { type: 'offer_partial_refund_30', pct, amount: round2((paid * pct) / 100), currency, ask_photo: true },
          template_key: 'exchange.wrong_size',
          reason: 'Size issue; ladder step 1 plus a size-label photo.',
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
        reason: 'Eligible change-of-mind; ladder step 1.',
        include_full_return: includeFullReturn,
      };
    }

    case 'NAD':
    case 'DEFECT':
    case 'WRONG_ITEM':
    case 'MISSING_ITEM': {
      if (!facts.photo_provided) {
        return { ...decision, action_type: 'ask_photo', action: { type: 'ask_photo' }, template_key: 'return.standard', reason: 'Fault claim needs a photo of the item and the size label first.' };
      }
      const pct = Number(store?.ladder_first_pct ?? 30);
      return {
        ...decision,
        risk: baseRisk === 'none' ? 'low_confidence' : baseRisk,
        action_type: 'offer_partial_refund_30',
        action: { type: 'offer_partial_refund_30', pct, amount: round2((paid * pct) / 100), currency, fault: true },
        template_key: 'return.standard',
        reason: 'Fault with photo; start the ladder, VA reviews.',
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
