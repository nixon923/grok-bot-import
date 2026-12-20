/**
 * Keep only the colour variants the person left selected.
 */
import { normColour, sourceKey } from './colourMatch.js';
import { isColorOptionName, canonicalEnVariant } from './locale.js';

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

/**
 * R98: every name an excluded colour can have in this payload — raw, renamed
 * (_colourRenames both ways) and its English bridge (红色 → red). The bridge is
 * only added when no kept colour bridges to the same word (草绿 and Green must
 * not knock each other out).
 */
export function excludedColourKeys(payload = {}) {
  const raw = [...excludedColourSet(payload)];
  if (!raw.length) return new Set();
  const keys = new Set(raw);
  const renames = payload._colourRenames && typeof payload._colourRenames === 'object' ? payload._colourRenames : {};
  for (const [from, to] of Object.entries(renames)) {
    if (keys.has(normColour(from))) keys.add(normColour(to));
    if (keys.has(normColour(to))) keys.add(normColour(from));
  }
  const kept = selectedColourNames(payload).filter((name) => !keys.has(normColour(name)));
  const keptBridges = new Set(kept.flatMap((name) => [normColour(name), normColour(canonicalEnVariant(name))]));
  for (const name of [...keys]) {
    const bridge = normColour(canonicalEnVariant(name));
    if (bridge && !keptBridges.has(bridge)) keys.add(bridge);
  }
  return keys;
}

function isExcludedColour(name, excluded) {
  return Boolean(name) && excluded.has(normColour(name));
}

/** Source keys of photos that belong to an excluded colour (never another colour's thumbnail). */
function collectExcludedImageKeys(payload, excluded, colourOpt) {
  const keys = new Set(Array.isArray(payload._excluded_image_keys) ? payload._excluded_image_keys : []);
  for (const value of colourOpt?.values || []) {
    if (isExcludedColour(colourValueName(value), excluded) && value?.imageUrl) keys.add(sourceKey(value.imageUrl));
  }
  for (const row of payload.excluded_colour_images || []) {
    const url = typeof row === 'string' ? row : (row?.imageUrl || row?.url);
    if (url) keys.add(sourceKey(url));
  }
  // Plugin variantImageMap: url → [colour labels]. A photo used only by excluded colours.
  for (const [url, labels] of Object.entries(payload.variantImageMap || {})) {
    const list = Array.isArray(labels) ? labels : [labels];
    if (list.length && list.every((label) => isExcludedColour(label, excluded))) keys.add(sourceKey(url));
  }
  // A photo that is still a kept colour's own thumbnail is never treated as excluded.
  for (const value of colourOpt?.values || []) {
    if (!isExcludedColour(colourValueName(value), excluded) && value?.imageUrl) keys.delete(sourceKey(value.imageUrl));
  }
  keys.delete('');
  return [...keys];
}

/** Drop unselected colours when the payload lists excluded_colours. Otherwise leave options alone. */
export function filterPayloadToSelectedVariants(payload = {}) {
  const excluded = excludedColourKeys(payload);
  if (!excluded.size) return payload;

  const opts = Array.isArray(payload.shopifyOptions) ? payload.shopifyOptions : [];
  const colorIdx = opts.findIndex((o) => isColourOption(o.name));
  const excludedImages = collectExcludedImageKeys(payload, excluded, colorIdx >= 0 ? opts[colorIdx] : null);
  if (excludedImages.length) payload._excluded_image_keys = excludedImages;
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
  // R98: a removed colour keeps no thumbnail key and no gallery colour tag.
  const pipe = payload.image_pipeline;
  if (pipe && typeof pipe === 'object') {
    if (pipe.variantImages && typeof pipe.variantImages === 'object') {
      for (const key of Object.keys(pipe.variantImages)) {
        if (isExcludedColour(key, excluded)) delete pipe.variantImages[key];
      }
    }
    const excludedKeySet = new Set(excludedImages);
    for (const img of pipe.gallery || []) {
      if (!img || typeof img !== 'object') continue;
      const isExcludedPhoto = [img.source_url, img.url].some((u) => u && excludedKeySet.has(sourceKey(u)));
      if (isExcludedColour(img.colour, excluded) || isExcludedPhoto) {
        if (img.colour) img.excluded_colour = img.colour;
        img.colour = '';
        if (isExcludedPhoto) img.excluded_colour_photo = true;
      }
    }
  }
  return payload;
}
