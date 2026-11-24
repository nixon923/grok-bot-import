/**
 * Prefer the translated page text over the Chinese JSON title, then
 * dictionary-translate anything that is still CJK before copy runs.
 */
import { translateVariant } from './locale.js';

const CJK = /[\u3400-\u9fff]/;

export function hasCjk(value) {
  return CJK.test(String(value || ''));
}

export function preferVisibleText(raw, visible) {
  const source = String(raw || '').trim();
  const shown = String(visible || '').trim();
  if (shown && (!source || (hasCjk(source) && !hasCjk(shown)))) return shown;
  return source || shown;
}

function writeName(entry, name) {
  if (!entry || typeof entry !== 'object') return;
  if (entry.name != null) entry.name = name;
  if (entry.value != null || entry.name == null) entry.value = name;
}

export function englishizeListing(payload) {
  if (!payload) return payload;
  if (payload.title) {
    const next = hasCjk(payload.title) ? translateVariant(payload.title, 'en') : payload.title;
    if (next) payload.title = next;
  }
  for (const opt of payload.shopifyOptions || []) {
    for (const value of opt.values || []) {
      const name = value?.name || value?.value || '';
      if (!hasCjk(name)) continue;
      const next = translateVariant(name, 'en');
      if (next && next !== name) writeName(value, next);
    }
  }
  for (const combo of payload.variantCombinations || []) {
    combo.optionValues = (combo.optionValues || []).map((part) => (
      hasCjk(part) ? (translateVariant(part, 'en') || part) : part
    ));
    combo.label = (combo.optionValues || []).filter(Boolean).join(' / ');
  }
  const still = hasCjk(payload.title)
    || (payload.shopifyOptions || []).some((opt) => (opt.values || []).some((v) => hasCjk(v.name || v.value)));
  if (payload.needsEnglish || still) payload.needs_english = true;
  return payload;
}
