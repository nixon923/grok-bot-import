// Support prompts and reply templates, versioned. The model writes words only;
// amounts, offers and actions arrive pre-decided in the fact bundle.
import { sortItems } from './items.js';
import { loadPlaybook } from './playbook.js';
import { storeDisplayName } from './schema.js';
import { returnWindow, returnWindowText } from './returnWindow.js';
import { cleanEmailText } from './cleanText.js';

export const PROMPT_VERSION = 'v7';

export const DRAFT_MODEL = 'gemini-2.5-flash';
export const CLASSIFY_MODEL = 'gemini-2.5-flash-lite';

// R122: the three options for a size, fit, style or change-of-mind request. An exchange is a return
// plus a new order, or a wait until the return is back. A replacement is never one of them.
const THREE_OPTIONS = [
  'You have three options:',
  '',
  '1. Keep it and get {{offer_pct}}% back ({{offer_amount}}). Nothing to send back.',
  '2. Exchange it. The fastest way is to return it and place a new order in the size you need. Or send it back and we\'ll ship the new size once your return arrives.',
  '3. Return it for a refund once we receive it (the original shipping isn\'t refunded).',
  '',
  'For 2 and 3, the address is: {{return_address}}. Return shipping is paid by you. Just reply with 1, 2 or 3. Details: {{refund_policy_url}}.',
].join('\n');

