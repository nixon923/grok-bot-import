// R120: an email in one breath, without AI. The bulk review shows the customer's own words and
// our own words, never a summary: whole sentences are picked, not rewritten. The rule that makes
// it safe to send from: a sentence that promises something (money, a percentage, a replacement,
// a cancel, a deadline, a code) is always shown. What is left out is only counted.
import { cleanEmailText, decodeEntities } from './cleanText.js';
import { stripQuoted } from './prompts.js';

const GREETING = /^(?:hi|hello|hey|dear|good (?:morning|afternoon|evening)|greetings|to whom it may concern|guten (?:tag|morgen)|hallo|bonjour|hola|ciao|buongiorno|salut)\b(?:[ ,]+[\p{L}'’.&-]+){0,3}\s*[,.!:]*\s*$/iu;
const CLOSING = /^(?:(?:kind(?:est)?|warm(?:est)?|best|many)\s+(?:regards|wishes|thanks)|regards|sincerely|yours (?:sincerely|truly|faithfully)|with (?:care|kind regards|warm regards|best wishes)|thanks|thank you|many thanks|cheers|best|all the best|take care|mit freundlichen gr[uü](?:ß|ss)en|cordialement|sent from my .*)[,.!]*\s*$/i;

// Text as it was written now: no quoted mail, no HTML, no style sheet left-overs.
export function ownWords(text) {
  return decodeEntities(stripQuoted(cleanEmailText(text || '')))
    .replace(/#yiv\d+[^\n]*/gi, '')
    .replace(/^\s*(?:sent from (?:my |yahoo|outlook|aol)|get outlook for)[^\n]*$/gim, '')
    .replace(/\n{3,}/g, '\n\n').trim();
}

// The middle of an email: no greeting, no sign-off.
export function bodyCore(body, { agent = '' } = {}) {
  const lines = String(body || '').replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && (!lines[0].trim() || GREETING.test(lines[0].trim()))) lines.shift();
  const from = Math.max(0, lines.length - 8);
  let cut = lines.length;
  for (let i = from; i < lines.length; i += 1) {
    const line = lines[i].replace(/[*_]/g, '').trim();
    if (CLOSING.test(line) || (agent && line.length < 60 && line.toLowerCase().startsWith(agent.toLowerCase()))) { cut = i; break; }
  }
  // "Clara" above "Adler House Customer Support": both are the signature.
  const team = lines.findIndex((l, i) => i >= from && i > 0 && l.trim().length < 70 && !/[?!]/.test(l) && /customer (?:support|care|service)|support team/i.test(l) && !/[.]\s*$/.test(l.trim()));
  if (team > 0 && team < cut) {
    cut = team;
    let i = team - 1;
    while (i > 0 && !lines[i].trim()) i -= 1;
    if (/^[\p{L}'’-]+(?: [\p{L}'’-]+)?,?$/u.test(lines[i].trim())) cut = i;
  }
  // A name alone on the last line is a signature too.
  let end = cut - 1;
  while (end > 0 && !lines[end].trim()) end -= 1;
  if (end > 0 && /^[*_]*\p{Lu}[\p{L}'’-]+(?: \p{Lu}[\p{L}'’.-]*)?[*_]*$/u.test(lines[end].trim())) cut = end;
  const out = lines.slice(0, cut).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return out || String(body || '').trim();
}

