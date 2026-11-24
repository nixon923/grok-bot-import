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

// Chinese → English colour translation (common 1688 / AliExpress names).
export const CN_COLOUR = {
  '黑色': 'Black', '黑': 'Black', '亮面黑': 'Glossy Black', '哑光黑': 'Matte Black',
  '白色': 'White', '白': 'White', '米白': 'Ivory', '奶白': 'Cream',
  '红色': 'Red', '红': 'Red', '酒红': 'Wine', '枣红': 'Burgundy', '玫红': 'Rose',
  '蓝色': 'Blue', '蓝': 'Blue', '深蓝': 'Navy', '浅蓝': 'Sky Blue', '宝蓝': 'Royal Blue', '湖蓝': 'Teal',
  '绿色': 'Green', '绿': 'Green', '军绿': 'Green', '墨绿': 'Forest', '浅绿': 'Sage', '草绿': 'Green',
  '黄色': 'Yellow', '黄': 'Yellow',
  '粉色': 'Pink', '粉': 'Pink', '浅粉': 'Blush', '粉红': 'Pink',
  '紫色': 'Purple', '紫': 'Purple',
  '橙色': 'Orange', '橙': 'Orange',
  '棕色': 'Brown', '棕': 'Brown', '咖啡色': 'Coffee', '咖啡': 'Coffee', '深咖': 'Espresso',
  '灰色': 'Grey', '灰': 'Grey', '深灰': 'Charcoal', '浅灰': 'Light Grey',
  '米色': 'Beige', '杏色': 'Apricot', '卡其': 'Khaki', '卡其色': 'Khaki',
  '驼色': 'Camel', '焦糖色': 'Caramel', '焦糖': 'Caramel',
  '银色': 'Silver', '金色': 'Gold', '香槟': 'Champagne', '香槟色': 'Champagne',
  '藏青': 'Navy', '藏蓝': 'Navy', '天蓝': 'Sky Blue',
  '豆沙': 'Mauve', '豆沙色': 'Mauve',
  '裸色': 'Nude', '裸粉': 'Nude Pink',
  '透明': 'Clear', '彩色': 'Multicolor',
  '加绒': 'Fleece-Lined', '加绒黑': 'Fleece-Lined Black', '加绒棕': 'Fleece-Lined Brown',
};

// ---------------------------------------------------------------------------
// CN → EN keyword map (§6 — for 1688 title keywords)
// ---------------------------------------------------------------------------

export const CN_KEYWORD_MAP = {
  '真皮': 'Genuine Leather',
  '英伦风': 'British Style',
  '厚底': 'Platform',
  '松糕': 'Platform',
  '乐福鞋': 'Loafers',
  '学院风': 'Preppy',
  '套脚': 'Slip-On',
  '加绒': 'Fleece-Lined',
  '玛丽珍': 'Mary Jane',
  '增高': 'Height-Boosting',
  '冬季': 'Winter',
  '冬款': 'Winter',
  '秋冬': 'Fall Winter',
  '单鞋': 'Flats',
  '高跟': 'High Heel',
  '低跟': 'Low Heel',
  '粗跟': 'Chunky Heel',
  '细跟': 'Stiletto',
  '方头': 'Square Toe',
  '尖头': 'Pointed Toe',
  '圆头': 'Round Toe',
  '一字带': 'Ankle Strap',
  '鱼嘴': 'Peep Toe',
  '穆勒': 'Mule',
  '拖鞋': 'Slides',
  '凉鞋': 'Sandals',
  '靴子': 'Boots',
  '短靴': 'Ankle Boots',
  '长靴': 'Knee-High Boots',
  '雪地靴': 'Snow Boots',
  '马丁靴': 'Combat Boots',
  '运动鞋': 'Sneakers',
  '帆布鞋': 'Canvas Shoes',
  '皮鞋': 'Leather Shoes',
  '豆豆鞋': 'Driving Moccasins',
  '牛皮': 'Cowhide Leather',
  '羊皮': 'Sheepskin Leather',
  '漆皮': 'Patent Leather',
  '绒面': 'Suede',
  '磨砂': 'Suede',
  '绒毛': 'Fleece-Lined',
  '毛绒': 'Fleece-Lined',
};

/**
 * Translate an array of 1688 title keywords to English.
 * @param {string[]} keywords - raw Chinese keywords
 * @returns {string[]}
 */
export function translateKeywords(keywords) {
  if (!Array.isArray(keywords)) return [];
  const result = [];
  const seen = new Set();
  for (const kw of keywords) {
    const en = CN_KEYWORD_MAP[kw] || kw;
    const lower = en.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      result.push(en);
    }
  }
  return result;
}

const EN_COLOUR_CLEANUP = {
  'army green': 'Green',
  'olive green': 'Green',
  olive: 'Green',
  'dark green': 'Forest',
  'light green': 'Sage',
  'grass green': 'Green',
  green: 'Green',
  'wine red': 'Burgundy',
  wine: 'Burgundy',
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
  apricot: 'Beige',
  coffee: 'Brown',
  'dark coffee': 'Espresso',
  'milk white': 'Ivory',
  'rice white': 'Ivory',
  'fluorescent green': 'Lime',
  'lake blue': 'Teal',
  'bean paste': 'Mauve',
  'plus velvet': 'Fleece-Lined',
  'velvet': 'Fleece-Lined',
  'plush': 'Fleece-Lined',
  'fleece lined': 'Fleece-Lined',
  'fleece-lined': 'Fleece-Lined',
  'with fleece': 'Fleece-Lined',
  'lined': 'Lined',
};