// Wording guides. Placeholders in {{braces}} come from facts/store settings only.
export const TEMPLATES = {
  'track.no_order': 'Thanks so much for reaching out! I\'d love to help — could you reply with your order number (it starts with #, from your confirmation email)? I\'ll take a look right away.',
  'track.in_transit': 'Thanks for checking in! Your order {{order_number}} is on its way. Tracking number: {{tracking_number}} — you can follow it here: {{tracking_url}}. If anything looks off, just reply and I\'ll dig in.',
  'track.processing': 'Thanks for your patience! Your order {{order_number}} is being prepared — orders typically take 1–5 business days to process before they ship. You\'ll get a tracking email the moment it\'s on its way.',
  'track.overdue': 'I\'m so sorry — your order {{order_number}} hasn\'t shipped yet, and that\'s longer than it should take. I\'ve flagged it as urgent with our warehouse team and will get back to you within 24 hours with an update. If you asked for a refund, I\'ve passed that on too, and we\'ll confirm the next step in that reply.',
  'track.delivered': 'Our records show your order {{order_number}} was delivered on {{delivered_at}} ({{tracking_url}}). If you can\'t find it, it\'s worth checking with neighbours or your local carrier — and do write back if it still doesn\'t turn up.',
  'track.extreme_delay': 'I\'m really sorry your order {{order_number}} is taking longer than usual. Here\'s the latest tracking: {{tracking_number}} — {{tracking_url}}. As a thank-you for your patience, you can use code {{delay_code}} for {{delay_code_pct}}% off a next order.',
  'mod.cancel': 'If allowed: we\'ve flagged order {{order_number}} to stop before it ships — may I ask why, for our records? If not allowed: I\'m sorry, your order has already shipped so we can\'t cancel it, but you can return it once it arrives — see {{refund_policy_url}}.',
  'mod.address': 'We can fix that. If no new address was given: please send the full corrected address and a phone number. If given: confirm the new address from the facts and note our team will apply it before shipping.',
  'return.standard': `I'm sorry it didn't meet expectations. ${THREE_OPTIONS}`,
  'return.label_request': 'We don\'t provide prepaid return labels — return shipping is paid by the customer. If you\'d rather skip the trip to the post office, I can offer a {{offer_pct}}% refund ({{offer_amount}}) and you keep the item. Policy: {{refund_policy_url}}.',
  'exchange.wrong_size': `I'm sorry the fit isn't right! ${THREE_OPTIONS}`,
  'general.currency': 'Our prices are charged in {{currency}} at checkout. Your bank or wallet converts that to your local currency at its own rate, which is why the statement amount can differ slightly.',
  'general.size_label': 'The sewn-in label can show an international size — the size you ordered is the store-chart size, so a label reading M can be the XS you bought. If it still doesn\'t fit, I\'m happy to sort out an exchange or refund.',
  'general.ships_from': '{{ships_from_statement}}',
  'chargeback.threat': 'I\'m so sorry for the wait and the frustration. Let\'s sort this out for you right now. (Answer their actual problem with the facts and options; never say a chargeback or dispute is open, and never threaten them back.)',
  'chargeback.open': 'Thanks for letting us know. Because there\'s an open payment dispute on this order, we\'re unable to start a return or refund until it\'s resolved with your payment provider. Once it\'s cleared, we\'re here to help.',
  'unique.customs_hold': 'Your order {{order_number}} is currently held at customs ({{tracking_number}} — {{tracking_url}}). Customs processing is outside our control, so the fastest route is to contact your local customs office. Import duties may be due on delivery.',
  'general.order_found': 'Thank you so much for getting in touch about your order {{order_number}} — I have it right here. I\'m looking into this for you now and will reply with the next step as soon as I can.',
  // v5
  'order.already_refunded': 'I\'ve checked your order {{order_number}}, and I can confirm a full refund of {{refunded_amount}} was issued on {{refunded_on}}. Refunds usually take 5–10 business days to show on your statement, depending on your bank. If it still hasn\'t appeared after that, just reply here and I\'ll look into it with you.',
  'order.cancelled': 'I\'ve checked your order {{order_number}}: it was cancelled on {{cancelled_on}}{{cancel_refund_note}}. Nothing else is needed from you. If you\'d still like the item, you\'re very welcome to place a new order any time.',
  'return.outside_window': 'I\'ve checked your order {{order_number}}: it was delivered on {{delivered_at}}, and our return policy allows returns within {{return_window_days}} days of delivery, so unfortunately we\'re not able to accept a return on this one. I\'m really sorry I can\'t help more with that. If something is faulty or not working as it should, please send me a photo and I\'ll gladly take a look.',
  'order_check.confirmed': 'Thank you so much for confirming! Your order {{order_number}} is confirmed, and you don\'t need to do anything else. You\'ll get a tracking email as soon as it ships.',
  'order_check.confirmed_shipped': 'Thank you so much for confirming! Your order {{order_number}} is already on its way. Tracking number: {{tracking_number}}. You can follow it here: {{tracking_url}}.',
  'order_check.denied': 'Thank you for letting us know straight away. We\'re cancelling order {{order_number}} and refunding it in full, and you\'ll get a confirmation by email shortly. The money usually takes 5–10 business days to show, depending on your bank. If you notice any other charges you don\'t recognise, please let your bank or card provider know.',
  'order_check.denied_shipped': 'Thank you for letting us know. Order {{order_number}} has already left our warehouse, so I\'ve passed this to our team right away and will come back to you within 24 hours with the next step. In the meantime, could you check whether someone in your household may have placed it?',
  'order_check.unclear': 'Thank you for getting back to us! Just so I get this right: did you place order {{order_number}} yourself? A quick "yes" or "no" is all I need, and then I\'ll take care of the rest.',
  // R119: our fault or a lost parcel. We cover it; nothing is ever sent back.
  'fault.photo': 'I\'m so sorry about this, that\'s not what you should have received. Could you reply with a photo of the item and its size label? And tell me what you\'d prefer: a replacement, or money back. You don\'t need to send anything back. As soon as I have both, I\'ll get it sorted for you.',
  'fault.options': 'Thank you for the photo, and I\'m so sorry about this. You don\'t need to send anything back. Which would you prefer: 1. a replacement, sent out to you; or 2. keep the item and get {{offer_pct}}% back ({{offer_amount}})? Just reply with 1 or 2 and I\'ll take care of the rest.',
  'fault.replace': 'Thank you for letting me know, and I\'m so sorry about the mix-up. I\'m arranging a replacement for you now, and you don\'t need to send anything back. I\'ll email you the new tracking number as soon as it\'s on its way.',
  'track.lost': 'I\'m so sorry, your order {{order_number}} is taking far too long. The tracking ({{tracking_number}}, {{tracking_url}}) hasn\'t moved, so I don\'t want to keep you waiting. Which would you prefer: 1. a replacement, sent out to you; or 2. a refund? Just reply with 1 or 2 and I\'ll take care of it right away.',
  // v7
  'track.which_order': 'Thanks so much for reaching out! I can see a few orders on your email ({{order_list}}). Could you tell me which order this is about (the order number starts with # and is in your confirmation email)? Then I\'ll sort it out for you right away.',
  'return.pushback': 'I\'m sorry it isn\'t quite right, and I\'d love to help. Could you tell me a little more about what\'s wrong, and reply with a couple of photos of the item (including the size label and tags)? As soon as I have them, I\'ll come back with the best options for you.',
  'exchange.pushback': 'Sorry the fit isn\'t right! To find the best fix, could you send a photo of the size label and tell me how it fits (too tight, too long…) and the size you usually wear? Then I\'ll come straight back with your options.',
  'unique.failed_delivery': 'The carrier couldn\'t complete delivery, so your parcel is waiting at the local depot. Please contact the carrier with tracking {{tracking_number}} ({{tracking_url}}) and collect it soon so it isn\'t returned to sender.',
};

