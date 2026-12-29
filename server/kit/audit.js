// Store Kit consistency check (code only, no AI).
//
// Runs the cross-page fact table and misrepresentation checklist from the
// GMC audit playbook over every written page: one value per fact everywhere,
// nothing the brand facts don't back up, no risky words.
import { cleanCountries, statutoryNotes } from './countries.js';
import { cleanFacts, missingFacts, PAYMENT_METHODS } from './facts.js';
import { SECTIONS } from './prompts.js';

const POLICY_KEYS = ['contact', 'shipping', 'refund', 'privacy', 'terms', 'payments', 'about'];

export function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|h[1-6]|li|div|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&rsquo;|&#8217;/g, '\u2019')
    .replace(/&[a-z]+;/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .trim();
}

function quoteAround(text, index, length) {
  const start = Math.max(0, text.lastIndexOf('\n', index) + 1, index - 70);
  const endLine = text.indexOf('\n', index + length);
  const end = Math.min(endLine === -1 ? text.length : endLine, index + length + 70);
  return `${start > 0 && text[start - 1] !== '\n' ? '…' : ''}${text.slice(start, end).trim()}${end < text.length && text[end] !== '\n' ? '…' : ''}`;
}

const RISKY = [
  // [regex, severity, message, fix]
  [/\bhand[- ]?made\b/i, 'must', 'Claims the products are handmade.', 'Remove, or say products are made by manufacturing partners.'],
  [/\bwe (?:make|craft|design|sew|produce)\b/i, 'must', 'Says "we make" — the facts say partners make the products.', 'Say "our manufacturing partners make".'],
  [/\bdesigned in\b/i, 'must', '"Designed in …" claim that can\'t be verified.', 'Remove it.'],
  [/\bour (?:own )?(?:warehouse|factory|workshop|atelier|studio)\b/i, 'must', 'Implies an own warehouse or factory.', 'Say products ship from manufacturing partners\u2019 facilities.'],
  [/\bphysical (?:store|address|location)\b/i, 'must', '"Physical address/store" wording.', 'Say "registered business address".'],
  [/\b(?:waterproof|anti[- ]theft|bullet ?proof)\b/i, 'must', 'Performance claim that needs proof.', 'Remove the claim.'],
  [/\blifetime (?:warranty|guarantee)\b/i, 'must', 'Warranty that the facts don\'t back.', 'Remove it.'],
  [/\b(?:as seen (?:in|on)|featured in)\b/i, 'must', 'Press claim.', 'Remove it.'],
  [/\b(?:only \d+ left|selling fast|limited stock|hurry|ends (?:tonight|soon))\b/i, 'must', 'Urgency or stock pressure.', 'Remove it.'],
  [/\b(?:\d(?:\.\d)? ?(?:out of 5|stars?)|5-star|five[- ]star|\d[\d,]* (?:happy|satisfied) customers|reviews?\b.*\bverified)/i, 'must', 'Ratings or customer-count claim.', 'Remove unless verified reviews exist.'],
  [/\b(?:quiet )?luxury\b/i, 'should', '"Luxury" wording.', 'Describe the product plainly.'],
  [/\b(?:hand[- ]selected|hand[- ]picked|small[- ]batch|boutique|curated|curation)\b/i, 'should', 'Curation claim reviewers flag.', 'Remove it.'],
  [/\b(?:built to last|sample[- ]tested|no filler|premium quality|highest quality|best quality|finest)\b/i, 'should', 'Unprovable quality claim.', 'Remove it.'],
  [/\bguarantee[ds]?\b/i, 'should', '"Guarantee" wording.', 'Use the exact returns sentence instead.'],
  [/\b(?:usually|typically|generally|normally) (?:arrive|ship|takes?|delivered)\b/i, 'minor', 'Hedged delivery wording.', 'Use the exact delivery sentence.'],
  [/\bage of majority\b/i, 'minor', '"Age of majority" instead of a number.', 'Use the exact age sentence.'],
  [/\b(?:PST|PDT|EST|EDT|CST|CDT|GMT|BST)\b/, 'minor', 'Timezone abbreviation.', 'Spell the timezone the same way as the facts.'],
];

const PLACEHOLDER = /(\[[A-Z][A-Za-z _/]{2,40}\]|\{\{[^}]*\}\}|lorem ipsum|your (?:store|company|business) name|example\.com|xxx+|\bTBD\b|\bINSERT\b)/i;

const ALL_PAY = [...PAYMENT_METHODS, 'Amex', 'JCB', 'UnionPay', 'Diners Club', 'Maestro', 'Venmo', 'Afterpay', 'Clearpay', 'Sezzle', 'Affirm', 'Bitcoin', 'crypto'];

