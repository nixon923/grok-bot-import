// The supplier WhatsApp message: one short, ready-to-paste text per order, in English only.
// It reads what the customer actually wrote (size, quality, wrong item, missing, lost),
// quotes their own sentence, and says what we need. No customer name, email, phone
// or address ever goes in it.
//
// R119, the supplier's policy decides when there is a message at all (supplierCase):
//   ready        their fault (damaged, wrong item, wrong size sent, missing, lost) and we know
//                what the customer wants, or an urgent stop / address fix before dispatch
//   wait         their fault, but we have not replied or they have not said what they want yet
//   not_covered  the customer's side (their size, style or address): the supplier only takes it
//                back in China at the customer's cost, so we never ask. Offer keep-it money.
//
// Rule that broke before: "parcel stuck over 21 days" fired whenever YunExpress never
// logged a delivery, even when the customer had the item and said it was too small.
// A customer who describes the item has it, so it is never "lost".

import { realItems } from './items.js';
const DAY = 24 * 60 * 60 * 1000;

const RX = {
  wrongItem: /wrong (?:item|product|colou?r|style|model|shoe|boot|one)|not what i ordered|(?:received|got|sent me) (?:a |the )?(?:different|another) (?:item|product|colou?r|style)/i,
  missing: /\bmissing\b|only (?:received|got) (?:one|\d)|(?:wasn'?t|was not|not) in the (?:box|parcel|package|bag)/i,
  wrongSize: /sent (?:me )?(?:the |a )?wrong size|wrong size (?:was )?(?:sent|received|delivered)|(?:you|they) sent (?:me )?(?:a |an )?(?:size )?\d{1,2}\b/i,
  small: /too (?:small|tight|short|narrow)|runs? small|fits? (?:more )?like a (?:size )?\d|(?:not|isn'?t) (?:true|nearly true) to size|can(?:'?t|not) (?:even )?(?:put (?:it |them )?on|walk|zip|button)|waist is too/i,
  big: /too (?:big|large|loose|long|wide|baggy)|runs? (?:big|large)/i,
  fit: /(?:doesn'?t|does not|didn'?t|did not|don'?t|do not|not)(?: \w+){0,2} (?:fit|even close to fitting)|wrong size|\bfit(?:s|ting)?\b/i,
  damaged: /\b(?:damaged|broken|broke|ripped|torn|tear|stain(?:ed|s)?|holes?|defective|faulty|peel(?:ing|ed)?|came apart|fell apart|unstitched|seam|cracked|scratched)\b/i,
  packaging: /\b(?:box|package|parcel|packaging|envelope|bag) (?:was |is |were )?(?:also )?(?:damaged|broken|torn|crushed)/i,
  quality: /\bquality\b|\bthin\b|cheap(?:ly)?(?: made| material)?|poor(?:ly)? made|not as described|nothing like the (?:photo|picture)|looks (?:completely |totally )?different|material/i,
  notReceived: /(?:have not|haven'?t|has not|hasn'?t|never|still not|did not|didn'?t|not yet)\s+(?:yet\s+)?(?:been\s+)?(?:received|arrived|got(?:ten)?|come|been delivered)|still (?:says |shows )?in transit|where is my (?:order|parcel|package)|tracking (?:does not|doesn'?t) work|not (?:arrived|received)/i,
};

// "I ordered a medium but the one that arrived is an XL": two different sizes, ordered and received.
const SIZE_WORD = '(?:size )?(xxs|xs|s|m|l|xl|xxl|xxxl|small|medium|large|(?<=size )\\d{1,2})';
const ORDERED_GOT = new RegExp(`\\bordered\\b[^.!?\\n]{0,80}?\\b${SIZE_WORD}\\b[^.!?\\n]{0,80}?\\b(?:arrived|received|got|sent|came)\\b[^.!?\\n]{0,20}?\\b${SIZE_WORD}\\b`, 'i');
const GOT_ORDERED = new RegExp(`\\b(?:received|got|sent me)\\b[^.!?\\n]{0,20}?\\b${SIZE_WORD}\\b[^.!?\\n]{0,60}?\\bordered\\b[^.!?\\n]{0,20}?\\b${SIZE_WORD}\\b`, 'i');
const sizeKey = (v) => ({ small: 's', medium: 'm', large: 'l' }[String(v).toLowerCase()] || String(v).toLowerCase());
const wrongSizeSent = {
  test(text) {
    if (RX.wrongSize.test(text)) return true;
    const hit = ORDERED_GOT.exec(text) || GOT_ORDERED.exec(text);
    return Boolean(hit && sizeKey(hit[1]) !== sizeKey(hit[2]));
  },
};

const ITEM_INTENTS = new Set(['SIZE', 'SIZE_LABEL', 'DEFECT', 'NAD', 'WRONG_ITEM', 'MISSING_ITEM']);
const LOST_INTENTS = new Set(['WISMO', 'DELAY', 'NOT_RECEIVED']);

// What the supplier is told, by problem. side: who pays under the supplier's policy.
const PROBLEMS = {
  wrong_item: { side: 'supplier', label: 'Wrong item sent', send: 'the correct item' },
  missing: { side: 'supplier', label: 'Item missing from the parcel', send: 'the missing item' },
  wrong_size: { side: 'supplier', label: 'Wrong size sent', send: 'the size that was ordered' },
  damaged: { side: 'supplier', label: 'Damaged / faulty', send: 'a new one' },
  quality: { side: 'supplier', label: 'Poor quality', send: 'a new one' },
  lost: { side: 'supplier', label: 'Parcel lost, no delivery', send: 'the order again' },
  too_small: { side: 'customer', label: 'Size too small' },
  too_big: { side: 'customer', label: 'Size too big' },
  fit: { side: 'customer', label: 'Does not fit' },
  return: { side: 'customer', label: 'Customer changed their mind' },
  urgent_cancel: { side: 'urgent', label: 'URGENT: cancel this order, do not ship', please: 'stop it before it ships' },
  urgent_address: { side: 'urgent', label: 'URGENT: new shipping address', please: 'hold it until I send the new address' },
};

// Customer text only: inbound messages, with quoted replies and signatures cut off.
export function customerText(messages = []) {
  return messages
    .filter((m) => m && m.direction === 'in')
    .map((m) => String(m.body_text || m.body || '')
      .split(/\n\s*On .{4,120}wrote:|\n-{2,}\s*Original Message|\n>|\nSent from my|\nSent from Yahoo/i)[0]
      .trim())
    .filter(Boolean);
}

function scrub(text) {
  return String(text || '')
    .replace(/\S+@\S+\.\S+/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// problemOf({ intent, texts }) -> one of PROBLEMS keys, or null. Latest words win ties.
export function problemOf({ intent = '', texts = [] } = {}) {
  // "The wait is too long" is about time, not about the size.
  const all = texts.join('\n').replace(/\b(?:taking|takes?|took|wait(?:ing|ed)?|weeks?|days?|months?)\b[^.!?\n]{0,20}?\btoo long\b/gi, ' ');
  const packagingOnly = (t) => RX.packaging.test(t) && !RX.damaged.test(t.replace(RX.packaging, ''));
  if (RX.wrongItem.test(all)) return 'wrong_item';
  if (RX.missing.test(all)) return 'missing';
  if (wrongSizeSent.test(all)) return 'wrong_size';
  if (RX.small.test(all)) return 'too_small';
  if (RX.big.test(all)) return 'too_big';
  if (RX.damaged.test(all) && !packagingOnly(all)) return 'damaged';
  if (RX.quality.test(all)) return 'quality';
  if (RX.fit.test(all)) return 'fit';
  const i = String(intent || '').toUpperCase();
  if (i === 'WRONG_ITEM') return 'wrong_item';
  if (i === 'MISSING_ITEM') return 'missing';
  if (i === 'SIZE_LABEL') return 'wrong_size';
  if (i === 'SIZE') return 'fit';
  if (i === 'DEFECT') return 'damaged';
  if (i === 'NAD') return 'quality';
  if (i === 'RETURN_COM' && !RX.notReceived.test(all)) return 'return';
  return null;
}

// True when the customer has the item (they describe it, or the intent is about the item).
export function hasItem({ intent = '', texts = [] } = {}) {
  const i = String(intent || '').toUpperCase();
  if (ITEM_INTENTS.has(i)) return true;
  if (i === 'RETURN_COM' && !RX.notReceived.test(texts.join('\n'))) return true;
  const p = problemOf({ intent: '', texts });
  return Boolean(p && p !== 'lost');
}

// The supplier's clear mistakes (not a matter of taste): the problem key, or null.
const MISTAKES = new Set(['wrong_item', 'missing', 'wrong_size', 'damaged']);
export function supplierMistake(texts = []) {
  const problem = problemOf({ texts });
  return MISTAKES.has(problem) ? problem : null;
}

// The customer's own sentence about the problem (no contact details), max ~180 chars.
export function customerQuote(texts = [], problem) {
  const rx = {
    wrong_item: RX.wrongItem, missing: RX.missing, wrong_size: wrongSizeSent, too_small: RX.small, too_big: RX.big,
    fit: RX.fit, damaged: RX.damaged, quality: RX.quality, return: /\breturn|refund/i, lost: RX.notReceived,
  }[problem];
  if (!rx) return '';
  for (const text of [...texts].reverse()) {
    const sentences = scrub(text).split(/(?<=[.!?])\s+/);
    const hit = sentences.find((s) => rx.test(s));
    if (hit) {
      const s = hit.length > 180 ? `${hit.slice(0, 177).replace(/\s+\S*$/, '')}…` : hit;
      return s.replace(/^(?:hi|hello|hey|dear)\b[^,.!]*[,.!]\s*/i, '');
    }
  }
  return '';
}

function shippedOf(facts) {
  const s = String(facts?.fulfillment_status || '').toLowerCase();
  return s === 'fulfilled' || s === 'partial' || Boolean(facts?.tracking?.number);
}

// What went wrong on this ticket (a PROBLEMS key), or null when it has nothing to do with the supplier.
export function supplierNeeded({ ticket, facts, messages = [], now = Date.now(), returnWindowDays = 30 }) {
  const intent = String(ticket?.intent || '').toUpperCase();
  const texts = [ticket?.subject || '', ...customerText(messages)].filter(Boolean);
  if (intent === 'CANCEL' && facts?.found && !shippedOf(facts)) return 'urgent_cancel';
  if (intent === 'MODIFY' && facts?.found && !shippedOf(facts)) return 'urgent_address';
  if (['NOISE', 'PRESALE', 'ORIGIN', 'DISCOUNT', 'BILLING', 'PRIVACY', 'CANCEL', 'MODIFY'].includes(intent)) return null;
  const problem = problemOf({ intent, texts });
  // Past the return window we decline a fit / change-of-mind return: nothing for the supplier.
  // Faults (damaged, quality, wrong or missing item) still go to them.
  const deliveredAt = Date.parse(facts?.delivered_at || '');
  const pastWindow = Number.isFinite(deliveredAt) && now - deliveredAt > Number(returnWindowDays || 30) * DAY;
  if (problem && pastWindow && ['return', 'fit', 'too_small', 'too_big'].includes(problem)) return null;
  if (problem) return problem;
  const shippedAt = Date.parse(facts?.tracking?.shipped_at || '');
  const longInTransit = facts?.found && Number.isFinite(shippedAt) && !facts.delivered_at && now - shippedAt > 21 * DAY;
  if (longInTransit && (LOST_INTENTS.has(intent) || RX.notReceived.test(texts.join('\n')))) return 'lost';
  return null;
}

function itemsLine(facts) {
  return realItems(facts)
    .map((i) => `${Number(i.qty) > 1 ? `${i.qty}x ` : ''}${i.title}${i.variant ? ` (${i.variant})` : ''}`)
    .join(', ');
}

const WANT = {
  replacement: /\b(?:replace(?:ment|d)?|re-?ship(?:ped|ment)?|re-?send|send (?:me )?(?:a |the |another )?(?:new|correct|right|missing|another)|new one|exchange|swap|send (?:me |out )?(?:the|a|an) (?:size )?(?:small|medium|large|x{0,3}[sl]|m|\d{1,2}))\b/i,
  refund: /\b(?:refund(?:ed)?|money back|reimburse(?:d|ment)?)\b/i,
};

// "Option 1", "2 please", "the first one": read against the numbered choice we gave them.
function pickedOption(text, ours) {
  const options = [...String(ours || '').matchAll(/\b([12])[.)]\s+([^\n;?]{4,160})/g)].map((m) => [m[1], m[2]]);
  if (!options.length) return null;
  const said = String(text).slice(0, 200);
  const hit = said.match(/\b(?:option|number|choice|no\.?)\s*#?([12])\b/i) || said.match(/^(?:(?:hi|hello|hey|dear)\b[^\n]*\n+)?\s*#?([12])\b(?!\s*(?:weeks?|days?|months?|items?|x\b))/i);
  const n = hit ? hit[1] : /\bfirst (?:one|option)\b/i.test(said) ? '1' : /\bsecond (?:one|option)\b/i.test(said) ? '2' : null;
  const chosen = options.find(([k]) => k === n)?.[1] || '';
  if (/replacement/i.test(chosen)) return 'replacement';
  return /refund|% back|money back/i.test(chosen) ? 'refund' : null;
}

// What the customer asked for: 'replacement' | 'refund' | null. Their latest clear answer wins;
// a message that names both ("replacement or refund") is not an answer. ours: our last reply.
export function customerWant(texts = [], ours = '') {
  const picked = texts.length ? pickedOption(texts[texts.length - 1], ours) : null;
  if (picked) return picked;
  for (const text of [...texts].reverse()) {
    const replacement = WANT.replacement.test(text);
    const refund = WANT.refund.test(text);
    if (replacement !== refund) return replacement ? 'replacement' : 'refund';
  }
  return null;
}

// supplierCase -> { state: 'ready' | 'wait' | 'not_covered', reason, problem, want } or null.
export function supplierCase({ ticket, facts, messages = [], now = Date.now(), returnWindowDays = 30 }) {
  const reason = supplierNeeded({ ticket, facts, messages, now, returnWindowDays });
  if (!reason) return null;
  const p = PROBLEMS[reason];
  const base = { reason, problem: p.label, want: null };
  if (p.side === 'urgent') return { ...base, state: 'ready' };
  if (p.side === 'customer') return { ...base, state: 'not_covered' };
  const when = (m) => String(m?.sent_at || m?.created_at || '');
  const thread = messages.filter(Boolean).map((m, i) => ({ m, i })).sort((a, b) => when(a.m).localeCompare(when(b.m)) || a.i - b.i).map(({ m }) => m);
  const ours = thread.filter((m) => m.direction === 'out').pop();
  const replied = Boolean(ours);
  const want = customerWant(customerText(thread), String(ours?.body_text || ours?.body || ''));
  return { ...base, want, replied, state: replied && want ? 'ready' : 'wait' };
}

// R122: a supplier message a person asked for (cs_write_email), built from the order and not from
// what the customer wrote. details is free text from the agent: English only, and whatever belongs
// to the customer (name, email, phone, street, postcode, links) is taken out.
export const SUPPLIER_ASKS = ['wrong_item', 'missing', 'wrong_size', 'damaged', 'quality', 'lost', 'urgent_cancel', 'urgent_address', 'other'];
export function supplierMessageFor({ facts, orderNumber = '', storeName = '', customerName = '', customerEmail = '', problem = 'other', want = null, details = '', photos = [] }) {
  if (!SUPPLIER_ASKS.includes(problem)) throw new Error(`supplier.problem must be one of ${SUPPLIER_ASKS.join(', ')}`);
  let extra = scrub(details);
  if (/[^\u0000-\u024f\u2000-\u20cf]/.test(extra)) throw new Error('supplier.details must be in English.');
  const addr = facts?.shipping_address || {};
  const personal = [addr.address1, addr.address2, addr.zip, addr.phone, addr.name, `${addr.firstName || ''} ${addr.lastName || ''}`, addr.lastName, customerName, facts?.customer_first_name, customerEmail]
    .map((v) => String(v || '').trim()).filter((v) => v.length > 2).sort((a, b) => b.length - a.length);
  for (const v of personal) extra = extra.replace(new RegExp(`(?<![\\p{L}\\p{N}])${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'giu'), 'the customer');
  extra = extra.replace(/(?:the customer[\s,]*){2,}/g, 'the customer ').trim().slice(0, 600);
  if (problem === 'other' && !extra) throw new Error('supplier.details is needed: say what the supplier has to do.');
  const p = PROBLEMS[problem];
  const lines = [`Order ${facts?.order_number || orderNumber || '(no order number)'}${storeName ? ` · ${storeName}` : ''}`];
  const items = itemsLine(facts);
  if (items) lines.push(`Item: ${items}`);
  if (p) lines.push(`Problem: ${p.label}`);
  if (extra) lines.push(`${p ? 'Details' : 'Message'}: ${extra}`);
  if (want && p?.send) lines.push(`Customer wants: ${want}`);
  if (facts?.tracking?.number) lines.push(`Tracking: ${facts.tracking.number}`);
  if (photos.length) lines.push(`Photos: ${photos.join(' ')}`);
  if (p) lines.push(`Please: ${askLine(p, want)}.`);
  return lines.join('\n');
}

function askLine(p, want) {
  if (p.please) return p.please;
  if (want === 'replacement') return `send ${p.send} free of charge and give me the new tracking number`;
  if (want === 'refund') return 'refund this order';
  return `send ${p.send} free of charge with a new tracking number, or refund this order`;
}

// buildSupplierMessage -> { reason, problem, want, text } or null: only when the case is ready,
// or when a person says what the customer wants (want).
export function buildSupplierMessage({ ticket, facts, storeName = '', messages = [], now = Date.now(), photos = [], returnWindowDays = 30, want: chosen = null }) {
  const found = supplierCase({ ticket, facts, messages, now, returnWindowDays });
  if (found?.state !== 'ready' && !(found?.state === 'wait' && chosen)) return null;
  const { reason } = found;
  const want = chosen || found.want;
  const p = PROBLEMS[reason];
  const order = facts?.order_number || ticket.order_number || '';
  const lines = [`Order ${order || '(no order number)'}${storeName ? ` · ${storeName}` : ''}`];
  const items = itemsLine(facts);
  if (items) lines.push(`Item: ${items}`);
  lines.push(`Problem: ${p.label}`);
  const quote = customerQuote(customerText(messages), reason);
  if (quote) lines.push(`Customer says: "${quote}"`);
  if (want) lines.push(`Customer wants: ${want}`);
  if (facts?.tracking?.number) lines.push(`Tracking: ${facts.tracking.number}`);
  if (reason === 'lost' && facts?.tracking?.shipped_at) lines.push(`Shipped: ${String(facts.tracking.shipped_at).slice(0, 10)}, no delivery since`);
  if (photos.length) lines.push(`Photos: ${photos.join(' ')}`);
  lines.push(`Please: ${askLine(p, want)}.`);
  return { reason, problem: p.label, want, text: lines.join('\n') };
}

// A note written by the drafting session is only a stand-in when the thread itself shows no
// supplier case. English only: lines in Chinese characters are dropped.
export function supplierNoteFallback(ticket, found) {
  if (found) return '';
  return String(ticket?.claude_supplier_note || '').split('\n').filter((line) => !/[\u3400-\u9fff]/.test(line)).join('\n').trim();
}

export const SUPPLIER_PROBLEMS = PROBLEMS;
