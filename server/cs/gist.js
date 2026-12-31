// An email without its wrapping (R120): no greeting, sign-off, quoted mail or HTML, and the
// customer's own key sentences. Used by Review all (brief.js) and the manager check (manager.js).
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

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : text);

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

// What the plan does, in two words, for the manager check.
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
