// v6: email text a person (and the writer) can read.
// Shopify notifications, forwarded order emails and some mail apps hand us HTML, CSS,
// 600-character tracking links and invisible preheader padding. This turns all of it
// into plain sentences. Pure functions; nothing here touches the database.

const ENTITIES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", rsquo: '\u2019', lsquo: '\u2018',
  rdquo: '\u201d', ldquo: '\u201c', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', bull: '\u2022', middot: '\u00b7',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', euro: '\u20ac', pound: '\u00a3', times: '\u00d7', zwnj: '', zwj: '', shy: '',
};

// Zero-width and "combining grapheme joiner" characters Shopify pads its preheader with.
const INVISIBLE = /[\u034f\u200b-\u200f\u2028\u2029\u2060-\u2064\ufeff\u00ad]/g;

export function decodeEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (all, code) => {
    const key = code.toLowerCase();
    if (key.startsWith('#x')) return safeChar(parseInt(key.slice(2), 16), all);
    if (key.startsWith('#')) return key === '#39' ? "'" : safeChar(parseInt(key.slice(1), 10), all);
    return key in ENTITIES ? ENTITIES[key] : all;
  });
}

function safeChar(n, fallback) {
  if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return fallback;
  try { return String.fromCodePoint(n); } catch { return fallback; }
}

/** HTML email -> readable plain text: no head, styles, scripts, comments or tags. */
export function htmlToText(html) {
  let out = String(html || '');
  out = out
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<(style|script|title|xml|noscript|svg|template)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(?:style|script)\b[\s\S]*$/gi, ' ') // an unclosed <style> runs to the end
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|tr|li|h[1-6]|table|blockquote|section|article|header|footer|ul|ol)\s*>/gi, '\n')
    .replace(/<(?:p|div|tr|li|h[1-6]|table|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<\/t[dh]\s*>/gi, ' ')
    .replace(/<img\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');
  return tidy(decodeEntities(out));
}

// More than a handful of tags (or a document skeleton): this "text" is really HTML.
// Any styled or Outlook-namespaced tag (<p style=…>, <o:p>), or two plain ones, is enough.
const HTML_TAG = /<\/?(?:div|span|td|th|tr|tbody|thead|p|br|a|img|font|center|strong|em|b|i|u|ul|ol|li|h[1-6]|blockquote|hr|section|table)\b[^>]*>/gi;
export function looksLikeHtml(text) {
  const t = String(text || '');
  if (/<(?:!doctype|html|head|body|table|style|meta)\b/i.test(t)) return true;
  if (/<[a-z][a-z0-9]*\b[^>]*\s(?:style|class|dir|lang|align|bgcolor|width)\s*=[^>]*>/i.test(t)) return true;
  if (/<\/?[a-z]+:[a-z]+\b[^>]*>/i.test(t)) return true; // <o:p>, <v:shape>
  return (t.match(HTML_TAG) || []).length >= 2;
}

// One CSS rule: a selector-ish run, then { prop: value; ... }. No sentences inside braces.
const CSS_RULE = /(?:^|[\s;}])((?:@media|@font-face|@import|@supports|@page|[.#]?[a-z*][\w\s.#:,>+~*()[\]="'\\-]{0,200})\s*\{[^{}]*?[a-z-]+\s*:[^{}]*\})/gi;
const CSS_LINE = /^\s*(?:[.#@]?[\w-]+(?:\s*[,>+~]\s*[.#]?[\w-]+)*\s*\{|\}|[a-z-]+\s*:\s*[^.!?]{1,80};\s*(?:\}\s*)?)$/i;

function stripCss(text) {
  let out = String(text || '');
  for (let pass = 0; pass < 4; pass += 1) {
    const next = out.replace(CSS_RULE, (all, rule) => all.slice(0, all.length - rule.length));
    if (next === out) break;
    out = next;
  }
  // Leftover braces from nested @media blocks, and lone "prop: value;" lines.
  return out.split('\n').filter((line) => !CSS_LINE.test(line) && !/^\s*[{}]+\s*$/.test(line) && !/^\s*@[\w-]+[^{}]*\{\s*$/.test(line)).join('\n');
}

function tidy(text) {
  return String(text || '')
    .replace(INVISIBLE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\u00a0]+/g, ' ')
    .split('\n').map((line) => line.trim()).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Text as a person should read it. Removes HTML/CSS, invisible padding, "[image: Shop]"
 * tags and the long "<https://...>" tracking links mail apps add after every link.
 * Short links the customer typed (a tracking page, a photo) are kept.
 */
export function cleanEmailText(text) {
  let out = String(text || '');
  if (!out.trim()) return '';
  // HTML that arrived escaped (&lt;div&gt;…) is still HTML once decoded.
  if (!looksLikeHtml(out) && /&lt;\/?[a-z!]/i.test(out) && looksLikeHtml(decodeEntities(out))) out = decodeEntities(out);
  if (looksLikeHtml(out)) out = htmlToText(out);
  else out = decodeEntities(out);
  out = stripCss(out);
  out = out
    .replace(/<\s*(?:https?|mailto):[^>\s]*>/gi, '') // Gmail's plain-text link targets
    .replace(/\[\s*image\s*:[^\]]{0,120}\]/gi, '')
    .replace(/\bhttps?:\/\/\S{120,}/gi, '[link]')
    .replace(/(?:\[link\]\s*){2,}/g, '[link] ');
  return tidy(out);
}