const EN_COMPOUND_MODIFIER_MAP = {
  'plus velvet': 'Fleece-Lined',
  'with velvet': 'Fleece-Lined',
  'velvet': 'Fleece-Lined',
  'plush': 'Fleece-Lined',
  'fleece lined': 'Fleece-Lined',
  'fleece-lined': 'Fleece-Lined',
  'with fleece': 'Fleece-Lined',
  'padded': 'Padded',
  'quilted': 'Quilted',
  'lined': 'Lined',
};

function titleCase(s) {
  return String(s || '').replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Normalize an English colour string that may contain parenthetical modifiers,
 * e.g. "Bright black (plus velvet)" → "Glossy Black Fleece-Lined"
 * "Matte black" → "Matte Black"
 */
function normalizeEnCompound(name) {
  let s = String(name || '').trim();
  // Extract parenthetical modifier
  const parenMatch = s.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  if (parenMatch) {
    const base = parenMatch[1].trim();
    const modifier = parenMatch[2].trim().toLowerCase();
    const mappedMod = EN_COMPOUND_MODIFIER_MAP[modifier];
    const baseClean = EN_COLOUR_CLEANUP[base.toLowerCase()] || titleCase(base);
    return mappedMod ? `${baseClean} ${mappedMod}` : `${baseClean} ${titleCase(modifier)}`;
  }
  // Plain cleanup
  const lower = s.toLowerCase();
  if (EN_COLOUR_CLEANUP[lower]) return EN_COLOUR_CLEANUP[lower];
  return titleCase(s);
}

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
const CN_MODIFIERS = new Set(['Fleece-Lined']);
const CN_KEYS_BY_LENGTH = Object.keys(CN_COLOUR).sort((a, b) => b.length - a.length);

/** Strip brackets / separators so 亮面黑（加绒） and 亮面黑加绒 compare equal. */
export function normalizeCnVariant(name) {
  return String(name || '').replace(/[（）()【】\[\]{}「」\s+＋/、,，\-_·]/g, '').trim();
}

/**
 * Translate a Chinese colour made of known pieces (longest match first).
 * Returns null unless every Chinese character is covered, so nothing half-translated slips through.
 */
export function translateCnCompound(name) {
  const s = normalizeCnVariant(name);
  if (!s) return null;
  const colours = [];
  const modifiers = [];
  let i = 0;
  while (i < s.length) {
    const key = CN_KEYS_BY_LENGTH.find((k) => s.startsWith(k, i));
    if (key) {
      const en = CN_COLOUR[key];
      (CN_MODIFIERS.has(en) ? modifiers : colours).push(en);
      i += key.length;
      continue;
    }
    // Keep ASCII letters/digits (e.g. model codes) as-is
    const m = /^[A-Za-z0-9.]+/.exec(s.slice(i));
    if (m) { colours.push(m[0]); i += m[0].length; continue; }
    return null;
  }
  const parts = [...new Set([...colours, ...modifiers])];
  return parts.length ? parts.join(' ') : null;
}

export function stripColourWord(name) {
  return String(name || '')
    .replace(/颜色/g, ' ')
    .replace(/\bcolou?rs?\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function translateVariant(name, lang = 'en', learnedAliases = []) {
  if (!name) return name;
  const trimmed = stripColourWord(name);
  const lower = trimmed.toLowerCase();

  // Learned aliases always win
  for (const alias of learnedAliases) {
    if (alias.before && lower === alias.before.toLowerCase()) {
      return alias.after;
    }
  }

  // Chinese → English (any target language starts from English)
  const cnMatch = CN_COLOUR[trimmed];
  if (cnMatch) {
    if (lang === 'de') {
      const deColour = DE_COLOUR[cnMatch.toLowerCase()];
      if (deColour) return deColour;
    }
    return cnMatch;
  }

  // Compound Chinese colour names, e.g. 亮面黑（加绒） → Glossy Black Fleece-Lined
  if (/[\u3400-\u9fff]/.test(trimmed)) {
    const compound = translateCnCompound(trimmed);
    if (compound) {
      if (lang === 'de') {
        const deColour = DE_COLOUR[compound.toLowerCase()];
        if (deColour) return deColour;
      }
      return compound;
    }
  }

  // English compound normalizer (parenthetical modifiers from 1688 machine translate)
  if ((lang === 'en' || lang === 'en-GB') && /\(/.test(trimmed)) {
    return normalizeEnCompound(trimmed);
  }

  // English cleanup (applies to en, en-GB)
  if (lang === 'en' || lang === 'en-GB') {
    const cleaned = EN_COLOUR_CLEANUP[lower];
    if (cleaned) return cleaned;
    // Title-case if all lower (e.g. "matte black" → "Matte Black")
    if (trimmed === lower && /^[a-z]/.test(trimmed)) {
      return titleCase(trimmed);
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