// v5 (from the Adler customer-support skill, made warmer and fuller): replies read like a
// kind, capable person wrote them: structured, complete, never a one-liner.
export const STYLE_RULES = `How to write the reply:
1. Greeting: "Hi <first name>," (or "Hi there," when no name is known).
2. Warm opener (1–2 sentences): thank them for reaching out and acknowledge how they feel in one genuine sentence ("I'm so sorry the jacket didn't fit as you hoped. I know how disappointing that is when you've been looking forward to it."). Never "We apologize for any inconvenience".
3. What we found: name their order number and the item(s) from ORDER, and where it is (shipped on…, tracking…, delivered on…, refunded on…). This shows we read their message and checked.
4. The answer: what we can do, in plain words. When there are 2 or more options, list them as a short numbered list (1., 2., 3.), one option per line with its amount, the option we recommend first. Say clearly what each option means for them.
5. Next step: exactly what they need to do (reply with a photo, choose an option, send it to the address) or what we will do and when.
6. Warm close (one line): "I'm here if you need anything at all." / "Thank you so much for your patience."
7. Sign-off: a warm closing ("Warm regards,"), then two lines and nothing after them: the agent's first name, then the italic store line written with asterisks (*<Store Name> Customer Support*; German: *<Store Name> Kundenservice*).

Rules:
- Usually 90–180 words, in short paragraphs separated by blank lines. Complete and well structured, never curt; no padding either.
- Read the WHOLE thread. Never ask for something the customer already gave (order number, photo, address). Never repeat a reply we already sent; move the conversation forward. If they wrote more than once without an answer, thank them for their patience and say sorry for the wait.
- If they quote our policy back, answer what they quoted directly and kindly.
- NEVER ask the customer to post anything to China, and never mention returns to China, the supplier or who pays the supplier. The only return address is the one in STORE.
- Damaged, wrong, missing or wrong-size-sent items and lost parcels are on us: say sorry, never ask for the item back, and ask what they would like (a replacement or money back). Say a replacement or refund WILL be arranged once they choose, never that it is already on its way.
- A replacement is ONLY for those cases (damaged or faulty, wrong item, wrong size sent, missing, lost). Never offer one for a size, fit, style or change-of-mind request. Never call a replacement or an exchange "free" or "at no cost".
- Their own size, fit or style choice, or they changed their mind: when DECISION has an offer, give exactly three numbered options in this order: 1. keep it with that money back; 2. exchange it: the fastest way is to return it and place a new order in the new size, otherwise they send it back and we ship the new size once the return has arrived (never before); 3. return it for a refund once we receive it. The return address goes with 2 and 3, return postage is theirs. When DECISION only asks for photos or details, do not list the options yet.
- Their own address mistake: kind help with the keep-it offer first; a return is the last option and at their own postage.
- Angry or upset: open with one sincere, specific sorry, agree with the feeling (not the blame), then plain facts and one clear next step with a time. No excuses (supplier, holidays, volume). Short sentences.
- Objections, handled kindly and firmly:
  - "I want a full refund, not a partial": a full refund comes with a return (give the address); the keep-it offer stays open if they would rather skip the post office. Never raise the offer unless DECISION does.
  - "Return postage costs too much" / "send me a label": we don't send prepaid labels; the keep-it offer saves them the trip.
  - "It's been weeks" / "still nothing": name the latest scan or status and the next update time.
  - "Scam" / "I'll report you" / a chargeback threat: stay calm, show the facts (order, tracking), fix the real problem fast. Never threaten back, never mention disputes first.
  - "It looks different from the photos": ask for one photo, then the options.
- Already answered and they agreed (chose an option, shipped the return): confirm what happens next and when. Do not re-offer options.
- Never promise dates you do not have. Never invent tracking, amounts, addresses or codes. Every number, date, code, address and tracking number must come from FACTS, ORDER or STORE below.
- Never say a refund or cancellation already happened unless ORDER says so. When ORDER shows it already happened, say so clearly with the date and amount.
- Do not change the offer. Do not mention internal policy reasoning, risk scores or tools.
- Never say a chargeback or payment dispute is open unless ORDER shows open_chargeback: true. A customer threatening one gets a calm, fast, helpful answer to their real problem.
- Reply in the customer's language if it is not English.
- Never use: "Sahara" (unless it is the agent name), "Alder House", "recent personnel changes", bare "THANKS15" (the delay code is THANKS15OFF), Pinecone, Telegram, GPT-4, markdown headings or bold.`;