export function sentences(text) {
  const out = [];
  // Mail apps break long lines: "a status of my\norder" is one sentence.
  const lines = [];
  for (const raw of String(text || '').replace(/\*\*/g, '').split('\n')) {
    const last = lines[lines.length - 1];
    if (last?.trim() && raw.trim() && !/[.!?:;]["')]?\s*$/.test(last) && (/^\s*\p{Ll}/u.test(raw) || (last.length >= 60 && !/^\s*(?:\d+[.)]|[-•*])\s/.test(raw)))) lines[lines.length - 1] = `${last.trimEnd()} ${raw.trim()}`;
    else lines.push(raw);
  }
  for (const raw of lines) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line) continue;
    // "1. Keep it" and "Dec. 22" are not two sentences.
    const parts = line.split(/(?<!\b(?:Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec|No|no|Nr|Mr|Mrs|Ms|Dr|St|approx|e\.g|i\.e)\.)(?<=[^\s\d][.!?]["')]?|\d{2,}[.!?])\s+(?=["'(]?[\p{Lu}\d£$€])/u);
    out.push(...parts.map((p) => p.trim()).filter(Boolean));
  }
  return out;
}

const AMOUNT = /[$£€]\s?\d|\d\s?(?:€|£|usd|gbp|eur|dollars?|pounds?)\b|\d\s?%/i;
const PROMISE = /\b(?:refund(?:ed|ing)?|money back|reimburse\w*|compensat\w*|replac(?:e|ed|ement|ing)\b|re-?ship\w*|re-?send\w*|send (?:you|out) (?:a|the|another|your) (?:new|correct|right|replacement)|new one|free of charge|at no (?:extra )?cost|cancel(?:led|ed|ling|lation)?|store credit|voucher|discount|prepaid|we(?:'ll| will) (?:cover|pay)|guarantee\w*|keep (?:it|the|them|your))\b/i;
const CODE = /\bcode\b|\b[A-Z]{4,}\d{1,3}[A-Z]*\b/;
const DEADLINE = /\b(?:within|in the next|by|in)\s+(?:the next\s+)?(?:\d+|one|two|three|a few|24|48)[\s-]*(?:to|-|–)?\s*\d*\s*(?:business |working )?(?:hours?|days?|weeks?)\b/i;
const OATH = /\b(?:I|we)(?:'ll|’ll| will)\b[^.!?]*\b(?:open|file|start|send|make|issue|process|arrange|ship|claim|pay|cover|credit|give|email|exchange)\b/i;
const BY_DATE = /\b(?:by|before|until|no later than)\s+(?:the\s+)?(?:\d{1,2}(?:st|nd|rd|th)?\b|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\.? \d|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|end of)/i;
const REQUEST = /\?$|\b(?:please (?:send|reply|share|let us know|confirm|check|tell|give|attach|return|post|ship)|could you|can you|would you|we(?:'d| would)? need|send (?:us|me) (?:a |some |your )?(?:photo|picture|clear))/i;
const NEWS = /\b(?:delivered|on its way|in transit|shipped|dispatched|preparing|packed|getting (?:it )?ready|left|arriv\w+|customs|tracking|latest (?:scan|update)|estimated|expected|out for delivery|return(?:s|ed)? (?:address|window|to)|outside|not able|unable|can(?:'|no)t|unfortunately)\b/i;
const WARM = /\b(?:sorry|apolog\w+|thank(?:s| you)|understand|appreciate|frustrat\w+|hope|happy to help|here (?:to help|for you)|let (?:us|me) know|reach out|feel free|any (?:other )?questions|patience|we(?:'re| are) here|looking forward)\b/i;

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : text);

// replyGist -> { parts: [{ text, promise }], left: sentences not shown }
// Links are read as their site name; the full link is in the reply.
const plainLinks = (text) => text.replace(/https?:\/\/[^\s)]+/g, (url) => `${url.replace(/^https?:\/\/(?:www\.)?/, '').split('/')[0]}${url.match(/[.,;!?]+$/)?.[0] || ''}`);

// "I understand you would like a refund" repeats their wish; it gives nothing.
const HEARD = /^(?:(?:I|we)(?:'m|’m| am|'re|’re| are)? (?:\w+ )?(?:understand|hear|sorry|see)|thank|sorry)\b/i;
const GIVES = /\b(?:I|we)(?:'ll|’ll|'ve|’ve| will| can| have| are able)\b/i;
const OPTION = /^\d[.)]\s/; // "1. Keep it": every choice we give is on the page
const promises = (text) => OPTION.test(text) || AMOUNT.test(text) || CODE.test(text) || OATH.test(text) || ((PROMISE.test(text) || DEADLINE.test(text) || BY_DATE.test(text)) && (!HEARD.test(text) || GIVES.test(text)));

// Left out: sympathy first, then what does not fit.
export function replyGist(body, { agent = '', max = 320 } = {}) {
  const list = sentences(bodyCore(body, { agent }));
  const scored = list.map((text, i) => {
    const promise = promises(text);
    let score = 0;
    if (REQUEST.test(text)) score += 3;
    if (NEWS.test(text)) score += 2;
    if (WARM.test(text)) score -= 3;
    if (text.length < 18) score -= 1;
    return { text, i, promise, score };
  });
  // Short replies are shown whole.
  const short = list.join(' ').length <= max;
  const keep = new Set(scored.filter((s) => s.promise || short).map((s) => s.i));
  let used = scored.filter((s) => s.promise).reduce((n, s) => n + s.text.length, 0);
  for (const s of [...scored].sort((a, b) => b.score - a.score || a.i - b.i)) {
    if (keep.has(s.i)) continue;
    if (keep.size && (used >= max || s.score < 0 || used + s.text.length > max * 1.25)) continue;
    keep.add(s.i);
    used += s.text.length;
  }
  return {
    // A promise is never cut short; plain news may be.
    parts: scored.filter((s) => keep.has(s.i)).map((s) => ({ text: plainLinks(s.promise ? s.text : clip(s.text, max)), promise: s.promise })),
    left: scored.length - keep.size,
  };
}

const WANT = /\b(?:refund|money back|return|exchange|replace\w*|cancel\w*|swap|label|where (?:is|are)|when will|not (?:received|arrived)|(?:never|hasn'?t|haven'?t|didn'?t|still) (?:been |been\s)?(?:received?|arrived?|got|come|waiting|shown)|wrong|brok(?:e|en)|damaged|torn|ripped|defect\w*|faulty|hole|stain\w*|smells?|too (?:small|big|large|tight|long|short)|doesn'?t fit|does not fit|missing|tracking|address|size|colou?r|quality|not as described|change)\b/i;
const THREAT = /\b(?:charge ?back|dispute|my bank|paypal|lawyer|attorney|legal|small claims|scam|fraud|trading standards|bbb|report you)\b/i;

// The customer's own key words from what we have not answered yet.
const THANKS = /^(?:thank(?:s| you)|many thanks|cheers|ok(?:ay)?|great|perfect)\b/i;
export function askGist(messages, { max = 190, again = false } = {}) {
  const lastOut = messages.map((m) => m.direction).lastIndexOf('out');
  const open = messages.slice(lastOut + 1).filter((m) => m.direction === 'in');
  const pool = open.length ? open : messages.filter((m) => m.direction === 'in').slice(-1);
  const list = pool.slice(-4).flatMap((m) => sentences(bodyCore(m.translation_en || ownWords(m.body_text))))
    .filter((text) => /\p{L}{2}/u.test(text) && (!GREETING.test(text) || WANT.test(text)) && !CLOSING.test(text) && !/^https?:\S+$/.test(text));
  if (!list.length) return pool.some((m) => m.attachments_json && m.attachments_json !== '[]') ? 'Sent a photo' : '';
  const scored = list.map((text, i) => ({
    text, i,
    score: (THREAT.test(text) ? 4 : 0) + (WANT.test(text) ? 3 : 0) + (/\?/.test(text) ? 1 : 0) + (AMOUNT.test(text) ? 1 : 0) - (text.length < 14 ? 1 : 0) - (THANKS.test(text) ? 3 : 0) + (i === 0 ? 0.5 : 0),
  }));
  const keep = [];
  let used = 0;
  for (const s of [...scored].sort((a, b) => b.score - a.score || b.i - a.i)) {
    if (keep.length && (keep.length >= 3 || used + s.text.length > max || s.score < 1)) continue;
    keep.push(s);
    used += s.text.length;
  }
  const text = keep.sort((a, b) => a.i - b.i).map((s) => s.text).join(' ')
    .replace(/^(?:hi|hello|hey)(?: there)?,\s*(\p{L})/iu, (_, c) => c.toUpperCase());
  // "Photo attached." says nothing alone: put what it is about in front of it.
  if (text.length < 40 && !WANT.test(text) && !again) {
    const before = messages.filter((m) => m.direction === 'in' && !pool.includes(m));
    const about = before.length ? askGist(before, { max: 110, again: true }) : '';
    if (about) return clip(`${about} … ${text}`, max + 40);
  }
  return clip(text.replace(/[\s,]+$/, ''), max + 40);
}

// Seven piles at most, by what the reply does. Fewer headings, faster reading; the exact offer
// or step is in the reply next to it.
const PILE = {
  'fault.photo': 'Ask for more', 'track.no_order': 'Ask for more', 'track.which_order': 'Ask for more', 'return.pushback': 'Ask for more', 'exchange.pushback': 'Ask for more',
  'fault.options': 'Replacement', 'fault.replace': 'Replacement', 'exchange.wrong_size': 'Replacement', 'track.lost': 'Replacement',
  'track.in_transit': 'Parcel news', 'track.overdue': 'Parcel news', 'track.extreme_delay': 'Parcel news', 'track.delivered': 'Parcel news', 'track.processing': 'Parcel news',
  'unique.customs_hold': 'Parcel news', 'unique.failed_delivery': 'Parcel news',
  'return.standard': 'Returns', 'return.label_request': 'Returns', 'return.outside_window': 'Returns',
  'mod.cancel': 'Cancel or change', 'mod.address': 'Cancel or change', 'order.cancelled': 'Cancel or change', 'order.already_refunded': 'Cancel or change',
};
export function stackOf({ decision, offer = null }) {
  const type = String(decision?.action_type || '');
  if (offer || /^offer_partial_refund|^issue_refund/.test(type)) return 'Money back';
  if (type === 'ask_photo' || type === 'ask_order_number') return 'Ask for more';
  return PILE[decision?.template_key] || 'Other answers';
}
