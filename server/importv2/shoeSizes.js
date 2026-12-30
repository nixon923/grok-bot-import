import { isSizeOptionName } from './locale.js';
import { parseSupplierLabelToEuSizes } from './pluginShoeEuParse.js';
/**
 * Shoe size expansion for Import v2.
 * Ports the SHOE_SIZE_CHART verbatim from FIX_IMPORT_QUALITY.md §4.
 * Each CN/EU row expands to two variants (one per US half-size).
 * UK = US-2 (women), US-1 (men). DE keeps EU.
 */

// Women: EU → [US_low, US_high]
export const SHOE_SIZE_CHART_WOMEN = {
  35: [4, 4.5],
  36: [5, 5.5],
  37: [6, 6.5],
  38: [7, 7.5],
  39: [8, 8.5],
  40: [9, 9.5],
  41: [10, 10.5],
  42: [11, 11.5],
  43: [12, 12.5],
  44: [13, 13.5],
};

// Men: EU → [US_low, US_high] (EU 48 has only one size)
export const SHOE_SIZE_CHART_MEN = {
  39: [5, 5.5],
  40: [6, 6.5],
  41: [7, 7.5],
  42: [8, 8.5],
  43: [9, 9.5],
  44: [10, 10.5],
  45: [11, 11.5],
  46: [12, 12.5],
  47: [13, 13.5],
  48: [14],
};

// Tags that indicate a shoe product
const SHOE_TAGS = new Set([
  'SHOES', 'SHOE', 'FOOTWEAR', 'HEELS', 'SANDALS', 'FLATS', 'SNEAKERS',
  'BOOTS', 'LOAFERS', 'PUMPS', 'MULES', 'WEDGES', 'PLATFORMS',
  '鞋', '靴', '高跟鞋', '凉鞋', '运动鞋', '乐福鞋',
]);

/** Returns true if tags indicate a shoe/footwear listing. */
export function detectShoeListing(tags) {
  if (!Array.isArray(tags)) return false;
  for (const t of tags) {
    const parts = String(t).toUpperCase().split(/[^A-Z0-9\u4e00-\u9fff]+/).filter(Boolean);
    for (const part of (parts.length ? parts : [String(t).toUpperCase()])) {
      if (SHOE_TAGS.has(part)) return true;
    }
  }
  return false;
}

const EU_RANGE_LABEL = /\d{2}(?:\.\d)?\s*[-–—~/～至]\s*\d{2}(?:\.\d)?/;

function selectedEuSet(payload) {
  const srcs = [payload, payload.scraped, payload.variantEdits].filter(Boolean);
  for (const src of srcs) {
    if (!Array.isArray(src.shoeEuSizes) || !src.shoeEuSizes.length) continue;
    const nums = new Set(src.shoeEuSizes.map(Number).filter(Number.isFinite));
    if (nums.size) return (eu) => nums.has(eu);
  }
  for (const src of srcs) {
    if (src.shoeEuMin == null || src.shoeEuMax == null) continue;
    const min = Number(src.shoeEuMin);
    const max = Number(src.shoeEuMax);
    if (Number.isFinite(min) && Number.isFinite(max)) return (eu) => eu >= min && eu <= max;
  }
  return null;
}

/**
 * Split range supplier sizes ("35-36", "37~38码") into one EU size each, keeping only the
 * EU sizes the person picked in the plugin (shoeEuSizes, else shoeEuMin..shoeEuMax).
 * Run before custom-size injection and applyMarketShoeSizes. Safe to call twice.
 */