const UK_RULE = 'Write in British English (colour, parcel, postcode, cancelled, apologise; £ amounts; dates like 12 Dec 2026). Never use US spellings or ZIP/dollar wording.';
const US_RULE = 'Write in American English (color, package, ZIP code, canceled; $ amounts).';

const LANGUAGE_NAMES = { de: 'German', fr: 'French', es: 'Spanish', nl: 'Dutch', it: 'Italian' };

export function languageOf(locale) {
  return String(locale || 'en-US').split('-')[0].toLowerCase();
}

export function isNonEnglishLocale(locale) {
  return languageOf(locale) !== 'en';
}

export function localeRule(store) {
  const locale = store?.locale;
  if (locale === 'en-GB') return UK_RULE;
  if (locale === 'de-DE') return 'Write in natural German, polite Sie.';
  const lang = LANGUAGE_NAMES[languageOf(locale)];
  return lang ? `Write in natural ${lang}.` : US_RULE;
}

export function buildSystemPrompt(store, { playbook } = {}) {
  const name = storeDisplayName(store);
  const lines = [
    `You are ${store.agent_name}, a customer support agent for ${name}.`,
    localeRule(store),
    `Refer to the store as ${name} and NEVER mention any other store's name, address or email.`,
    `Signature: ${store.signature}`,
    `Tone: ${store.tone_profile}`,
    `Store currency: ${store.currency}. Jurisdiction: ${store.jurisdiction}.`,
    store.return_address ? `Return address: ${store.return_address}` : '',
    store.refund_policy_url ? `Policy URL: ${store.refund_policy_url}` : '',
    store.ships_from_statement ? `Ships-from statement: ${store.ships_from_statement}` : '',
    `Delay code: ${store.delay_code} (${store.delay_code_pct}% off a next order) — only when the decision says to offer it.`,
    disclosureRule(store),
    '',
    STYLE_RULES,
    '',
    'Write one plain-text email reply. No subject line, no markdown (a plain numbered list for options is fine).',
  ];
  const rules = playbook === undefined ? loadPlaybook() : playbook;
  if (rules) lines.push('', 'PLAYBOOK (follow it; App overrides and DECISION win on conflict):', rules);
  return lines.filter(Boolean).join('\n');
}

function disclosureRule(store) {
  if (store.ai_disclosure_mode === 'footer') {
    return `End with one extra line before the signature: "I'm part of the ${storeDisplayName(store)} support team, writing with the help of our support tools."`;
  }
  if (store.ai_disclosure_mode === 'on_ask') {
    return 'If the customer asked whether they are talking to a bot, answer honestly that the team uses support tools to write faster, with humans reviewing every reply.';
  }
  return '';
}