function digits(v) {
  return String(v || '').replace(/\D/g, '');
}

function rangeKey(a, b) {
  return `${Number(a)}-${Number(b)}`;
}

function rangesOf(value) {
  const m = String(value || '').match(/(\d+)\s*(?:to|-|–|—)\s*(\d+)/);
  return m ? [rangeKey(m[1], m[2])] : [];
}

/**
 * docs: [{ key, html }] for one brand. Returns { issues, table, verdict, missing }.
 */
export function auditBrand(brand, docs) {
  const facts = cleanFacts(brand.facts || {});
  const countries = cleanCountries(brand.countries);
  // Sample reviews are design placeholders, not pages: not checked as pages.
  const written = docs.filter((d) => d.html && d.html.trim() && !String(d.key).startsWith('reviews:'));
  const issues = [];
  const add = (severity, key, message, quote = '', fix = '') => issues.push({ severity, doc: key, message, quote, fix });
  const title = (key) => (SECTIONS.find((s) => s.key === key.split(':')[0])?.title || key);

  const allowedRanges = new Set([
    ...rangesOf(facts.processing_days),
    ...rangesOf(facts.delivery_days),
    ...rangesOf(facts.delivery_days_intl),
    ...rangesOf(facts.refund_days),
    ...rangesOf(facts.response_hours),
  ]);
  const allowedWindows = new Set([facts.return_window, ...(statutoryNotes(countries).length ? [14] : [])]);
  const factEmail = String(facts.email || '').toLowerCase();
  const factPhone = digits(facts.phone);
  const table = {
    'Day ranges': new Map(),
    'Return window': new Map(),
    Email: new Map(),
    Phone: new Map(),
    'Payment methods': new Map(),
  };
  const note = (fact, value, key) => {
    const map = table[fact];
    if (!map.has(value)) map.set(value, new Set());
    map.get(value).add(key);
  };

  for (const doc of written) {
    const text = htmlToText(doc.html);
    const key = doc.key;

    if (/data-kit-placeholder|Store Kit sample reviews/i.test(doc.html)) {
      add('must', key, 'Sample reviews are on this page.', '', 'Remove the placeholder reviews before launch.');
    }

    for (const [re, severity, message, fix] of RISKY) {
      const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
      let m;
      let hits = 0;
      while ((m = g.exec(text)) && hits < 2) {
        hits += 1;
        add(severity, key, message, quoteAround(text, m.index, m[0].length), fix);
      }
    }

    const ph = text.match(PLACEHOLDER);
    if (ph) add('must', key, 'Template placeholder left in the page.', quoteAround(text, ph.index, ph[0].length), 'Replace it with the real value.');

    // Day / hour ranges.
    const rangeRe = /(\d+)\s*(?:to|-|–|—)\s*(\d+)\s*(business |working |calendar )?(days?|hours?)/gi;
    let r;
    while ((r = rangeRe.exec(text))) {
      const k = rangeKey(r[1], r[2]);
      note('Day ranges', `${r[1]} to ${r[2]} ${r[4].toLowerCase().replace(/s?$/, 's')}`, key);
      if (!allowedRanges.has(k)) {
        add('must', key, `"${r[0]}" doesn't match any time frame in your facts.`, quoteAround(text, r.index, r[0].length), 'Use the exact processing, delivery, refund or response sentence.');
      }
    }

    // Return windows.
    const winRe = /(\d+)[- ](?:day|days)\b(?=[^.\n]{0,60}\b(?:return|refund|withdraw|cancel))|(?:return|refund|withdraw|cancel)[^.\n]{0,60}?\bwithin (\d+) days/gi;
    let w;
    while ((w = winRe.exec(text))) {
      const n = Number(w[1] || w[2]);
      note('Return window', `${n} days`, key);
      if (!allowedWindows.has(n)) {
        add('must', key, `Return window of ${n} days — your facts say ${facts.return_window}.`, quoteAround(text, w.index, w[0].length), `Use: "You can return items within ${facts.return_window} days of delivery."`);
      }
    }

    // Emails.
    for (const m of text.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)) {
      const e = m[0].replace(/[.,;:]+$/, '').toLowerCase();
      note('Email', e, key);
      if (factEmail && e !== factEmail) add('must', key, `Email ${e} differs from ${facts.email}.`, quoteAround(text, m.index, m[0].length), `Use ${facts.email}.`);
    }

    // Phones.
    for (const m of text.matchAll(/\+?\d[\d ()\-.]{7,}\d/g)) {
      const d = digits(m[0]);
      if (d.length < 8 || /^(19|20)\d{2}$/.test(d)) continue;
      // Dates such as 2026-12-29 or 29.12.2026 are not phone numbers.
      if (/^\s*(\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{4})\s*$/.test(m[0])) continue;
      if (facts.reg_number && d === digits(facts.reg_number)) continue;
      note('Phone', m[0].trim(), key);
      if (factPhone && !factPhone.endsWith(d.slice(-9)) && !d.endsWith(factPhone.slice(-9))) {
        add('must', key, `Phone ${m[0].trim()} differs from ${facts.phone}.`, quoteAround(text, m.index, m[0].length), `Use ${facts.phone}.`);
      }
    }

    // Payment methods.
    for (const method of ALL_PAY) {
      const re = new RegExp(`\\b${method.replace(/ /g, '\\s+')}\\b`, 'i');
      const m = text.match(re);
      if (!m) continue;
      note('Payment methods', method, key);
      const listed = facts.payments.some((p) => p.toLowerCase() === method.toLowerCase() || (method === 'Amex' && p === 'American Express'));
      if (!listed) add('must', key, `Mentions ${method}, which isn't in your checkout payment list.`, quoteAround(text, m.index, m[0].length), 'Remove it, or add it to Facts → Payments if checkout really offers it.');
    }

    // Practices that must match facts.
    if (!facts.sms) {
      const m = text.match(/\b(?:SMS|text message)s?\b[^.\n]{0,80}\b(?:marketing|promotion|offers?|updates)/i);
      if (m && !/do not send marketing text/i.test(text)) add('should', key, 'Describes SMS marketing, but your facts say you don\'t send it.', quoteAround(text, m.index, m[0].length), 'Use: "We do not send marketing text messages."');
    }
    if (facts.duties === 'included') {
      const m = text.match(/\b(?:customer|you)(?: are| is| will be)? (?:responsible for|pay(?:s)?|charged)[^.\n]{0,40}\b(?:duties|customs|import tax)/i);
      if (m) add('must', key, 'Says the customer pays duties — your facts say duties are included.', quoteAround(text, m.index, m[0].length), 'Use the exact duties sentence.');
    }
    if (facts.model === 'partners') {
      const m = text.match(/\bships? from (?:our )?(?:US|USA|UK|local|domestic) (?:warehouse|stock|facility)|\bin stock in the (?:US|UK)\b/i);
      if (m) add('must', key, 'Implies local stock — your facts say partners ship it.', quoteAround(text, m.index, m[0].length), 'Use the exact ship-from sentence.');
    }
    if (facts.address_is_mailbox) {
      const m = text.match(/\b(?:visit|come by|showroom|our store at|walk[- ]in)\b/i);
      if (m) add('must', key, 'Invites visits to a mailing address.', quoteAround(text, m.index, m[0].length), 'Say it is a mailing address, not a store.');
    }

    // Identity on policy pages.
    if (POLICY_KEYS.includes(key)) {
      if (facts.entity_name && !text.toLowerCase().includes(facts.entity_name.toLowerCase())) {
        add('should', key, `${title(key)} never names ${facts.entity_name}.`, '', 'Add the "Who you\'re dealing with" block.');
      }
      if (!/who you.?re dealing with/i.test(text)) {
        add('minor', key, `${title(key)} has no "Who you're dealing with" block.`, '', 'Rewrite the page, or paste the block from Facts.');
      }
    }
  }

  const missing = missingFacts(facts);
  for (const m of missing) add('must', 'facts', `${m.label} is empty in Facts.`, '', 'Fill it in before writing pages.');


  const order = { must: 0, should: 1, minor: 2 };
  issues.sort((a, b) => order[a.severity] - order[b.severity]);
  const factTable = Object.entries(table).map(([fact, map]) => ({
    fact,
    values: [...map.entries()].map(([value, keys]) => ({ value, docs: [...keys] })),
    consistent: map.size <= 1 || fact === 'Payment methods' || fact === 'Day ranges',
  })).filter((row) => row.values.length);
  const counts = { must: 0, should: 0, minor: 0 };
  for (const i of issues) counts[i.severity] += 1;
  // Pages Google expects that aren't written yet (progress, not issues).
  const unwritten = SECTIONS.filter((sec) => !['home', 'products'].includes(sec.key) && !written.some((d) => d.key === sec.key)).map((sec) => sec.key);
  return {
    verdict: counts.must + counts.should === 0 ? 'clean' : 'issues',
    unwritten,
    counts,
    issues,
    table: factTable,
    pages: written.length,
  };
}