export function expandShoeSizeRanges(payload) {
  if (!payload || payload._shoe_ranges_split || payload._shoe_market) return { applied: false };
  const tags = payload.tags || payload.stage1?.tags || [];
  const category = [payload.category, payload.category_path, payload.stage1?.category].filter(Boolean).join(' ');
  if (!detectShoeListing(tags) && !/SHOES|FOOTWEAR/i.test(category)) return { applied: false };
  const opts = payload.shopifyOptions || [];
  const sizeIdx = opts.findIndex((o) => isSizeOptionName(o.name || ''));
  if (sizeIdx < 0 || !Array.isArray(payload.variantCombinations) || !payload.variantCombinations.length) {
    return { applied: false };
  }
  const keep = selectedEuSet(payload);
  const fmt = (n) => String(n);
  const out = [];
  const seen = new Set();
  let any = false;
  for (const combo of payload.variantCombinations) {
    const parts = [...(combo.optionValues || [])];
    const label = String(parts[sizeIdx] ?? '');
    const eus = EU_RANGE_LABEL.test(label) ? parseSupplierLabelToEuSizes(label) : [];
    if (eus.length < 2) {
      const key = parts.join('\0');
      if (!seen.has(key)) { seen.add(key); out.push(combo); }
      continue;
    }
    any = true;
    for (const eu of eus) {
      if (keep && !keep(eu)) continue;
      const next = parts.slice();
      next[sizeIdx] = fmt(eu);
      const key = next.join('\0');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        ...combo,
        optionValues: next,
        label: next.filter(Boolean).join(' / '),
        skuId: combo.skuId ? `${combo.skuId}-eu${fmt(eu)}` : `eu${fmt(eu)}`,
        ...(combo.id ? { id: `${combo.id}-eu${fmt(eu)}` } : {}),
        _range_from: label,
      });
    }
  }
  if (!any) return { applied: false };
  const values = [];
  const seenVal = new Set();
  for (const c of out) {
    const v = String((c.optionValues || [])[sizeIdx] ?? '');
    if (!v || seenVal.has(v)) continue;
    seenVal.add(v);
    values.push({ name: v, value: v });
  }
  values.sort((a, b) => (parseFloat(a.value) || 0) - (parseFloat(b.value) || 0));
  opts[sizeIdx] = { ...opts[sizeIdx], values };
  payload.shopifyOptions = opts;
  payload.variantCombinations = out;
  payload._shoe_ranges_split = true;
  return { applied: true, count: out.length };
}

/**
 * Rewrite EU/CN shoe sizes on the stored options and combinations for this shop.
 * US shops get Size (US) half sizes; UK shops get Size (UK). Safe to call twice.
 */
export function applyMarketShoeSizes(payload, store = {}) {
  if (!payload || payload._shoe_market) return { applied: false };
  const tags = payload.tags || payload.stage1?.tags || [];
  const category = [payload.category, payload.category_path, payload.stage1?.category].filter(Boolean).join(' ');
  if (!detectShoeListing(tags) && !/SHOES|FOOTWEAR/i.test(category)) return { applied: false };
  const opts = payload.shopifyOptions || [];
  const sizeIdx = opts.findIndex((o) => isSizeOptionName(o.name || ''));
  if (sizeIdx < 0 || !Array.isArray(payload.variantCombinations) || !payload.variantCombinations.length) {
    return { applied: false };
  }
  const market = String(store.market || '').toUpperCase() === 'UK' ? 'UK' : 'US';
  const blob = [...tags, category].join(' ').toUpperCase();
  const gender = /\bMEN\b/.test(blob) && !/\bWOMEN\b/.test(blob) ? 'men' : 'women';
  const chart = gender === 'men' ? SHOE_SIZE_CHART_MEN : SHOE_SIZE_CHART_WOMEN;
  const expanded = [];
  const seen = new Set();
  let any = false;
  for (const combo of payload.variantCombinations) {
    const parts = [...(combo.optionValues || [])];
    const eu = parseCnSize(parts[sizeIdx]);
    const pair = eu != null ? chart[Math.round(eu)] : null;
    if (!pair) {
      if (eu != null) {
        // Recognized EU/CN size not on this store's chart → drop
        continue;
      }
      // Non-EU label (e.g., "One Size", "M") → keep as-is
      const key = parts.join('\0');
      if (!seen.has(key)) { seen.add(key); expanded.push(combo); }
      continue;
    }
    any = true;
    for (const us of pair) {
      const label = market === 'UK' ? fmtSize(gender === 'men' ? us - 1 : us - 2) : fmtSize(us);
      const nextParts = parts.slice();
      nextParts[sizeIdx] = label;
      const key = nextParts.join('\0');
      if (seen.has(key)) continue;
      seen.add(key);
      expanded.push({
        ...combo,
        optionValues: nextParts,
        label: nextParts.filter(Boolean).join(' / '),
        skuId: combo.skuId ? `${combo.skuId}-${market}${label}` : `${market}${label}`,
      });
    }
  }
  if (!any) return { applied: false };
  const sizeValues = [];
  const seenSize = new Set();
  for (const combo of expanded) {
    const size = String((combo.optionValues || [])[sizeIdx] || '');
    if (!size || seenSize.has(size)) continue;
    seenSize.add(size);
    sizeValues.push({ name: size, value: size });
  }
  sizeValues.sort((a, b) => parseFloat(a.value) - parseFloat(b.value));
  opts[sizeIdx] = { ...opts[sizeIdx], name: market === 'UK' ? 'Size (UK)' : 'Size (US)', values: sizeValues };
  payload.shopifyOptions = opts;
  payload.variantCombinations = expanded;
  payload._shoe_market = market;
  payload._shoe_gender = gender;
  return { applied: true, market, gender, count: expanded.length };
}

