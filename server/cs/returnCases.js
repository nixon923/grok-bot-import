// Returns & supplier claims (R116). Pure module: no Node imports, so the desk UI
// imports it too (src/cs/ReturnsPage.jsx) and both sides build the same messages.
//
// The supplier's policy, in short:
//   - Their mistake (damaged, wrong item, missing, lost parcel): they reship or refund, fast.
//     They need proof, so every case below lists the photos to collect.
//   - Customer's choice (size, style, changed mind, wrong address): they refund the product
//     cost only if the item is shipped back to their warehouse in China, at the customer's
//     cost (shipping + Chinese customs). They suggest a discount so the customer keeps it.
//
// We never ask a customer to post a parcel to China. So for "customer's choice" cases the
// money we give up is the product cost the supplier would have refunded. moneyOptions()
// shows that number next to the keep-it offers, so the choice is obvious.
//
// Nothing here sends, refunds or calls Shopify. It writes text for a person to copy.

export const GROUPS = [
  { key: 'supplier', title: 'Supplier\u2019s mistake', sub: 'Supplier pays. Reship or refund.', tone: 'green' },
  { key: 'customer', title: 'Customer\u2019s choice', sub: 'You pay. Offer a discount to keep it.', tone: 'amber' },
];

// Evidence the supplier asks for. Keys are reused across cases so the checklist stays short.
export const EVIDENCE = {
  order: { label: 'Order number', hint: 'From Shopify, e.g. #1234' },
  photo_whole: { label: 'Photo of the whole item', hint: 'Laid flat, good light' },
  photo_close: { label: 'Close-up of the problem', hint: 'The tear, stain, break or fault' },
  photo_label: { label: 'Photo of the size / brand label', hint: 'Inside the collar or waist' },
  photo_parcel: { label: 'Photo of the parcel and shipping label', hint: 'Outside of the bag or box' },
  photo_all: { label: 'Photo of everything that came', hint: 'All items and the bag, side by side' },
  photo_tape: { label: 'Item measured with a tape', hint: 'Chest or waist and length, in cm' },
  video: { label: 'Unboxing video (if they have one)', hint: 'Strongest proof for missing items' },
  tracking: { label: 'Tracking number', hint: 'From the Shopify fulfilment' },
  last_scan: { label: 'Last tracking update and date', hint: 'Copy it from 17track' },
  ordered: { label: 'What they ordered (item, size, colour)', hint: 'From the Shopify order' },
};

