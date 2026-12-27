// Factual QA on a draft. Every money amount, percentage, code and tracking
// number in the draft must already exist in the fact bundle or store settings.
import { templateVars } from './prompts.js';
import { storeDisplayName } from './schema.js';

const POLICY_NUMBERS = ['1', '2', '3', '5', '7', '10', '14', '15', '30', '24', '48'];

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

// qaDraft(body, { decision, facts, store }) -> { ok, reasons: [] }
export function qaDraft(body, { decision, facts, store, otherStores = [] }) {
  const text = String(body || '');
  const reasons = [];
  const allowed = allowedFactSet({ decision, facts, store });

  // Money amounts: $40, £18.00, 27.50 etc.
  const moneyMatches = text.match(/[$£€]\s?\d[\d,]*(?:\.\d{1,2})?|\b\d+\.\d{2}\b/g) || [];
  for (const raw of moneyMatches) {
    const normalized = normalizeAmount(raw);
    if (!allowed.money.has(normalized) && !allowed.money.has(String(Number(normalized)))) {
      reasons.push(`amount ${raw.trim()} is not in the facts`);
    }
  }

  // Percentages.
  for (const match of text.matchAll(/(\d{1,3})\s?%/g)) {
    if (!allowed.percents.has(match[1])) reasons.push(`percentage ${match[1]}% is not in the decision`);
  }

  // Discount-code-looking tokens (6+ uppercase alphanumerics with at least one digit).
  for (const match of text.matchAll(/\b([A-Z][A-Z0-9]{5,})\b/g)) {
    const token = match[1];
    if (!/\d/.test(token)) continue;
    if (!allowed.codes.has(token)) reasons.push(`code or tracking ${token} is not in the facts`);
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
  if (/prepaid (?:return )?label/i.test(text) && !/(?:don'?t|do not|cannot|can'?t|unable to|not able to|won'?t|no) (?:provide|offer|send|issue|include|give).{0,30}prepaid/i.test(text)) {
    reasons.push('promises a prepaid label');
  }

  return { ok: reasons.length === 0, reasons };
}