/**
 * Parse a raw CN/EU shoe size string → EU float, or null.
 * Handles: "38", "EU38", "CN38", "38码", "38.5", "38 yards" (1688 machine translation of 码)
 */
export function parseCnSize(raw) {
  let s = String(raw || '').trim();
  // Strip prefix
  s = s.replace(/^(EU|CN|码号|SIZE|尺码)\s*/i, '');
  // Strip suffix: 码, yards (1688 translate renders 码 as "yards")
  s = s.replace(/\s*yards$/i, '').replace(/码$/, '');
  s = s.trim();
  const range = s.match(/^(\d{2}(?:\.\d)?)\s*[-–—~/～至]\s*(\d{2}(?:\.\d)?)/);
  if (range) {
    const n = parseFloat(range[1]);
    if (Number.isFinite(n) && n >= 20 && n <= 50) return n;
  }
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return null;
  if (n < 20 || n > 50) return null;
  return n;
}

/** Format a size for display: drop ".0" but keep ".5". */
function fmtSize(n) {
  return n % 1 === 0 ? String(n) : n.toFixed(1);
}

/**
 * Expand shoe variants to market-appropriate half-sizes.
 * Each CN/EU size → 2 variants (one per US half-size).
 *
 * @param {Object[]} variants - parsed variant objects {color, size, sku_id, costCny, weightG, imageUrl, rawColor}
 * @param {'US'|'UK'|'DE'|'CA'} market
 * @param {'women'|'men'} gender
 * @param {string} offerId - for SKU prefix
 * @returns {Object[]} expanded variant list (may be empty)
 */