// Chinese lines are short and literal so the supplier reads them at a glance.
export const CASES = [
  {
    key: 'damaged', group: 'supplier', icon: 'alert', label: 'Arrived damaged',
    plain: 'Torn, broken, stained or crushed when it arrived.',
    evidence: ['order', 'photo_close', 'photo_whole', 'photo_parcel'],
    issue: 'Item arrived damaged', zh: '商品到货损坏',
    ask: 'reship', customerAsk: 'a close-up photo of the damage, a photo of the whole item and a photo of the parcel it came in',
    next: ['Ask the customer for the photos.', 'Send the supplier message with the photos.', 'Supplier reships (or refunds you). Tell the customer a new one is on the way.'],
  },
  {
    key: 'wrong_item', group: 'supplier', icon: 'box', label: 'Wrong item sent',
    plain: 'A different product, colour or style than they ordered.',
    evidence: ['order', 'ordered', 'photo_whole', 'photo_label', 'photo_parcel'],
    issue: 'Wrong item shipped', zh: '发错货',
    ask: 'reship', customerAsk: 'a photo of the item you received, a photo of its label and a photo of the shipping label on the parcel',
    next: ['Ask the customer for the photos.', 'Send the supplier message.', 'Supplier sends the right item. The customer can keep the wrong one (it costs more to ship back).'],
  },
  {
    key: 'wrong_size_sent', group: 'supplier', icon: 'tag', label: 'Wrong size sent',
    plain: 'The label shows a different size than they ordered.',
    evidence: ['order', 'ordered', 'photo_label', 'photo_tape'],
    issue: 'Wrong size shipped (label does not match the order)', zh: '尺码发错',
    ask: 'reship', customerAsk: 'a photo of the size label and a photo of the item laid flat with a tape measure across the chest (or waist) and the length',
    next: ['Ask for a label photo and a tape-measure photo.', 'If the label matches the order, it is not the supplier\u2019s mistake: pick \u201cDoesn\u2019t fit\u201d.', 'If it does not match, send the supplier message. They reship the right size.'],
  },
  {
    key: 'missing', group: 'supplier', icon: 'box', label: 'Item missing',
    plain: 'The parcel came, but something is not in it.',
    evidence: ['order', 'ordered', 'photo_all', 'photo_parcel', 'video'],
    issue: 'Item missing from the parcel', zh: '少发/漏发商品',
    ask: 'reship', customerAsk: 'a photo of everything that arrived laid out together, and a photo of the parcel with its shipping label (an unboxing video helps if you have one)',
    next: ['Ask for the photos.', 'Send the supplier message. Ask them for their packing photo or parcel weight.', 'Supplier sends the missing item.'],
  },
  {
    key: 'faulty', group: 'supplier', icon: 'alert', label: 'Faulty / poor quality',
    plain: 'Broken zip, loose stitching, peeling, fault after first wear.',
    evidence: ['order', 'photo_close', 'photo_whole', 'photo_label'],
    issue: 'Quality problem', zh: '质量问题',
    ask: 'reship', customerAsk: 'a close-up photo of the fault, a photo of the whole item and a photo of the label',
    next: ['Ask for the photos.', 'Send the supplier message.', 'Supplier reships or refunds you. Offer the customer a replacement, or 30% to keep it.'],
  },
  {
    key: 'lost', group: 'supplier', icon: 'truck', label: 'Lost parcel',
    plain: 'No tracking update for 21+ days, or never arrived.',
    evidence: ['order', 'tracking', 'last_scan'],
    issue: 'Parcel lost in transit', zh: '包裹丢失',
    ask: 'reship', customerAsk: '',
    next: ['Check tracking on 17track first.', 'Send the supplier message. Ask them to open a claim with the carrier.', 'Supplier reships for free. Tell the customer a new one is on the way.'],
  },
  {
    key: 'too_small_big', group: 'customer', icon: 'tag', label: 'Doesn\u2019t fit',
    plain: 'They picked the size and it is too small or too big.',
    evidence: ['order', 'photo_label'],
    issue: 'Customer chose the wrong size', zh: '',
    customerAsk: 'a photo of the size label (so we can check we sent the size you ordered)',
    next: ['Ask for a photo of the size label. If it does not match the order, switch to \u201cWrong size sent\u201d (supplier pays).', 'If it matches: offer 30% back to keep it.', 'Still unhappy: 50% back, or return at their own cost, or order the right size.'],
  },
  {
    key: 'changed_mind', group: 'customer', icon: 'return', label: 'Changed mind',
    plain: 'Do not like the style or colour, or no longer want it.',
    evidence: ['order'],
    issue: 'Customer changed their mind', zh: '',
    customerAsk: '',
    next: ['Offer 30% back to keep it.', 'Still unhappy: 50% back to keep it.', 'Last: return at their own cost within the return window.'],
  },
  {
    key: 'not_like_photos', group: 'customer', icon: 'image', label: 'Not like the photos',
    plain: 'Colour or fit looks different from the listing.',
    evidence: ['order', 'photo_whole'],
    issue: 'Customer says it looks different from the listing', zh: '',
    customerAsk: 'a photo of the item in daylight, so we can check it against the listing',
    next: ['Ask for a daylight photo. If it is clearly a different product, switch to \u201cWrong item sent\u201d.', 'Otherwise offer 30% back to keep it.', 'Fix the listing photo or text so it does not happen again.'],
  },
  {
    key: 'wrong_address', group: 'customer', icon: 'truck', label: 'Wrong address',
    plain: 'They typed the address wrong.',
    evidence: ['order', 'tracking'],
    issue: 'Customer gave a wrong address', zh: '地址错误',
    customerAsk: 'the full correct address',
    next: ['Not shipped yet: send the supplier the new address now (free).', 'Shipped: ask the carrier to redirect, or wait for it to come back.', 'Returned to sender: reship at the customer\u2019s cost, or refund minus shipping.'],
  },
];

