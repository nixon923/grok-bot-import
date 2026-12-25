/**
 * Import v2 — Smart variant cleanup (§3 round 2).
 * Title-cases English colours, replaces supplier codes with Gemini colour,
 * normalises near-duplicates, strips Chinese/emoji/promo, checks size sanity.
 */

import { translateVariant, titleCaseUnicode, looksForeignVariant } from './locale.js';

// ---------------------------------------------------------------------------
// §3.1 — Colour cleanup
// ---------------------------------------------------------------------------

/** Supplier code patterns. */
const SUPPLIER_CODE_RE = /^(Color|Colour)\s*\d*$|^(Picture\s*)?(Color|Colour)$|^As\s+shown$|^A款$|^A-style$|^Style\s*\d+$|^#\d+$|^款式[一二三四五六七八九十]+$/i;

/** Chinese characters or partial Chinese. */
const HAS_CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;

/** Emoji regex (most common ranges + variation selectors). */
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]/gu;

/** Promo/stock words to strip. */
const PROMO_WORDS_RE = /\b(free shipping|hot|new|sale|限时|包邮|爆款|热销|新款|特价|清仓)\b/gi;

/** Case-insensitive preset colour aliases (applied after title-case). */
const COLOUR_ALIASES = new Map([
  ['olive', 'Green'],
  ['apricot', 'Beige'],
  ['coffee', 'Brown'],
  ['wine', 'Burgundy'],
  ['charcoal', 'Dark Grey'],
  ['charcoal grey', 'Dark Grey'],
  ['charcoal gray', 'Dark Grey'],
  ['dark gray', 'Dark Grey'],
  ['camel', 'Khaki'],
  ['military green', 'Green'],
  ['army green', 'Green'],
]);

function applyColourAlias(name) {
  const key = String(name || '').trim().toLowerCase();
  return COLOUR_ALIASES.get(key) || name;
}

// Set while cleanColourOptions re-cleans a colour whose alias would merge it into another one.
let skipAlias = false;
function aliasUnlessSkipped(name) {
  return skipAlias ? name : applyColourAlias(name);
}

function isUselessDetection(raw, detected) {
  if (!detected) return true;
  const d = String(detected).trim();
  if (!d) return true;
  if (SUPPLIER_CODE_RE.test(d)) return true;
  if (d.toLowerCase() === String(raw || '').trim().toLowerCase()) return true;
  return false;
}

/**
 * Map raw variant colour → pipeline gallery colour (when vision echoed a supplier code).
 */
export function galleryColourMapForVariants(imageResult, rawColours, renames = {}) {
  const map = {};
  if (!imageResult) return map;
  const gallery = imageResult.gallery || [];
  const variantImages = imageResult.variantImages || {};
  for (const raw of rawColours || []) {
    const cleanedKey = renames?.[raw] || raw;
    const imgId = variantImages[raw] || variantImages[cleanedKey];
    const img = gallery.find((g) => g.id === imgId);
    const col = img?.colour;
    if (col && !SUPPLIER_CODE_RE.test(col) && !isUselessDetection(raw, col)) {
      map[raw] = applyColourAlias(titleCase(String(col).trim()));
    }
  }
  return map;
}

/** Long digit sequences or SKU-like tokens. */
const STOCK_CODE_RE = /\b(?=[A-Z0-9]*\d)[A-Z0-9]{6,}\b|\b\d{5,}\b/g;

/** Fleece/lining modifiers to normalize. */
const FLEECE_RE = /加绒|plus velvet|velvet[- ]?lined|fleece[- ]?lined|plush|厚绒|薄绒/gi;

/**
 * Clean up a single colour option name.
 * @param {string} raw
 * @param {Object} [opts]
 * @param {string} [opts.geminiColour] - colour name from Gemini vision for this option's SKU photo
 * @param {Object[]} [opts.doubts] - push Doubt objects here
 * @returns {string} cleaned colour name
 */