export function buildUserPrompt({ decision, facts, store, thread, instruction = '' }) {
  const template = localize(TEMPLATES[decision.template_key] || '', store?.locale);
  const vars = templateVars({ decision, facts, store });
  const parts = [
    'DECISION (do not change it):',
    JSON.stringify({
      intent: decision.intent,
      action: decision.action,
      template_key: decision.template_key,
      reason: decision.reason,
      allowed: decision.allowed,
      include_full_return: decision.include_full_return,
    }),
    '',
    'FACTS (the only numbers, dates, codes and addresses you may use):',
    JSON.stringify(vars),
    facts?.found ? `ORDER (from Shopify, live):\n${JSON.stringify(orderSummary(facts, store))}` : '',
    '',
    template ? `WORDING GUIDE (adapt it to the facts, do not paste blindly):\n${fillTemplate(template, vars)}` : '',
    '',
    matchNote(facts),
    'CONVERSATION SO FAR (oldest first; CUSTOMER = them, US = our earlier replies; reply to the LAST customer message):',
    String(thread || '').slice(-12000),
    '',
    String(instruction || '').trim() ? `EXTRA INSTRUCTION FROM THE REVIEWER (style only, never change the offer or facts): ${String(instruction).trim().slice(0, 300)}` : '',
    'Write the reply now.',
  ];
  return parts.filter((part) => part !== '').join('\n');
}

// How the order was found decides whether the reply confirms it or asks for it.
export function matchNote(facts) {
  if (facts?.found && facts.matched_by === 'email' && (facts.email_orders || []).length > 1) {
    const list = facts.email_orders.map((o) => `${o.name} (${String(o.created_at || '').slice(0, 10)}: ${(o.items || []).slice(0, 2).join(', ')})`).join('; ');
    return `ORDER MATCH: no order number given and their email has ${facts.email_orders.length} orders: ${list}. ORDER below is the newest. If their message does not make clear which order they mean, name the orders and ask which one. Never guess for a refund, return, cancel or address change.`;
  }
  if (facts?.found && (facts.matched_by === 'email' || facts.matched_by === 'tracking')) {
    return `ORDER MATCH: the customer did not give an order number; we found order ${facts.order_number} from their ${facts.matched_by === 'email' ? 'email address' : 'tracking number'}. Do NOT ask for the order number. Name the order number and the item(s) so they can confirm it is the right one ("I found your order ${facts.order_number} for the …"), and invite them to tell us if they meant a different order.`;
  }
  if (facts && !facts.found) return 'ORDER MATCH: no Shopify order matched their email or message. We already checked the order number, their email and their name. Ask warmly for the order number (or the email used at checkout) so we can look it up, and say you will help as soon as you have it.';
  return '';
}

// Compact, model-friendly order facts: items, statuses, tracking and refunds.
export function orderSummary(facts, store = null) {
  if (!facts?.found) return null;
  const t = facts.tracking || null;
  return {
    order_number: facts.order_number,
    matched_by: facts.matched_by || null,
    ordered_on: String(facts.created_at || '').slice(0, 10),
    payment: facts.financial_status || null,
    fulfilment: facts.fulfillment_status || null,
    cancelled: facts.cancelled_at ? String(facts.cancelled_at).slice(0, 10) : null,
    total: facts.paid_total,
    currency: facts.currency,
    items: sortItems(facts.line_items).slice(0, 10).map((i) => `${i.qty || 1}x ${i.title}${i.variant ? ` (${i.variant})` : ''}`),
    tracking: t ? {
      number: t.number, carrier: t.carrier || null, status: t.status || null, shipped_on: String(t.shipped_at || '').slice(0, 10) || null,
      eta: t.eta ? String(t.eta).slice(0, 10) : null,
      latest_scan: t.events?.[0] ? `${String(t.events[0].at || '').slice(0, 10)} ${t.events[0].message || t.events[0].status}${t.events[0].place ? ` — ${t.events[0].place}` : ''}` : null,
    } : null,
    delivered_on: facts.delivered_at ? String(facts.delivered_at).slice(0, 10) : null,
    refunds: (facts.refunds || []).map((r) => ({ amount: r.amount, on: String(r.created_at || '').slice(0, 10) })),
    open_chargeback: Boolean(facts.has_open_dispute),
    return_window: returnWindowText(returnWindow(facts, store)) || null,
  };
}

