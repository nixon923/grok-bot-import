/**
 * Import v2 — per-store locale helpers.
 * Deterministic (no AI). Tested with goldens.
 */

// ---------------------------------------------------------------------------
// Option labels
// ---------------------------------------------------------------------------

/** Returns the localized Shopify option names for a store's rules. */
export function optionLabels(storeRules) {
  return {
    size: storeRules?.size_option_label || 'Size',
    color: storeRules?.color_option_label || 'Color',
  };
}

// ---------------------------------------------------------------------------
// Colour / variant dictionaries
// ---------------------------------------------------------------------------

const EN_COLOUR_CLEANUP = {
  'army green': 'Olive',
  'dark green': 'Forest',
  'light green': 'Sage',
  'grass green': 'Green',
  green: 'Olive',
  'wine red': 'Wine',
  'dark red': 'Burgundy',
  'light blue': 'Sky Blue',
  'royal blue': 'Royal Blue',
  'navy blue': 'Navy',
  navy: 'Navy',
  'dark blue': 'Navy',
  'sky blue': 'Sky Blue',
  'rose red': 'Rose',
  'light pink': 'Blush',
  'dark grey': 'Charcoal',
  'light grey': 'Light Grey',
  grey: 'Grey',
  gray: 'Grey',
  'dark gray': 'Charcoal',
  'light gray': 'Light Grey',
  beige: 'Beige',
  'off white': 'Cream',
  'off-white': 'Cream',
  camel: 'Camel',
  khaki: 'Khaki',
  apricot: 'Apricot',
  'coffee': 'Coffee',
  'dark coffee': 'Espresso',
  'milk white': 'Ivory',
  'rice white': 'Ivory',
  'fluorescent green': 'Lime',
  'lake blue': 'Teal',
  'bean paste': 'Mauve',
};

const DE_COLOUR = {
  black: 'Schwarz',
  white: 'Weiß',
  red: 'Rot',
  blue: 'Blau',
  green: 'Grün',
  yellow: 'Gelb',
  pink: 'Rosa',
  purple: 'Lila',
  orange: 'Orange',
  brown: 'Braun',
  grey: 'Grau',
  gray: 'Grau',
  beige: 'Beige',
  navy: 'Marineblau',
  olive: 'Oliv',
  cream: 'Creme',
  camel: 'Kamel',
  khaki: 'Khaki',
  burgundy: 'Burgund',
  wine: 'Weinrot',
  charcoal: 'Anthrazit',
  ivory: 'Elfenbein',
  teal: 'Petrol',
  coral: 'Koralle',
  mint: 'Mint',
  mauve: 'Mauve',
  sage: 'Salbei',
  forest: 'Waldgrün',
  rose: 'Rosé',
  blush: 'Puderrosa',
  apricot: 'Aprikose',
  coffee: 'Kaffee',
  espresso: 'Espresso',
};

const SIZE_LABELS = {
  de: {
    'one size': 'Einheitsgröße',
    'free size': 'Einheitsgröße',
  },
};

/**
 * Translate a variant colour/size name.
 * Uses learned aliases first, then the built-in dictionary.
 * @param {string} name  - raw variant part (e.g. "army green", "Black", "M")
 * @param {string} lang  - 'en' | 'en-GB' | 'de'
 * @param {Object[]} learnedAliases - [{before, after}] from learn_rules
 * @returns {string}
 */
export function translateVariant(name, lang = 'en', learnedAliases = []) {
  if (!name) return name;
  const trimmed = String(name).trim();
  const lower = trimmed.toLowerCase();

  // Learned aliases always win
  for (const alias of learnedAliases) {
    if (alias.before && lower === alias.before.toLowerCase()) {
      return alias.after;
    }
  }

  // English cleanup (applies to en, en-GB)
  if (lang === 'en' || lang === 'en-GB') {
    const cleaned = EN_COLOUR_CLEANUP[lower];
    if (cleaned) return cleaned;
    // Title-case if all lower
    if (trimmed === lower && /^[a-z]/.test(trimmed)) {
      return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
    }
    return trimmed;
  }

  // German
  if (lang === 'de') {
    const sizeLabel = SIZE_LABELS.de[lower];
    if (sizeLabel) return sizeLabel;
    // First apply English cleanup to normalize, then translate
    const enNorm = EN_COLOUR_CLEANUP[lower] || trimmed;
    const deColour = DE_COLOUR[enNorm.toLowerCase()];
    if (deColour) return deColour;
    return enNorm;
  }

  return trimmed;
}

// ---------------------------------------------------------------------------
// Shoe size conversion charts
// ---------------------------------------------------------------------------