export function cleanColourName(raw, opts = {}) {
  const { geminiColour: geminiIn, doubts, galleryColour, lang = 'en' } = opts;
  let geminiColour = geminiIn;
  if (isUselessDetection(raw, geminiColour)) geminiColour = null;
  let name = String(raw || '').trim();

  // If it's a supplier code, replace with Gemini colour if available
  if (SUPPLIER_CODE_RE.test(name) || /^[A-Z]款$/.test(name)) {
    const replacement = geminiColour || galleryColour;
    if (replacement) {
      return aliasUnlessSkipped(titleCase(String(replacement).trim()));
    }
    if (doubts) {
      doubts.push({ code: 'variant_name_unclear', message: `Colour option "${name}" is a supplier code`, raw: name });
    }
    return name; // keep as-is, Doubt raised
  }

  // Normalize fleece/lining modifiers
  const hasFleece = FLEECE_RE.test(name);
  name = name.replace(FLEECE_RE, '').trim();

  // Strip promo words
  name = name.replace(PROMO_WORDS_RE, '').trim();

  // Strip stock codes
  name = name.replace(STOCK_CODE_RE, '').trim();

  // Strip emoji
  name = name.replace(EMOJI_RE, '').trim();

  // Any source language (CJK, German, French...) → canonical English first, so the
  // aliases below work on one vocabulary, then out to the store language at the end.
  const isEnStore = lang === 'en' || lang === 'en-GB';
  if (HAS_CJK_RE.test(name) || looksForeignVariant(name)) {
    name = translateVariant(name, 'en');
  }

  // Strip leftover Chinese after translation
  name = name.replace(/[\u4e00-\u9fff\u3400-\u4dbf]+/g, '').trim();

  // If nothing meaningful remains after stripping, use Gemini colour or raise Doubt
  if (!name || name.length < 2) {
    if (geminiColour) return geminiColour;
    if (doubts) {
      doubts.push({ code: 'variant_name_unclear', message: `Colour option "${raw}" has no meaningful name`, raw });
    }
    return String(raw).trim();
  }

  // Title Case, then drop a trailing "color"/"colour" and fold Olive → Green.
  name = titleCase(name);
  name = name.replace(/\bColou?rs?\b/g, '').replace(/\s+/g, ' ').trim();
  name = aliasUnlessSkipped(name);

  // Render in the store language (English stores keep the English name as is).
  if (!isEnStore) name = translateVariant(name, lang);

  // Re-add fleece-lined modifier, localized
  if (hasFleece) {
    name = `${name} ${isEnStore ? 'Fleece-Lined' : translateVariant('Fleece-Lined', lang)}`;
  }

  return name;
}

function titleCase(s) {
  return titleCaseUnicode(s);
}

/**
 * Clean up all colour option names for a product.
 * Dedupes case-insensitive, normalises near-duplicates.
 * @param {string[]} rawColours
 * @param {Object} [opts]
 * @param {{ [rawColour: string]: string }} [opts.geminiColourMap] - raw → Gemini colour
 * @returns {{ cleaned: string[], renames: Map<string, string>, doubts: Object[] }}
 */
export function cleanColourOptions(rawColours, opts = {}) {
  const { geminiColourMap = {}, galleryColourMap = {}, lang = 'en' } = opts;
  const doubts = [];
  const renames = new Map();
  const seen = new Map(); // lowercase → canonical
  const cleaned = [];

  // A colour alias (Camel → Khaki) must not fold one colour into another the product
  // already has: then that colour keeps its own name, so both variants survive.
  const plainOf = (raw) => {
    skipAlias = true;
    try {
      return cleanColourName(raw, { geminiColour: geminiColourMap[raw] || null, galleryColour: galleryColourMap[raw] || null, lang });
    } finally { skipAlias = false; }
  };
  const plainNames = rawColours.map((raw) => plainOf(raw));
  for (const [i, raw] of rawColours.entries()) {
    const geminiColour = geminiColourMap[raw] || null;
    const galleryColour = galleryColourMap[raw] || null;
    let name = cleanColourName(raw, { geminiColour, galleryColour, doubts, lang });
    const plain = plainNames[i];
    if (name !== plain && plainNames.some((p, j) => j !== i && p.toLowerCase() === name.toLowerCase() && p.toLowerCase() !== plain.toLowerCase())) {
      name = plain;
    }

    // Dedupe: "Black" and "BLACK" → keep the first
    const key = name.toLowerCase();
    if (seen.has(key)) {
      name = seen.get(key);
    } else {
      seen.set(key, name);
    }

    // Handle near-duplicates like "Black" and "Black (thin)"
    // "Black" and "Black Lightweight" are distinct — keep both
    // But "Black" and "black " are the same
    if (!cleaned.includes(name)) {
      cleaned.push(name);
    }

    if (name !== raw) {
      renames.set(raw, name);
    }
  }

  return { cleaned, renames, doubts };
}