// Long quoted history makes every message repeat the last one: keep the new part.
export function stripQuoted(text) {
  const source = String(text || '');
  // "Yes" plus our quoted email: a reply marker counts from the first word on. A forward needs some
  // text above it, or the forwarded mail itself would be lost.
  const replies = [/\n\s*On [^\n]{6,160}(?:\n[^\n]{0,80})?wrote:\s*\n?/i, /\nAm .{6,80}schrieb .{0,80}:\s*\n/i, /\n>.*\n>/];
  const markers = [/\n-{4,}\s*Forwarded message\s*-{2,}/i, /\nBegin forwarded message:/i, /\n\s*On [^\n]{6,160}(?:\n[^\n]{0,80})?wrote:\s*\n?/i, /\n-{2,}\s*Original Message\s*-{2,}/i, /\n_{6,}\s*\n/, /\nFrom: .+\n(?:Sent|Date): /i, /\nAm .{6,80}schrieb .{0,80}:\s*\n/i, /\n>.*\n>/];
  let cut = -1;
  for (const rx of markers) {
    const m = source.match(rx);
    if (m && (cut < 0 || m.index < cut)) cut = m.index;
  }
  if (cut > 20) return source.slice(0, cut).trim();
  const at = replies.map((rx) => source.search(rx)).filter((i) => i > 0).sort((a, b) => a - b)[0];
  return (at && /[\p{L}\p{N}]/u.test(source.slice(0, at)) ? source.slice(0, at) : source).trim();
}

// The conversation as the model should read it: who said what, when, newest last.
// rows: [{ own: bool, at, text, attachments?: [names] }]
export function formatThread(rows, { customerName = '', agentName = '' } = {}) {
  return (rows || []).map((row) => {
    const who = row.own ? `US${agentName ? ` (${agentName})` : ''}` : `CUSTOMER${customerName ? ` (${customerName})` : ''}`;
    const when = row.at ? String(row.at).slice(0, 16).replace('T', ' ') : '';
    const files = (row.attachments || []).length ? `\n[attached: ${row.attachments.join(', ')}]` : '';
    return `--- ${who}${when ? ` · ${when}` : ''}\n${stripQuoted(cleanEmailText(row.text)) || '(empty)'}${files}`;
  }).join('\n');
}

// cs_messages rows -> formatThread rows.
export function threadFromRows(messages, ticket, store) {
  const names = (m) => { try { return JSON.parse(m.attachments_json || '[]').map((a) => a.filename).filter(Boolean); } catch { return []; } };
  return formatThread(messages.map((m) => ({ own: m.direction === 'out', at: m.sent_at || m.created_at, text: m.body_text, attachments: names(m) })), {
    customerName: ticket?.customer_name || '', agentName: store?.agent_name || '',
  });
}

export function templateVars({ decision, facts, store }) {
  const tracking = facts?.tracking || {};
  const trackingUrl = tracking.url || (tracking.number ? `https://t.17track.net/en#nums=${tracking.number}` : '');
  const amount = decision?.action?.amount;
  const sym = currencySymbol(facts?.currency || store?.currency);
  const refunds = facts?.refunds || [];
  const refundedTotal = refunds.reduce((sum, r) => sum + (Number(r?.amount) || 0), 0);
  const lastRefund = refunds.map((r) => String(r?.created_at || '').slice(0, 10)).filter(Boolean).sort().pop() || '';
  const win = facts?.found ? returnWindow(facts, store) : null;
  return {
    order_number: facts?.order_number || '',
    order_list: (facts?.email_orders || []).map((o) => o.name).join(', '),
    tracking_number: tracking.number || '',
    tracking_url: trackingUrl,
    delivered_at: facts?.delivered_at ? String(facts.delivered_at).slice(0, 10) : (decision?.return_window?.delivered_on || ''),
    currency: facts?.currency || store?.currency || '',
    offer_pct: decision?.action?.pct ?? '',
    offer_amount: amount != null ? `${currencySymbol(facts?.currency || store?.currency)}${Number(amount).toFixed(2)}` : '',
    return_address: store?.return_address || '',
    refund_policy_url: store?.refund_policy_url || '',
    ships_from_statement: store?.ships_from_statement || '',
    delay_code: store?.delay_code || '',
    delay_code_pct: store?.delay_code_pct ?? '',
    signature: store?.signature || '',
    agent_name: store?.agent_name || '',
    store_name: store ? storeDisplayName(store) : '',
    customer_first_name: facts?.customer_first_name || '',
    refunded_amount: refundedTotal > 0 ? `${sym}${refundedTotal.toFixed(2)}` : '',
    refunded_on: lastRefund,
    cancelled_on: facts?.cancelled_at ? String(facts.cancelled_at).slice(0, 10) : '',
    cancel_refund_note: facts?.cancelled_at && refundedTotal > 0 ? `, and the full ${sym}${refundedTotal.toFixed(2)} was refunded${lastRefund ? ` on ${lastRefund}` : ''}` : '',
    return_window_days: store?.return_window_days ?? 30,
    return_window: win ? returnWindowText(win) : '',
  };
}

