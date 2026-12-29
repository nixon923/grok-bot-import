// The supplier WhatsApp message: one short, ready-to-paste text per order.
// It reads what the customer actually wrote (size, quality, wrong item, missing, lost),
// quotes their own sentence, and says what we need. No customer name, email, phone
// or address ever goes in it.
//
// Rule that broke before: "parcel stuck over 21 days" fired whenever YunExpress never
// logged a delivery, even when the customer had the item and said it was too small.
// A customer who describes the item has it, so it is never "lost".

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

const ITEM_INTENTS = new Set(['SIZE', 'SIZE_LABEL', 'DEFECT', 'NAD', 'WRONG_ITEM', 'MISSING_ITEM']);
const LOST_INTENTS = new Set(['WISMO', 'DELAY', 'NOT_RECEIVED']);

// What the supplier is told, by problem. zh: one line they read at a glance.
const PROBLEMS = {
  wrong_item: { label: 'Wrong item sent', please: 'send the correct item, or refund', zh: '【发错货】请补发正确商品或退款，谢谢！' },
  missing: { label: 'Item missing from the parcel', please: 'send the missing item, or refund', zh: '【漏发商品】请补发或退款，谢谢！' },
  wrong_size: { label: 'Wrong size sent', please: 'send the size that was ordered, or refund', zh: '【尺码发错】请补发正确尺码或退款，谢谢！' },
  too_small: { label: 'Size too small', please: 'exchange for a bigger size, or refund', zh: '【尺码偏小】请换大一码或退款，谢谢！' },
  too_big: { label: 'Size too big', please: 'exchange for a smaller size, or refund', zh: '【尺码偏大】请换小一码或退款，谢谢！' },
  fit: { label: 'Does not fit', please: 'exchange the size, or refund', zh: '【尺码问题】请换码或退款，谢谢！' },
  damaged: { label: 'Damaged / faulty', please: 'send a new one, or refund', zh: '【商品损坏】请重新发货或退款，谢谢！' },
  quality: { label: 'Poor quality', please: 'send a new one, or refund', zh: '【质量问题】请重新发货或退款，谢谢！' },
  return: { label: 'Customer wants to return it', please: 'tell me how you want to handle it: exchange or refund', zh: '【客户要求退货】请告知换货或退款，谢谢！' },
  lost: { label: 'Parcel not delivered, no tracking update', please: 'check with the carrier and reship', zh: '【包裹未送达】请查件并重新发货，谢谢！' },
  urgent_cancel: { label: 'URGENT: cancel this order, do not ship', please: 'stop it before it ships', zh: '【紧急】请取消订单，不要发货，谢谢！' },
  urgent_address: { label: 'URGENT: new shipping address', please: 'update the address before it ships', zh: '【紧急】请在发货前修改地址，谢谢！' },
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
  const all = texts.join('\n');
  const packagingOnly = (t) => RX.packaging.test(t) && !RX.damaged.test(t.replace(RX.packaging, ''));
  if (RX.wrongItem.test(all)) return 'wrong_item';
  if (RX.missing.test(all)) return 'missing';
  if (RX.wrongSize.test(all)) return 'wrong_size';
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

// The customer's own sentence about the problem (no contact details), max ~180 chars.
export function customerQuote(texts = [], problem) {
  const rx = {
    wrong_item: RX.wrongItem, missing: RX.missing, wrong_size: RX.wrongSize, too_small: RX.small, too_big: RX.big,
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

// Why the supplier needs a message for this ticket (a PROBLEMS key), or null.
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
  return (facts?.line_items || [])
    .filter((i) => i?.title && !/shipping protection|route protection|insurance/i.test(i.title))
    .map((i) => `${Number(i.qty) > 1 ? `${i.qty}x ` : ''}${i.title}${i.variant ? ` (${i.variant})` : ''}`)
    .join(', ');
}

// buildSupplierMessage -> { reason, problem, text } or null.
export function buildSupplierMessage({ ticket, facts, storeName = '', messages = [], now = Date.now(), photos = [], returnWindowDays = 30 }) {
  const reason = supplierNeeded({ ticket, facts, messages, now, returnWindowDays });
  if (!reason) return null;
  const p = PROBLEMS[reason];
  const order = facts?.order_number || ticket.order_number || '';
  const lines = [`Order ${order || '(no order number)'}${storeName ? ` · ${storeName}` : ''}`];
  const items = itemsLine(facts);
  if (items) lines.push(`Item: ${items}`);
  lines.push(`Problem: ${p.label}`);
  const quote = customerQuote(customerText(messages), reason);
  if (quote) lines.push(`Customer says: "${quote}"`);
  if (facts?.tracking?.number) lines.push(`Tracking: ${facts.tracking.number}`);
  if (reason === 'lost' && facts?.tracking?.shipped_at) lines.push(`Shipped: ${String(facts.tracking.shipped_at).slice(0, 10)}, no delivery since`);
  if (photos.length) lines.push(`Photos: ${photos.join(' ')}`);
  lines.push(`Please: ${p.please}.`);
  lines.push(p.zh);
  return { reason, problem: p.label, text: lines.join('\n') };
}

export const SUPPLIER_PROBLEMS = PROBLEMS;