/** Women's shoe size conversion data. */
const WOMEN_SIZES = [
  { eu: 35, uk: 2.5, us: 5 },
  { eu: 35.5, uk: 3, us: 5.5 },
  { eu: 36, uk: 3.5, us: 6 },
  { eu: 37, uk: 4, us: 6.5 },
  { eu: 37.5, uk: 4.5, us: 7 },
  { eu: 38, uk: 5, us: 7.5 },
  { eu: 38.5, uk: 5.5, us: 8 },
  { eu: 39, uk: 6, us: 8.5 },
  { eu: 40, uk: 6.5, us: 9 },
  { eu: 41, uk: 7.5, us: 9.5 },
  { eu: 42, uk: 8, us: 10 },
  { eu: 43, uk: 9, us: 11 },
];

/** Men's shoe size conversion data. */
const MEN_SIZES = [
  { eu: 39, uk: 5.5, us: 6.5 },
  { eu: 40, uk: 6, us: 7 },
  { eu: 41, uk: 7, us: 8 },
  { eu: 42, uk: 7.5, us: 8.5 },
  { eu: 42.5, uk: 8, us: 9 },
  { eu: 43, uk: 8.5, us: 9.5 },
  { eu: 44, uk: 9.5, us: 10.5 },
  { eu: 45, uk: 10.5, us: 11.5 },
  { eu: 46, uk: 11, us: 12 },
  { eu: 47, uk: 12, us: 13 },
];

/**
 * Build a shoe size conversion table.
 * @param {number[]} sizes - EU sizes from the supplier
 * @param {'EU'|'UK'|'US'} from - source system (almost always EU from 1688)
 * @param {'EU'|'UK'|'US'} to - store's size_system
 * @param {'women'|'men'} gender
 * @returns {{ headers: string[], rows: (string|number)[][] }}
 */
export function shoeChart(sizes, from = 'EU', to = 'US', gender = 'women') {
  const table = gender === 'men' ? MEN_SIZES : WOMEN_SIZES;
  const systems = ['EU', 'UK', 'US'];
  // Store's system first, then the rest
  const ordered = [to, ...systems.filter((s) => s !== to)];

  const rows = [];
  for (const size of sizes) {
    const num = Number(size);
    if (!Number.isFinite(num)) continue;
    const match = table.find((r) => r[from.toLowerCase()] === num);
    if (!match) {
      // Best effort: include the source size, blanks for others
      const row = ordered.map((s) => (s === from ? num : '—'));
      rows.push(row);
    } else {
      rows.push(ordered.map((s) => match[s.toLowerCase()]));
    }
  }

  return { headers: ordered, rows };
}

// ---------------------------------------------------------------------------
// V2 SKU helpers
// ---------------------------------------------------------------------------

/**
 * Product-level SKU from 1688 offer ID.
 * @param {string} offerId - e.g. "738291456"
 * @returns {string}
 */
export function productSku(offerId) {
  return String(offerId || '').trim();
}

/**
 * Variant-level SKU.
 * @param {string} offerId
 * @param {string|null} supplierSkuId - from the supplier if known
 * @param {number} index - 1-based fallback
 * @returns {string}
 */
export function variantSku(offerId, supplierSkuId, index = 1) {
  const base = productSku(offerId);
  if (!base) return '';
  if (supplierSkuId && String(supplierSkuId).trim()) {
    return `${base}-${String(supplierSkuId).trim()}`;
  }
  return `${base}-${index}`;
}

/**
 * Spy SKU for competitor items without a 1688 source.
 * @param {string} domain - short domain, e.g. "competitor-store.com"
 * @param {string} handle - product handle
 * @returns {string}
 */
export function spySku(domain, handle) {
  const short = String(domain || '').replace(/^www\./, '').split('.')[0] || 'spy';
  const hash = simpleHash(String(handle || ''));
  return `SPY-${short}-${hash}`;
}

/** Simple 6-char hex hash for spy SKUs. */
function simpleHash(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(16).padStart(6, '0').slice(0, 6);
}

/**
 * Metafields for a v2 Shopify product.
 * @param {string} offerId
 * @param {string} supplierUrl
 * @returns {Array<{namespace: string, key: string, value: string, type: string}>}
 */
export function v2Metafields(offerId, supplierUrl) {
  const fields = [];
  if (offerId) {
    fields.push({ namespace: 'moar', key: 'offer_id', value: String(offerId), type: 'single_line_text_field' });
  }
  if (supplierUrl) {
    fields.push({ namespace: 'moar', key: 'supplier_url', value: String(supplierUrl), type: 'url' });
  }
  return fields;
}
