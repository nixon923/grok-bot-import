// Factual QA on a draft. Every money amount, percentage, code and tracking
// number in the draft must already exist in the fact bundle or store settings.
import { templateVars } from './prompts.js';
import { storeDisplayName } from './schema.js';

const POLICY_NUMBERS = ['1', '2', '3', '5', '7', '10', '14', '15', '30', '24', '48'];

const MONEY = /[$£€]\s?\d[\d,]*(?:\.\d{1,2})?|\b\d+\.\d{2}\b/g;

function normalizeAmount(text) {
  return Number(String(text).replace(/[^\d.]/g, '')).toFixed(2);
}

export function allowedFactSet({ decision, facts, store }) {
  const vars = templateVars({ decision, facts, store });
  const money = new Set();
  const codes = new Set();
  const percents = new Set();

  const addMoney = (value) => {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) {
      money.add(n.toFixed(2));
      if (Number.isInteger(n)) money.add(String(n));
    }
  };
  addMoney(decision?.action?.amount);
  addMoney(facts?.paid_total);
  for (const item of facts?.line_items || []) addMoney(item.price);
  for (const refund of facts?.refunds || []) addMoney(refund.amount);

  if (vars.tracking_number) codes.add(vars.tracking_number.toUpperCase());
  if (store?.delay_code) codes.add(String(store.delay_code).toUpperCase());
  if (facts?.order_number) codes.add(String(facts.order_number).replace('#', ''));
  for (const o of facts?.email_orders || []) if (o?.name) codes.add(String(o.name).replace('#', '').toUpperCase());

  for (const pct of [decision?.action?.pct, store?.delay_code_pct, store?.ladder_first_pct, store?.ladder_label_pct, 100]) {
    if (pct != null && pct !== '') percents.add(String(pct));
  }

  return { money, codes, percents, vars };
}

// What was already said in the conversation. A code or tracking number anyone wrote may be
// repeated. An amount or a percentage only when WE wrote it: a customer's "give me 50%" is a
// request, not a fact, and must never turn into a promise by itself.
function saidBefore(thread) {
  const rows = Array.isArray(thread) ? thread : [];
  const all = Array.isArray(thread) ? rows.map((m) => m?.body_text || '').join('\n') : String(thread || '');
  const ours = rows.filter((m) => m?.direction === 'out').map((m) => m.body_text || '').join('\n');
  return {
    codes: new Set((all.toUpperCase().match(/\b[A-Z][A-Z0-9]{5,}\b/g) || [])),
    money: new Set((ours.match(MONEY) || []).map(normalizeAmount)),
    percents: new Set([...ours.matchAll(/(\d{1,3})\s?%/g)].map((m) => m[1])),
  };
}

