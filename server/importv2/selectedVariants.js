/**
 * Keep only the colour variants the person left selected.
 */
import { normColour } from './colourMatch.js';
import { isColorOptionName } from './locale.js';

function isColourOption(name) {
  return isColorOptionName(String(name || ''));
}

export function colourValueName(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  return String(value.name || value.value || value.display || '').trim();
}

export function selectedColourNames(payload = {}) {
  const opt = (payload.shopifyOptions || []).find((o) => isColourOption(o.name));
  return (opt?.values || []).map(colourValueName).filter(Boolean);
}

export function excludedColourSet(payload = {}) {
  const listed = payload.excluded_colours || payload.excludedColours || payload.settings?.excluded_colours || [];
  return new Set((Array.isArray(listed) ? listed : []).map((name) => normColour(name)).filter(Boolean));
}

function isExcludedColour(name, excluded) {
  return excluded.has(normColour(name));
}

/** Drop unselected colours when the payload lists excluded_colours. Otherwise leave options alone. */
export function filterPayloadToSelectedVariants(payload = {}) {
  const excluded = excludedColourSet(payload);
  if (!excluded.size) return payload;

  const opts = Array.isArray(payload.shopifyOptions) ? payload.shopifyOptions : [];
  const colorIdx = opts.findIndex((o) => isColourOption(o.name));
  if (colorIdx >= 0) {
    const opt = opts[colorIdx];
    opt.values = (opt.values || []).filter((value) => !isExcludedColour(colourValueName(value), excluded));
  }

  if (Array.isArray(payload.variantCombinations)) {
    payload.variantCombinations = payload.variantCombinations.filter((combo) => {
      const colour = colourValueName((combo.optionValues || [])[colorIdx >= 0 ? colorIdx : 0]);
      return !isExcludedColour(colour, excluded);
    });
  }
  if (Array.isArray(payload._cleanedColours)) {
    payload._cleanedColours = payload._cleanedColours.filter((name) => !isExcludedColour(name, excluded));
  }
  if (Array.isArray(payload.generated_images)) {
    payload.generated_images = payload.generated_images.filter((img) => {
      const colour = colourValueName(img?.colour);
      return !isExcludedColour(colour, excluded);
    });
  }
  return payload;
}
