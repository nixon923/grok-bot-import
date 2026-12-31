// Review all in one line per email, without AI: what is wrong ("Broken zip, wants a refund") and
// what we answer ("Offered 30% back or return"). Both are read from the emails themselves, never
// from the plan or the category, so a reply that does something else than planned shows it.
// Everything that costs us (money, a replacement, a code) is always in the line. When no rule
// fits, the line is their or our own sentence.
import { askGist, bodyCore, ownWords, sentences } from './gist.js';

const cap = (text) => (text ? text.charAt(0).toUpperCase() + text.slice(1) : '');
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : text);
const plain = (text) => String(text || '').replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/https?:\/\/\S+/gi, (url) => (/track/i.test(url) ? ' tracking link. ' : ' link ')).replace(/\s+/g, ' ').trim();

// ---------- what they say ----------
const PART = '(zip(?:per)?|button|seam|strap|sole|heel|buckle|lining|stitching|handle|hood|pocket|sleeve|clasp)s?';
const BROKE = '(?:broke\\w*|ripped|torn|tore|came (?:off|apart|undone)|fell off|falling (?:off|apart)|split|stuck|not work\\w*|doesn\'t work|defective|faulty|damaged)';
const PROBLEM = [
  [/\b(?:opened|filed|started|submitted|disputed?)\b[^.?!]{0,40}\b(?:charge ?back|dispute|charge|claim)\b/i, 'Opened a chargeback'],
  [/\b(?:charge ?back|dispute (?:the|this|it|my)|(?:call|contact|ask|go to|through|with|tell) my (?:bank|credit card|card)|paypal (?:claim|dispute|case))\b/i, 'Threatens a chargeback'],
  [/\b(?:lawyer|attorney|small claims|legal action|trading standards|\bbbb\b|better business|police|report you)\b/i, 'Threatens legal action'],
  [/\b(?:didn't|did not|never|not) (?:place|make|order|authori[sz]e)\b[^.?!]{0,30}\b(?:order|this|purchase|charge)\b/i, 'Did not order this'],
  [/\b(?:label|tag)s? (?:says?|shows?|reads?|is|are|said)\b/i, 'Size tag looks wrong'],
  [/\b(?:wrong|incorrect|different) (?:size|sizes)\b(?! chart)/i, 'Got the wrong size'],
  [/\b(?:wrong|incorrect|different) colou?r\b/i, 'Got the wrong colour'],
  [/\b(?:wrong|incorrect|different) (?:item|items|product|order|one|shoes?|dress|jacket|coat|shirt|boots?|parcel|package)\b|\bnot what I ordered\b/i, 'Got the wrong item'],
  [new RegExp(`\\b${PART}\\b[^.?!]{0,60}\\b${BROKE}\\b`, 'i'), (m) => `Broken ${m[1].toLowerCase()}`],
  [new RegExp(`\\b${BROKE}\\b[^.?!]{0,30}\\b${PART}\\b`, 'i'), (m) => `Broken ${m[1].toLowerCase()}`],
  [/\b(?:damaged|broken|broke|torn|ripped|defect\w*|faulty|holes?|stain\w*|falling apart|fell apart|cracked)\b/i, 'Arrived damaged'],
  [/\b(?:says?|shows?|marked|showing|states?)\b[^.?!]{0,30}\bdelivered\b/i, 'Says delivered, not there'],
  [/\b(?:where|when|status|waiting|hasn't|haven't|not|still)\b[^.?!]{0,50}\b(?:my|the|any) refund\b|\brefund\b[^.?!]{0,30}\b(?:not (?:arrived|received|shown|come)|yet)\b/i, 'Where is my refund', true],
  [/\bcharged?\b[^.?!]{0,30}\b(?:twice|double)\b|\b(?:double|two) charges?\b/i, 'Charged twice'],
  [/\bcharged?\b[^.?!]{0,40}\b(?:more|extra|higher)\b|\bhigher amount\b/i, 'Charged more'],
  [/\b(?:missing|only (?:received|got|had))\b(?![^.?!]*\b(?:parcel|package|delivery)\b)/i, 'Item missing'],
  [/\b(?:I|I've|have|already|and)\s+(?:already |just )?(?:sent|shipped|returned|mailed|posted|dropped)\b[^.?!]{0,50}\b(?:back|yesterday|today|ups|usps|fedex|dhl|royal mail|post office|return)\b/i, 'Sent it back'],
  [/\bcustoms\b/i, 'Stuck at customs'],
  [/\btracking\b[^.?!]{0,50}\b(?:not|n't|no|hasn't|never|stuck|same)\b/i, 'Tracking not moving'],
  [/\btoo (?:small|tight|short|narrow)\b|\bruns? small\b/i, 'Too small'],
  [/\btoo (?:big|large|long|loose|wide)\b|\bruns? (?:big|large)\b/i, 'Too big'],
  [/\b(?:doesn't|does not|didn't|did not|don't|do not|not) fit\b/i, 'Does not fit'],
  [/\b(?:not as (?:described|pictured|shown|advertised)|nothing like|looks? (?:different|nothing)|poor quality|(?:bad|cheap|terrible|awful|low) (?:quality|material|fabric)|quality is|smells?)\b/i, 'Not as expected'],
  [/\bin transit\b|\btaking (?:so|too|very|way too) long\b|\bages ago\b|\b(?:weeks|days) late\b|\bover (?:a|two|three|\d+) (?:months?|weeks) ago\b/i, 'Order is late'],
  [/\b(?:never|not|hasn't|haven't|didn't|still)\b[^.?!]{0,30}\b(?:arriv\w+|receiv\w+|got(?:ten)?|come|came|waiting|here|delivered|shipped)\b/i, 'Not arrived yet'],
  [/\b(?:new|wrong|change|update|different|correct|moved|old)\b[^.?!]{0,30}\baddress\b/i, 'Change the address', true],
];
// The first that fits wins, so what would cost us most is named first.
const WANT = [
  [/\bcancel\w*\b/i, 'cancel the order'],
  [/\b(?:return|prepaid|shipping|free|a) labels?\b|\blabel (?:to|for)\b/i, 'a return label'],
  [/(\d{1,2})\s?%[^.?!]{0,40}\b(?:refund|back|off|discount)\b|\b(?:refund|discount)[^.?!]{0,20}?(\d{1,2})\s?%/i, (m) => `${m[1] || m[2]}% back`],
  [/\b(?:refund\w*|money back|reimburse\w*)\b/i, 'a refund'],
  [/\b(?:exchange|swap|another size|different size|bigger size|smaller size|size up|size down|next size)\b/i, 'another size'],
  [/\b(?:replacement|replace|send (?:me )?(?:a|the|another) (?:right|correct|small|medium|large|x+[sl]|new (?!tracking|link|label|email|address)\w+)|new one|resend)\b/i, 'a new one'],
  [/\b(?:return|send (?:it|them|this) back)\b/i, 'to return it'],
  [/\b(?:discount|coupon|promo) ?(?:code)?\b/i, 'a discount'],
];
const WHERE = /\b(?:where(?:'s| is| are)|when (?:will|is|does|can)|any (?:news|update)|status|track\w*|how long|ship(?:ped)? yet|eta)\b/i;
const NOT_WANTED = /\b(?:don't|do not|didn't|did not|not|no longer) (?:want|need|asking for|looking for|interested in|initiate|open|file|start|request)\b[^.,;!?]*/gi;
const YES = /^(?:yes|yep|yeah|ok(?:ay)?|sure|deal|agreed|perfect|great|sounds good|that works|i(?:'ll| will)? (?:accept|take|agree)|i would like (?:to accept|the first))\b/i;
const NO = /^(?:no\b|nope|i (?:don't|do not|can't|cannot) accept|not (?:good enough|acceptable))/i;
const OPTION = /\b(?:option|number|choice)\s*#?\s*([1-4]|one|two|three|first|second|third)\b|^\s*#?([1-4])[.)!]?\s*$/i;
const NUM = { one: 1, first: 1, two: 2, second: 2, three: 3, third: 3 };

const hasFile = (m) => Boolean(m.attachments_json && m.attachments_json !== '[]');

export function issueLine(messages, { subject = '' } = {}) {
  const inbound = messages.filter((m) => m.direction === 'in');
  const lastOut = messages.map((m) => m.direction).lastIndexOf('out');
  const open = messages.slice(lastOut + 1).filter((m) => m.direction === 'in');
  const pool = open.length ? open : inbound.slice(-1);
  const line = readIssue(pool);
  const files = pool.some(hasFile);
  if (line.sure) return line.text;
  // "Photo attached." or "Yes please": say what it is about from the emails before.
  const before = readIssue(inbound.filter((m) => !pool.includes(m)));
  if (line.answer) return before.sure ? `${line.answer} (${before.text.charAt(0).toLowerCase()}${before.text.slice(1)})` : line.answer;
  if (files && before.sure) return `${before.text}, sent photos`;
  const own = askGist(messages, { max: 60 });
  if (own && own !== 'Sent a photo') return clip(own, 90);
  return files ? 'Sent photos' : clip(plain(subject), 90) || 'New message';
}

function readIssue(list) {
  const text = list.map((m) => plain(bodyCore(m.translation_en || ownWords(m.body_text)))).filter(Boolean).join('. ').replace(NOT_WANTED, ' ');
  if (!text) return { text: '', sure: false };
  const hit = PROBLEM.map(([rx, label, alone]) => { const m = text.match(rx); return m ? { label: typeof label === 'function' ? label(m) : label, alone } : null; }).find(Boolean);
  const pick = text.match(OPTION);
  if (pick) { const n = String(pick[1] || pick[2]).toLowerCase(); return { text: '', sure: false, answer: `Picked option ${NUM[n] || n}` }; }
  if (hit?.alone) return { text: hit.label, sure: true };
  const want = WANT.map(([rx, label]) => { const m = text.match(rx); return m ? (typeof label === 'function' ? label(m) : label) : null; }).find(Boolean);
  if (!hit && !want) {
    if (YES.test(text)) return { text: '', sure: false, answer: 'Said yes' };
    if (NO.test(text)) return { text: '', sure: false, answer: 'Said no' };
    return WHERE.test(text) && /\b(?:order|parcel|package|item|it|delivery|track\w*|ship\w*|jacket|dress|coat|shoes|boots|sweater|shirt)\b/i.test(text) ? { text: 'Where is my order', sure: true } : { text: '', sure: false };
  }
  if (!hit) return { text: want === 'cancel the order' ? 'Cancel the order' : `Wants ${want}`, sure: true };
  return { text: want && want !== 'cancel the order' ? `${hit.label}, wants ${want}` : want ? `${hit.label}, wants to cancel` : hit.label, sure: true };
}

// ---------- what we answer ----------
const NO_CAN = /\b(?:can't|cannot|can not|unable|not able|don't|do not|won't|no need|without (?:having|needing)|isn't possible|not possible)\b/i;
const LATER = /\b(?:once|when|after|as soon as)\b[^.]{0,60}\b(?:receiv\w*|arriv\w*|it back|check it in|resolved|cleared)\b|\bof receiv\w+|\boriginal shipping\b|\bnon-?refundable\b|\bisn't refundable\b/i;
const DONE = /\b(?:already (?:been )?refunded|refund(?: of [^.]{1,20})? (?:was|has been) (?:issued|sent|processed|made)|(?:was|been) refunded)\b/i;
const MONEY = /(?:C\$|A\$|[$£€])\s?\d[\d,]*(?:\.\d{1,2})?/g;

const REFUSAL = new Set(['on hold until the chargeback is over', 'already shipped, too late', 'no free label', 'too late to return', 'already refunded', 'order cancelled']);
const ALONE = { 'a new one': 'sending a new one', return: 'return it for a refund' };

export function answerLine(body, { agent = '' } = {}) {
  const list = sentences(bodyCore(body, { agent })).map(plain);
  const all = list.join(' ');
  const offers = [];
  const notes = [];
  const add = (into, text) => { if (!into.includes(text)) into.push(text); };

  for (const s of list) {
    const off = [...s.matchAll(/(\d{1,2})\s?%\s?(?:off|discount)\b/gi)].map((m) => `${m[1]}%`);
    const code = s.match(/\bcode:?\s+"?([A-Z][A-Z0-9]{3,})\b/)?.[1];
    if (code) add(notes, `code ${code}`);
    else if (off.length) add(notes, `${off[0]} off`);
    if (DONE.test(s)) { add(notes, 'already refunded'); continue; }
    const back = /\b(?:refund\w*|back|keep|reimburse\w*)\b/i.test(s);
    // "We can't send a label, but you can return it": the refusal and the offer are two clauses.
    for (const c of s.split(/[,;]\s+|\s+[—–-]\s+|\s+(?=(?:but|however|instead|so you)\b)/i)) {
      if (NO_CAN.test(c)) continue;
      if (/\bstore credit\b|\bvoucher\b|\bgift card\b/i.test(c)) add(offers, 'store credit');
      if (back) for (const m of c.matchAll(/(\d{1,3})\s?%/g)) if (!off.includes(`${m[1]}%`)) add(offers, `${m[1]}% back`);
      if (/\b(?:replacement|new one|resend\w*|re-?ship\w*|send(?:ing)? (?:you |out )*(?:a|the|another) (?:free |new )*(?:new|correct|right|replacement)|(?:right|correct) (?:size|one|item) is being)\b/i.test(c) && !/\breplacement once\b/i.test(c)) add(offers, 'a new one');
      if (/\b(?:exchange|swap|new order (?:for the (?:correct|right)|in your size)|another size|different size)\b/i.test(c)) add(offers, 'exchange');
      if (/\b(?:return(?:ing)? (?:it|them|the|this|your|or)|like to return|send (?:it|them|the \w+) (?:back|to)|ship (?:it |them )?to|post it|returns?,? (?:address|to:))\b|\ba (?:full )?return\b/i.test(c) && !/\b(?:start|begin|policy|label|returned to|isn't|your return (?:has )?arriv\w+)\b/i.test(c)) add(offers, 'return');
      if (!LATER.test(s) && !/\breturn/i.test(c) && !/\d\s?%/.test(s) && !/\b(?:if|you|you'd|would) (?:like|want|asked for|prefer)\b[^.]{0,20}\brefund/i.test(c)) {
        if (/\bfull refund\b/i.test(c)) add(offers, 'full refund');
        else if (/\brefund(?:ed|ing)? (?:you|your (?:order|payment)|the (?:full|order)|in full)\b|\bmoney back\b|\b(?:or|get|have|choose|prefer)(?: \d[.)])? (?:a |your )?refund\b/i.test(c)) add(offers, 'refund');
      }
    }
  }
  // Any other amount we name next to money going back.
  for (const s of list) {
    if (!/\b(?:refund\w*|back|credit|reimburse\w*|compensat\w*)\b/i.test(s) || LATER.test(s) || DONE.test(s)) continue;
    const amounts = s.match(MONEY) || [];
    if (amounts.length && !/\d\s?%/.test(s)) amounts.slice(0, 2).forEach((a) => add(offers, `${a} back`));
  }

  const note = (rx, text, unless) => { if (rx.test(all) && !(unless && unless.test(all))) add(notes, text); };
  note(/\b(?:open|active) (?:payment )?(?:dispute|chargeback)\b/i, 'on hold until the chargeback is over');
  note(/\balready (?:been )?(?:processed and )?shipped\b[^.]*\b(?:cancel|modif|change)|\b(?:cancel|change)[^.]*\balready (?:been )?shipped\b/i, 'already shipped, too late');
  note(/\b(?:can't|cannot|unable|not able|don't)\b[^.]{0,60}\b(?:prepaid|return|shipping)[\w\s]{0,18}labels?\b/i, 'no free label');
  note(/\boutside (?:of )?(?:this|our|the)\b[^.]{0,30}\b(?:time ?frame|window|period|policy)\b|\bdays of delivery\b[^.]*\b(?:unfortunately|not able|unable)\b|\bnot able to accept a return\b/i, 'too late to return');
  note(/\b(?:order (?:is|has been|was)|it was|we(?:'ve| have)|now) cancel+ed\b/i, 'order cancelled');
  note(/\bwe(?:'re| are) cancel+ing\b/i, 'cancelling the order');
  note(/\ball cleared\b|\byour order\b[^.]{0,20}\bis confirmed\b/i, 'order confirmed');
  note(/\b(?:to stop (?:it|the order|before)|stop (?:the|your) order)\b/i, 'stopping the order', /cancel+ed your order/i);
  note(/\bbeing (?:prepared|processed|packed)\b|\bstill (?:being )?process\w*|\b(?:hasn't|has not|not yet|not) (?:been )?shipped\b/i, 'not shipped yet');
  note(/\b(?:was|been|as|shows?|marked(?: as)?|is) delivered\b/i, 'says it was delivered', /\bnot able to accept a return\b/i);
  note(/\bcustoms\b/i, 'explained the customs hold');
  note(/\b(?:pick ?up|collect)\b[^.]{0,40}\b(?:at|from|local|cent(?:er|re)|office)\b|\b(?:unable|couldn't)\b[^.]{0,12}\bdeliver|\blocal depot\b/i, 'pick up at the carrier');
  if (!offers.length && !/\b(?:open|active) (?:payment )?(?:dispute|chargeback)\b/i.test(all) && LATER.test(all) && /\brefund\b/i.test(all)) add(notes, 'refund once it is back');
  if (!offers.includes('a new one') && !notes.includes('not shipped yet') && !/\bshar(?:ing|ed) (?:your|the)\b[^.]*\btracking\b/i.test(all) && list.some((s) => /\btrack/i.test(s) && /\blink\b|\d{6}/i.test(s))) add(notes, 'sent tracking link');
  note(/\b(?:send|reply|share|attach|provide|have)\b[^.?]{0,70}\b(?:photos?|pictures?|images?)\b/i, 'asked for photos');
  note(/\b(?:provide|reply with|share|send|what is|confirm|have)\b[^.?]{0,30}\border number\b/i, 'asked for the order number');
  note(/\bwhich order\b[^.]*\?/i, 'asked which order');
  note(/\bdid you place\b/i, 'asked if they placed it');
  note(/\b(?:provide|send|share|confirm|reply with)\b[^.?]{0,40}\b(?:new|correct|full|right)[^.?]{0,20}\baddress\b/i, 'asked for the address');
  note(/\bwhy you(?:'d| would)? (?:like|want)/i, 'asked why');
  note(/\b(?:conver\w+|exchange rate|own rate)\b[^.]*\b(?:currency|bank|rate|local)\b|\bcharged in [A-Z]{3}\b/i, 'explained the exchange rate');
  note(/\binternational siz\w+|\binternational size\b/i, 'explained the size tag');
  note(/\bbased in\b[^.]*|\bwarehouse in china\b/i, 'explained where we ship from', /\b(?:refund|replacement|track)/i);
  const hours = all.match(/\b(?:I'll|we'll|I will|we will)\b[^.]{0,60}\bwithin (?:the next )?(\d+(?:\s?[-–]\s?\d+)? (?:business )?(?:hours?|days?))\b/i)?.[1];
  if (hours && !offers.length) add(notes, `update within ${hours.replace(/ /g, ' ')}`);
  if (!offers.length && !notes.length && /\b(?:looking into|look into|checking (?:this|with)|get back to you|come back to you)\b/i.test(all)) add(notes, 'only says we are looking into it');

  // A code costs money too, so it is never the note that gets dropped.
  const codes = notes.filter((n) => /^code |% off$/.test(n));
  const other = notes.filter((n) => !codes.includes(n) && !(offers.length && n === 'explained where we ship from'));
  const refusal = other.find((n) => REFUSAL.has(n));
  const rest = other.filter((n) => n !== refusal);
  let give = '';
  if (offers.length > 1) give = `offered ${offers.slice(0, -1).join(', ')} or ${offers.at(-1)}`;
  else if (offers.length) give = ALONE[offers[0]] || offers[0];
  const line = [refusal, give, ...rest.slice(0, refusal || give ? 1 : 2), ...codes].filter(Boolean).join(' · ');
  if (line) return cap(line);
  const news = list.find((s) => s.length > 12 && !/\b(?:sorry|apolog\w+|thank|appreciate|understand)\b/i.test(s)) || list[0] || '';
  return clip(news, 110);
}