// "We are unable to send prepaid return labels" is a no, not a promise. The "no" has to belong to
// the label: "if it does not fit we will send a prepaid label" is still a promise.
function promisesLabel(text) {
  const label = /pre-?paid (?:return |shipping )?labels?/i;
  return text.split(/(?<=[.!?])\s+|\n/).some((raw) => {
    const s = raw.replace(/\b(?:no (?:problem|worries)|don['\u2019]?t worry|not a problem)\b/gi, '');
    if (!label.test(s)) return false;
    const before = s.slice(0, s.search(label));
    const no = [...before.matchAll(/\b(?:not|cannot|unable|never|without|no)\b|n['\u2019]?t\b/gi)].pop();
    const between = no ? before.slice(no.index) : '';
    if (no && !/[,;:]/.test(between) && !/\b(?:will|can|we['\u2019]ll|I['\u2019]ll) (?:send|email|provide|give|include)\b/i.test(between)) return false;
    return !/labels? (?:is|are)(?:n['\u2019]t| not)\b/i.test(s);
  });
}

// R122: a replacement is never "free", and it is only for lost, damaged, wrong or missing items. For a
// size or change-of-mind request the new size goes out after the return, never as a replacement.
function replacementProblems(text, decision) {
  const said = text.split(/(?<=[.!?])\s+|\n/).filter((s) => !/\b(?:not|cannot|unable|never)\b|n['\u2019]t\b/i.test(s));
  const out = [];
  if (said.some((s) => /\bfree (?:replacement|exchange|reship\w*)|\b(?:replacement|exchange|reship\w*)\b[^.!?]{0,60}\b(?:free of charge|for free|at no (?:extra |additional )?cost)/i.test(s))) out.push('calls a replacement free');
  if (/^(?:return\.|exchange\.)/.test(String(decision?.template_key || ''))
    && said.some((s) => /\breplacement\b/i.test(s) && !/\b(?:once|after|when|until|return\w*|back)\b/i.test(s))) out.push('offers a replacement for a size or change-of-mind request');
  return out;
}

// qaDraft(body, { decision, facts, store, thread }) -> { ok, reasons: [] }
// thread: the conversation so far (cs_messages rows, or its text).
export function qaDraft(body, { decision, facts, store, otherStores = [], thread = null }) {
  const text = String(body || '');
  const reasons = [];
  const allowed = allowedFactSet({ decision, facts, store });
  const said = saidBefore(thread);

  // Money amounts: $40, £18.00, 27.50 etc.
  const moneyMatches = text.match(MONEY) || [];
  for (const raw of moneyMatches) {
    const normalized = normalizeAmount(raw);
    if (!allowed.money.has(normalized) && !allowed.money.has(String(Number(normalized))) && !said.money.has(normalized)) {
      reasons.push(`amount ${raw.trim()} is not in the facts`);
    }
  }

  // Percentages.
  for (const match of text.matchAll(/(\d{1,3})\s?%/g)) {
    if (!allowed.percents.has(match[1]) && !said.percents.has(match[1])) reasons.push(`percentage ${match[1]}% is not in the decision`);
  }

  // Discount-code-looking tokens (6+ uppercase alphanumerics with at least one digit).
  for (const match of text.matchAll(/\b([A-Z][A-Z0-9]{5,})\b/g)) {
    const token = match[1];
    if (!/\d/.test(token)) continue;
    if (!allowed.codes.has(token) && !said.codes.has(token)) reasons.push(`code or tracking ${token} is not in the facts`);
  }

  // Outdated wording that must never ship.
  for (const banned of ['Alder House', 'recent personnel changes', 'Pinecone', 'Telegram', 'GPT-4']) {
    if (text.includes(banned)) reasons.push(`banned wording: ${banned}`);
  }
  if (/\bTHANKS15\b(?!OFF)/.test(text)) reasons.push('banned wording: THANKS15 (use THANKS15OFF)');
  if (/\bSahara\b/.test(text) && store?.agent_name !== 'Sahara') reasons.push('banned wording: Sahara');

  // Spelling: only clear US-isms in a UK draft (and the reverse).
  if (store?.locale === 'en-GB') {
    const us = text.match(/\b(color|colors|favorite|canceled|zip code|apologize)\b/i);
    if (us) reasons.push(`US spelling "${us[1]}" in a British English draft`);
  } else if (store?.locale === 'en-US') {
    const uk = text.match(/\b(colour|colours|favourite|cancelled|postcode|apologise)\b/i);
    if (uk) reasons.push(`British spelling "${uk[1]}" in an American English draft`);
  }

  // Never mention the other store.
  for (const other of otherStores || []) {
    const name = storeDisplayName(other);
    if (name && name !== storeDisplayName(store) && text.toLowerCase().includes(name.toLowerCase())) reasons.push(`mentions the other store (${name})`);
    const address = String(other.return_address || '').trim();
    if (address && address !== String(store?.return_address || '').trim() && text.includes(address)) reasons.push(`contains the other store's return address (${name})`);
  }

  // Claims the facts do not support.
  if (/(?:have|has) (?:been )?(?:refunded|cancelled|canceled)|your refund (?:has been|was) (?:issued|processed)/i.test(text)) {
    const refunded = (facts?.refunds || []).length > 0;
    const cancelAllowed = decision?.action_type === 'cancel_order' && decision?.allowed;
    if (!refunded && !cancelAllowed) reasons.push('claims a refund or cancellation the facts do not show');
  }
  if (promisesLabel(text)) reasons.push('promises a prepaid label');
  reasons.push(...replacementProblems(text, decision));

  return { ok: reasons.length === 0, reasons };
}
