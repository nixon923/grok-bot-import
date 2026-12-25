/**
 * Prefer the translated page text over the Chinese JSON title, then
 * dictionary-translate anything that is still CJK before copy runs.
 */
import { translateVariant, disambiguateColourValues } from './locale.js';
import { inferOptionName } from './variantOptions.js';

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

/**
 * Keep the English names the page was showing. A Chinese SKU prop must not
 * replace a display value that is already English.
 */
export function preferDisplayedOptions(payload) {
  if (!payload) return payload;
  const maps = [];
  for (const opt of payload.shopifyOptions || []) {
    const map = new Map();
    for (const value of opt.values || []) {
      const raw = String(value.raw || '').trim();
      const display = String(value.display || '').trim();
      const current = String(value.value || value.name || '').trim();
      const shown = display && !hasCjk(display) ? display : (!hasCjk(current) ? current : '');
      if (raw && shown) map.set(raw, shown);
      if (shown) writeName(value, shown);
    }
    maps.push(map);
  }
  for (const combo of payload.variantCombinations || []) {
    const displayParts = Array.isArray(combo.displayValues) ? combo.displayValues : null;
    if (displayParts && displayParts.some((part) => part && !hasCjk(part))) {
      combo.optionValues = displayParts.map((part) => String(part));
    } else {
      combo.optionValues = (combo.optionValues || []).map((part, index) => {
        const key = String(part || '').trim();
        if (!hasCjk(key)) return key;
        return maps[index]?.get(key) || key;
      });
    }
    combo.label = (combo.optionValues || []).filter(Boolean).join(' / ');
  }
  return payload;
}

export function englishizeListing(payload, lang = 'en') {
  if (!payload) return payload;
  preferDisplayedOptions(payload);
  // Two supplier colours that translate to one name stay two colours ("Green", "Green 2").
  disambiguateColourValues(payload, lang);
  if (payload.title) {
    const next = hasCjk(payload.title) ? translateVariant(payload.title, lang) : payload.title;
    if (next) payload.title = next;
  }
  (payload.shopifyOptions || []).forEach((opt, index) => {
    // CJK option names (型号, 规格, 颜色...) become Model / Style / Color before values are filtered.
    if (hasCjk(opt.name)) opt.name = inferOptionName([], index, opt.name);
  });
  for (const opt of payload.shopifyOptions || []) {
    for (const value of opt.values || []) {
      const name = value?.name || value?.value || '';
      const next = translateVariant(name, lang);
      if (next && next !== name) writeName(value, next);
    }
  }
  for (const combo of payload.variantCombinations || []) {
    combo.optionValues = (combo.optionValues || []).map((part) => translateVariant(part, lang) || part);
    combo.label = (combo.optionValues || []).filter(Boolean).join(' / ');
  }
  const still = hasCjk(payload.title)
    || (payload.shopifyOptions || []).some((opt) => (opt.values || []).some((v) => hasCjk(v.name || v.value)));
  for (const opt of payload.shopifyOptions || []) {
    opt.values = (opt.values || []).filter((value) => {
      const name = value?.name || value?.value || '';
      return name && !hasCjk(name);
    });
  }
  payload.shopifyOptions = (payload.shopifyOptions || []).filter((opt) => (opt.values || []).length);
  for (const combo of payload.variantCombinations || []) {
    if ((combo.optionValues || []).some((part) => hasCjk(part))) {
      combo.optionValues = (combo.optionValues || []).map((part) => (hasCjk(part) ? '' : part));
    }
    combo.label = (combo.optionValues || []).filter(Boolean).join(' / ');
  }
  payload.variantCombinations = (payload.variantCombinations || []).filter((combo) => (combo.optionValues || []).some(Boolean) && !(combo.optionValues || []).some((part) => hasCjk(part)));
  if (payload.needsEnglish || still) payload.needs_english = true;
  return payload;
}
