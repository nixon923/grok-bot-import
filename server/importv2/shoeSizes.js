/**
 * Shoe size expansion for Import v2.
 * CN/EU sizes → US half-sizes (women) or whole-sizes (men).
 * Market-aware: US stores use "SIZE (US)", UK stores use "SIZE (UK)".
 */

// EU → US women half-size (standard Mondopoint table)
const EU_TO_US_WOMEN = {
  34: 4, 34.5: 4.5, 35: 5, 35.5: 5.5, 36: 6, 36.5: 6.5,
  37: 7, 37.5: 7.5, 38: 8, 38.5: 8.5, 39: 9, 39.5: 9.5,
  40: 10, 40.5: 10.5, 41: 11, 41.5: 11.5, 42: 12,
};

// EU → US men whole-size
const EU_TO_US_MEN = {
  38: 5, 38.5: 5.5, 39: 6, 39.5: 6.5, 40: 7, 40.5: 7.5,
  41: 8, 41.5: 8.5, 42: 9, 42.5: 9.5, 43: 10, 43.5: 10.5,
  44: 11, 44.5: 11.5, 45: 12, 45.5: 12.5, 46: 13, 47: 14,
};

// EU → UK (men and women share this offset: UK = EU - 33 for women, EU - 34 for men approximately)
// Use the standard: UK women = US - 1.5, UK men = US - 0.5
function usToUkWomen(us) { return Math.round((us - 1.5) * 2) / 2; }
function usToUkMen(us) { return Math.round((us - 0.5) * 2) / 2; }

// Tags that indicate a shoe product
const SHOE_TAGS = new Set([
  'SHOES', 'SHOE', 'FOOTWEAR', 'HEELS', 'SANDALS', 'FLATS', 'SNEAKERS',
  'BOOTS', 'LOAFERS', 'PUMPS', 'MULES', 'WEDGES', 'PLATFORMS',
  '鞋', '靴', '高跟鞋', '凉鞋', '运动鞋', '乐福鞋',
]);

/**
 * Returns true if the product's tags indicate it is a shoe/footwear listing.
 * @param {string[]} tags
 */
export function detectShoeListing(tags) {
  if (!Array.isArray(tags)) return false;
  for (const t of tags) {
    if (SHOE_TAGS.has(String(t).toUpperCase())) return true;
  }
  return false;
}

/**
 * Parse a raw size value that might be a CN/EU numeric shoe size.
 * Returns the EU float, or null if it cannot be identified as a shoe size.
 * Handles: "38", "EU38", "CN38", "38码", "38.5"
 * @param {string|number} raw
 * @returns {number|null}
 */
export function parseCnSize(raw) {
  const s = String(raw || '').trim().replace(/^(EU|CN|码号|SIZE|尺码)\s*/i, '').replace(/码$/, '');
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return null;
  // Reject sizes clearly not in shoe range (20–50)
  if (n < 20 || n > 50) return null;
  return n;
}

/**
 * Format a US size for display: drop ".0" but keep ".5".
 * @param {number} us
 */
function fmtSize(us) {
  return us % 1 === 0 ? String(us) : us.toFixed(1);
}

/**
 * Expand a list of raw CN/EU shoe size strings into Shopify-friendly size labels,
 * one per EU entry, using the market's preferred system.
 *
 * @param {(string|number)[]} rawSizes - e.g. ['35','36','37','38']
 * @param {'US'|'UK'|'DE'|'CA'} market
 * @param {'women'|'men'} gender
 * @returns {{ eu: number, label: string }[]}
 */
export function expandShoeVariantsToUs(rawSizes, market = 'US', gender = 'women') {
  const isUk = String(market).toUpperCase() === 'UK';
  const isEu = String(market).toUpperCase() === 'DE';
  const table = gender === 'men' ? EU_TO_US_MEN : EU_TO_US_WOMEN;
  const toUk = gender === 'men' ? usToUkMen : usToUkWomen;

  const result = [];
  for (const raw of rawSizes) {
    const eu = parseCnSize(raw);
    if (eu == null) continue;
    const us = table[eu];
    if (us == null) continue;

    let label;
    if (isEu) {
      label = `${fmtSize(eu)} EU`;
    } else if (isUk) {
      const uk = toUk(us);
      label = `${fmtSize(uk)} UK`;
    } else {
      label = `${fmtSize(us)} US`;
    }
    result.push({ eu, us, label });
  }
  return result;
}

/**
 * Given a set of variants (each with a `size` field), detect if they look like
 * EU/CN shoe sizes and return an expanded set with market-appropriate labels.
 * Returns null if the sizes don't look like shoe sizes.
 *
 * @param {{ size: string }[]} variants
 * @param {'US'|'UK'|'DE'|'CA'} market
 * @param {'women'|'men'} gender
 * @returns {{ originalSize: string, eu: number, us: number, label: string }[]|null}
 */
export function tryExpandShoeVariants(variants, market = 'US', gender = 'women') {
  if (!Array.isArray(variants) || !variants.length) return null;
  const sizesWithRaw = variants.map((v) => ({ raw: v.size, eu: parseCnSize(v.size) }));
  const validCount = sizesWithRaw.filter((s) => s.eu != null).length;
  // Require at least 60% parseable as EU sizes to trigger expansion
  if (validCount < Math.ceil(variants.length * 0.6)) return null;

  const isUk = String(market).toUpperCase() === 'UK';
  const isEu = String(market).toUpperCase() === 'DE';
  const table = gender === 'men' ? EU_TO_US_MEN : EU_TO_US_WOMEN;
  const toUk = gender === 'men' ? usToUkMen : usToUkWomen;

  return sizesWithRaw.map(({ raw, eu }) => {
    if (eu == null) return { originalSize: raw, eu: null, us: null, label: raw };
    const us = table[eu];
    if (us == null) return { originalSize: raw, eu, us: null, label: raw };
    let label;
    if (isEu) {
      label = `${fmtSize(eu)} EU`;
    } else if (isUk) {
      const uk = toUk(us);
      label = `${fmtSize(uk)} UK`;
    } else {
      label = `${fmtSize(us)} US`;
    }
    return { originalSize: raw, eu, us, label };
  });
}