export const CASE_BY_KEY = Object.fromEntries(CASES.map((c) => [c.key, c]));

// Ticket intent (server/cs/policy.js) -> the case to open first.
export const CASE_FOR_INTENT = {
  DEFECT: 'damaged', WRONG_ITEM: 'wrong_item', MISSING_ITEM: 'missing', SIZE_LABEL: 'wrong_size_sent',
  NAD: 'not_like_photos', SIZE: 'too_small_big', RETURN_COM: 'changed_mind', MODIFY: 'wrong_address',
  DELAY: 'lost', WISMO: 'lost',
};

export function caseForIntent(intent) {
  return CASE_FOR_INTENT[String(intent || '').toUpperCase()] || null;
}

const ASK_TEXT = {
  reship: { en: 'Reship, or refund the product cost.', zh: '请重新发货或退款，谢谢！' },
};

function clean(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function orderLabel(order) {
  const o = clean(order);
  if (!o) return '';
  return o.startsWith('#') ? o : `#${o}`;
}

// The WhatsApp message for the supplier. English with one short Chinese line.
// Never includes the customer's name, email, phone or address (only the corrected
// address, when the case is a wrong address and the person typed it in).
// input: { caseKey, store, order, items, tracking, lastScan, notes, photos[], address, shipped }
export function supplierMessage(input = {}) {
  const c = CASE_BY_KEY[input.caseKey];
  if (!c) return null;
  if (c.group === 'customer' && c.key !== 'wrong_address') return null;
  const lines = [];
  const head = c.zh ? `【${c.zh}】` : '';
  lines.push(`${head}${c.issue}`.trim());
  if (clean(input.store)) lines.push(`Store: ${clean(input.store)}`);
  lines.push(`Order: ${orderLabel(input.order) || '(add order number)'}`);
  if (clean(input.items)) lines.push(`Item: ${clean(input.items)}`);
  if (clean(input.tracking)) lines.push(`Tracking: ${clean(input.tracking)}`);
  if (c.key === 'lost' && clean(input.lastScan)) lines.push(`Last update: ${clean(input.lastScan)}`);
  if (c.key === 'wrong_address') {
    lines.push(input.shipped ? 'Status: already shipped' : 'Status: NOT shipped yet - URGENT');
    if (clean(input.address)) lines.push(`Correct address: ${clean(input.address)}`);
    lines.push(input.shipped ? 'Please: ask the carrier to redirect the parcel.' : 'Please: update the address before it ships. 请在发货前修改地址，谢谢！');
  } else {
    if (clean(input.notes)) lines.push(`Details: ${clean(input.notes)}`);
    const photos = (input.photos || []).map(clean).filter(Boolean);
    if (photos.length) {
      lines.push(`Photos (${photos.length}):`);
      for (const p of photos) lines.push(p);
    } else if (c.key !== 'lost') {
      lines.push('Photos: attached below');
    }
    const ask = ASK_TEXT[c.ask] || ASK_TEXT.reship;
    lines.push(`Please: ${ask.en}`);
    lines.push(ask.zh);
  }
  return lines.join('\n');
}

// What to write to the customer to get the proof. Short, kind, no promises.
export function evidenceRequest(input = {}) {
  const c = CASE_BY_KEY[input.caseKey];
  if (!c || !c.customerAsk) return null;
  const name = clean(input.firstName) || 'there';
  const order = orderLabel(input.order);
  const sorry = c.group === 'supplier' ? 'I\u2019m so sorry about this.' : 'Thanks for letting us know.';
  const fix = c.group === 'supplier' ? 'Once I have them I\u2019ll sort this out for you right away.' : 'Once I have it I\u2019ll find the best option for you.';
  return [
    `Hi ${name},`,
    '',
    `${sorry} So I can fix it quickly${order ? ` (order ${order})` : ''}, could you reply with ${c.customerAsk}?`,
    '',
    fix,
  ].join('\n');
}

// One-off message to agree the claim rules with the supplier (send once, keep the answer).
export function supplierSetupMessage(store = '') {
  return [
    `Hi! Quick question about claims${clean(store) ? ` for ${clean(store)}` : ''}, so I send you exactly what you need:`,
    '',
    '1. Damaged / wrong / missing item: what proof do you need? (photos, video, parcel weight?)',
    '2. How many days after delivery can I still claim?',
    '3. Do you reship, or refund the product cost? How fast?',
    '4. Lost parcel: after how many days without tracking do you reship?',
    '5. Can I send claims together once a week in one message?',
    '6. Wrong size sent: is a photo of the size label enough?',
    '',
    '请问售后索赔需要哪些证据？谢谢！',
  ].join('\n');
}

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

// Rough cost for a customer to post a small parcel to China, plus Chinese customs.
export const CHINA_RETURN_COST = { USD: 35, GBP: 28, EUR: 30, CAD: 45 };
export const PROCESSING = { pct: 0.029, flat: 0.3 };
const SYMBOL = { USD: '$', GBP: '£', EUR: '€', CAD: 'C$', AUD: 'A$' };

// moneyOptions({ caseKey, price, cogs, currency, ladder:[30,50] }) -> rows of
// { key, label, give, keep, you_net, note, best }.
//   give     what goes back to the customer
//   you_net  what this order leaves you after product cost and card fees (ads not counted)
// Processing fees are not returned by Shopify on a refund, so they are always a cost.
export function moneyOptions({ caseKey, price, cogs, currency = 'USD', ladder = [30, 50] } = {}) {
  const c = CASE_BY_KEY[caseKey];
  const p = Number(price);
  const k = Number(cogs);
  if (!c || !(p > 0)) return null;
  const cost = k >= 0 && Number.isFinite(k) ? k : 0;
  const fees = round2(p * PROCESSING.pct + PROCESSING.flat);
  const sale = round2(p - cost - fees);
  const rows = [];
  if (c.group === 'supplier') {
    rows.push({ key: 'reship', label: 'Supplier reships', give: 0, you_net: sale, note: 'Customer gets a new one. The supplier pays for it.' });
    rows.push({ key: 'refund_claim', label: 'Refund customer, supplier refunds you', give: round2(p), you_net: round2(-fees), note: 'You only lose the card fee.' });
    rows.push({ key: 'refund_no_claim', label: 'Refund without a claim', give: round2(p), you_net: round2(-cost - fees), note: 'What you lose if you skip the supplier message.' });
  } else {
    for (const pct of ladder) {
      const give = round2(p * pct / 100);
      rows.push({ key: `keep_${pct}`, label: `Keep it, ${pct}% back`, give, you_net: round2(sale - give), note: pct === ladder[0] ? 'Offer this first. Most say yes.' : 'If they push back.' });
    }
    rows.push({ key: 'return_us', label: 'Return to you, full refund', give: round2(p), you_net: round2(-cost - fees), note: 'They pay postage. The item is rarely resold.' });
    const china = CHINA_RETURN_COST[String(currency).toUpperCase()] ?? CHINA_RETURN_COST.USD;
    rows.push({ key: 'return_china', label: 'Return to China (supplier\u2019s way)', give: round2(p), you_net: round2(-fees), note: `Customer pays about ${SYMBOL[String(currency).toUpperCase()] || ''}${china} to post it. Not worth it for them: expect a chargeback instead.`, customer_pays: china });
  }
  const pick = c.group === 'supplier' ? 'reship' : `keep_${ladder[0]}`;
  for (const r of rows) r.best = r.key === pick;
  // The supplier refund you give up by not sending it to China.
  const missed = c.group === 'customer' ? round2(cost) : 0;
  return { currency, price: round2(p), cogs: round2(cost), fees, rows, missed };
}