export function expandShoeVariants(variants, market = 'US', gender = 'women', offerId = '') {
  const chart = gender === 'men' ? SHOE_SIZE_CHART_MEN : SHOE_SIZE_CHART_WOMEN;
  const isUk = String(market).toUpperCase() === 'UK';
  const isEu = String(market).toUpperCase() === 'DE';
  const mkt = String(market).toUpperCase() === 'CA' ? 'US' : String(market).toUpperCase();

  const expanded = [];
  const seen = new Set(); // dedupe color+size

  for (const v of variants) {
    const eu = parseCnSize(v.size);
    if (eu == null) continue;
    const usSizes = chart[eu];
    if (!usSizes) continue;

    for (const us of usSizes) {
      let label;
      if (isEu) {
        label = fmtSize(eu);
      } else if (isUk) {
        const uk = gender === 'men' ? us - 1 : us - 2;
        label = fmtSize(uk);
      } else {
        label = fmtSize(us);
      }

      const key = `${v.color}|${label}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const skuSuffix = isEu ? `EU${fmtSize(eu)}` : `${mkt}${label}`;
      const newSkuId = v.sku_id ? `${v.sku_id}-${skuSuffix}` : skuSuffix;

      expanded.push({ ...v, size: label, sku_id: newSkuId, _eu: eu, _us: us });
    }
  }

  // Sort: colour name alphabetically, then size numerically
  expanded.sort((a, b) => {
    const colorCmp = String(a.color).localeCompare(String(b.color));
    if (colorCmp !== 0) return colorCmp;
    return parseFloat(a.size) - parseFloat(b.size);
  });

  return expanded;
}

// ── Backward-compatible helpers (used by old tests) ───────────────────────────

/** Returns the US sizes for a list of raw EU sizes (one per input). */
export function expandShoeVariantsToUs(rawSizes, market = 'US', gender = 'women') {
  const chart = gender === 'men' ? SHOE_SIZE_CHART_MEN : SHOE_SIZE_CHART_WOMEN;
  const isUk = String(market).toUpperCase() === 'UK';
  const isEu = String(market).toUpperCase() === 'DE';
  const result = [];
  for (const raw of rawSizes) {
    const eu = parseCnSize(raw);
    if (eu == null) continue;
    const usSizes = chart[eu];
    if (!usSizes) continue;
    for (const us of usSizes) {
      let label;
      if (isEu) { label = `${fmtSize(eu)} EU`; }
      else if (isUk) { label = `${fmtSize(us - (gender === 'men' ? 1 : 2))} UK`; }
      else { label = `${fmtSize(us)} US`; }
      result.push({ eu, us, label });
    }
  }
  return result;
}

/** Returns expanded size info if input variants look like EU shoe sizes, else null. */
/** Compact size run for UI, e.g. US 5–11, UK 3–9, EU 36–42. */
export function shoeSizeRangeSummary(payload, store = {}, stage1 = {}) {
  const tags = payload?.tags || stage1?.tags || [];
  if (!detectShoeListing(tags)) return null;
  const sizeOpt = (payload?.shopifyOptions || []).find((o) => isSizeOptionName(o.name || ''));
  const rawSizes = (sizeOpt?.values || []).map((v) => String(v.name || v.value || '').trim()).filter(Boolean);
  if (!rawSizes.length) {
    const fromVariants = [...new Set((payload?.variants || stage1?.variants || []).map((v) => v.size).filter(Boolean))];
    rawSizes.push(...fromVariants);
  }
  const nums = rawSizes.map((s) => parseFloat(String(s).replace(/[^\d.]/g, ''))).filter((n) => Number.isFinite(n));
  if (!nums.length) return null;
  nums.sort((a, b) => a - b);
  const min = fmtSize(nums[0]);
  const max = fmtSize(nums[nums.length - 1]);
  const market = String(store.market || 'US').toUpperCase();
  const gender = String(stage1?.gender || payload?.tags?.find((t) => /^(women|men)$/i.test(t)) || 'women').toLowerCase();
  let prefix = 'US';
  if (market === 'UK') prefix = 'UK';
  else if (market === 'DE' || market === 'EU') prefix = 'EU';
  else if (market === 'CA') prefix = 'US';
  return {
    display: `${prefix} ${min}–${max}`,
    prefix,
    min,
    max,
    gender,
  };
}

export function tryExpandShoeVariants(variants, market = 'US', gender = 'women') {
  if (!Array.isArray(variants) || !variants.length) return null;
  const euCounts = variants.filter((v) => parseCnSize(v.size) != null).length;
  if (euCounts < Math.ceil(variants.length * 0.6)) return null;
  const chart = gender === 'men' ? SHOE_SIZE_CHART_MEN : SHOE_SIZE_CHART_WOMEN;
  const isUk = String(market).toUpperCase() === 'UK';
  const isEu = String(market).toUpperCase() === 'DE';
  return variants.map((v) => {
    const eu = parseCnSize(v.size);
    if (eu == null) return { originalSize: v.size, eu: null, us: null, label: v.size };
    const usSizes = chart[eu];
    if (!usSizes) return { originalSize: v.size, eu, us: null, label: v.size };
    const us = usSizes[0];
    let label;
    if (isEu) { label = `${fmtSize(eu)} EU`; }
    else if (isUk) { label = `${fmtSize(us - (gender === 'men' ? 1 : 2))} UK`; }
    else { label = `${fmtSize(us)} US`; }
    return { originalSize: v.size, eu, us, label };
  });
}