// ---------------------------------------------------------------------------
// §3.2 — Size sanity
// ---------------------------------------------------------------------------

/**
 * Check size options for sanity issues.
 * Returns `{ doubts, toRemove }`.
 * @param {string[]} sizes - size option values
 * @param {Object} [opts]
 * @param {string[]} [opts.sizeChartSizes] - sizes from the original chart
 * @param {string} [opts.gender] - women/men/unisex
 * @param {boolean} [opts.isShoe] - when true, out-of-chart numeric sizes go to toRemove not doubts
 * @returns {{ doubts: Object[], toRemove: string[] }}
 */
export function checkSizeSanity(sizes, opts = {}) {
  const { sizeChartSizes = [], gender, isShoe = false } = opts;
  const doubts = [];
  const toRemove = [];
  if (!sizes.length) return { doubts, toRemove };

  // Extract numeric sizes
  const numericSizes = sizes.map((s) => Number(s)).filter((n) => !isNaN(n) && n > 0);

  // Check if shoe sizes are in the original chart
  if (sizeChartSizes.length && numericSizes.length) {
    const chartNums = new Set(sizeChartSizes.map((s) => Number(s)).filter((n) => !isNaN(n)));
    for (const size of sizes) {
      const n = Number(size);
      if (!isNaN(n) && n > 0 && chartNums.size > 0 && !chartNums.has(n)) {
        if (isShoe) {
          toRemove.push(String(size));
        } else {
          doubts.push({ code: 'size_sanity', message: `Size ${n} is not in the original chart` });
        }
      }
    }
  }

  // Check for gaps in consecutive runs (shoe sizes)
  if (numericSizes.length >= 3) {
    const sorted = [...numericSizes].sort((a, b) => a - b);
    const step = sorted[1] - sorted[0];
    if (step === 1 || step === 0.5) {
      for (let i = 1; i < sorted.length; i++) {
        const gap = sorted[i] - sorted[i - 1];
        if (gap > step && gap <= step * 2) {
          doubts.push({ code: 'size_sanity', message: `Gap in size run: ${sorted[i - 1]} → ${sorted[i]} (expected step ${step})` });
        }
      }
    }
  }

  // Check for mixed men's and women's sizing
  if (numericSizes.length && !gender) {
    const hasSmall = numericSizes.some((n) => n >= 34 && n <= 39);
    const hasLarge = numericSizes.some((n) => n >= 40 && n <= 48);
    if (hasSmall && hasLarge) {
      doubts.push({ code: 'size_sanity', message: 'Sizes span both typical women\'s (34-39) and men\'s (40-48) ranges — mixed listing?' });
    }
  }

  // Check for mixed label types (S/M/L plus numeric)
  const hasLetterSizes = sizes.some((s) => /^(XXS|XS|S|M|L|XL|XXL|XXXL|2XL|3XL|4XL|5XL|6XL|7XL|8XL|ONE SIZE)$/i.test(s.trim()));
  const hasNumericSizes = numericSizes.length > 0;
  if (hasLetterSizes && hasNumericSizes && !sizeChartSizes.length) {
    doubts.push({ code: 'size_sanity', message: 'Mixed letter (S/M/L) and numeric sizes with no chart to reconcile them' });
  }

  return { doubts, toRemove };
}

// Test exports
export const _test = {
  cleanColourName,
  cleanColourOptions,
  checkSizeSanity,
  SUPPLIER_CODE_RE,
  FLEECE_RE,
  COLOUR_ALIASES,
  galleryColourMapForVariants,
};