export function currencySymbol(code) {
  return { USD: '$', GBP: '£', EUR: '€', CAD: '$', AUD: '$' }[String(code || '').toUpperCase()] || '';
}

export function fillTemplate(template, vars) {
  return String(template).replace(/\{\{(\w+)\}\}/g, (_, key) => String(vars[key] ?? ''));
}

// Word-swap between US and British spellings. Only touches plain words: URLs and
// email addresses are left alone, and amounts/codes contain no matching words.
const US_TO_UK = [['neighbors', 'neighbours'], ['neighbor', 'neighbour'], ['colors', 'colours'], ['color', 'colour'], ['favorite', 'favourite'], ['canceled', 'cancelled'], ['apologize', 'apologise'], ['package', 'parcel'], ['zip code', 'postcode']];

function swapWord(text, from, to) {
  return text.replace(new RegExp(`\\b${from}\\b`, 'gi'), (match) => {
    if (match === match.toUpperCase() && match.length > 1) return to.toUpperCase();
    return match[0] === match[0].toUpperCase() ? to[0].toUpperCase() + to.slice(1) : to;
  });
}

export function localize(text, locale) {
  const uk = locale === 'en-GB';
  const pairs = uk ? US_TO_UK : US_TO_UK.map(([us, gb]) => [gb, us]).filter(([gb]) => gb !== 'parcel');
  return String(text).split(/(https?:\/\/\S+|\S+@\S+|\{\{\w+\}\})/g).map((part, index) => {
    if (index % 2 === 1) return part;
    return pairs.reduce((acc, [from, to]) => swapWord(acc, from, to), part);
  }).join('');
}

// Template-only fallback when Vertex is unavailable: still a reviewable draft.
export function renderFallback({ decision, facts, store }) {
  const vars = templateVars({ decision, facts, store });
  // No offer decided yet: lead with the first ladder step (playbook: 30% keep-it), never "a % refund ()".
  if (vars.offer_pct === '' || vars.offer_pct === null) {
    vars.offer_pct = store?.ladder_first_pct ?? 30;
    const total = Number(facts?.paid_total);
    vars.offer_amount = total > 0 ? `${currencySymbol(facts?.currency || store?.currency)}${(total * vars.offer_pct / 100).toFixed(2)}` : '';
  }
  // We already have their order: never ask for the number again (v4).
  let key = decision.template_key || 'track.no_order';
  if (key === 'track.no_order' && facts?.found && facts?.order_number) key = 'general.order_found';
  let body = fillTemplate(localize(TEMPLATES[key] || TEMPLATES['track.no_order'], store?.locale), vars)
    .replace(/ \(\)/g, '')
    .replace(/\s*(?:Details|Policy|Full policy):\s*\.(?=\s|$)/g, '')
    .replace(/:\s*\./g, '.');
  if (key === 'mod.cancel') {
    body = decision.allowed
      ? fillTemplate(localize('We\'ve flagged order {{order_number}} to stop before it ships. May I ask why you\'d like to cancel, just for our records?', store?.locale), vars)
      : fillTemplate(localize('I\'m sorry — your order {{order_number}} has already shipped, so we can\'t cancel it. Once it arrives you\'re welcome to return it: {{refund_policy_url}}.', store?.locale), vars);
  } else if (key === 'mod.address') {
    body = decision.action?.needs_address
      ? 'We can fix that before it ships — please reply with the full corrected address and a phone number.'
      : 'We can fix that before it ships — our team will apply the corrected address you sent.';
  }
  const greeting = facts?.customer_first_name ? `Hi ${facts.customer_first_name},` : 'Hi,';
  return `${greeting}\n\n${body}\n\nWarm regards,\n${store.signature}`;
}
