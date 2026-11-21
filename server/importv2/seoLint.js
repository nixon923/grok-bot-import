/**
 * Import v2 — SEO title lint (§12.3).
 * Rules enforce the SEO_TITLE_SIMPLE prompt strategy in code.
 * Returns pass/fail for each rule, with the first failing rule as the rejection reason.
 */

// ── Stop words (ignored for repeat detection) ──────────────────────────────

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'for', 'with', 'in', 'on', 'to', 'of', 'by', 'at', 'is', 'it',
  'as', 'up', 'out', 'from', 'into', 'over', 'that', 'this', 'but', 'not', 'so',
]);

// ── Product type nouns (core types for front-load check) ────────────────────

const PRODUCT_TYPE_NOUNS = [
  'Loafers', 'Loafer', 'Mary Jane', 'Boots', 'Boot', 'Sneakers', 'Sneaker',
  'Sandals', 'Sandal', 'Heels', 'Heel', 'Flats', 'Flat', 'Mules', 'Mule',
  'Oxfords', 'Oxford', 'Derby', 'Clogs', 'Clog', 'Espadrilles', 'Espadrille',
  'Slippers', 'Slipper', 'Pumps', 'Pump', 'Wedges', 'Wedge',
  'Dress', 'Dresses', 'Jacket', 'Jackets', 'Coat', 'Coats', 'Blazer', 'Blazers',
  'Sweater', 'Sweaters', 'Cardigan', 'Cardigans', 'Hoodie', 'Hoodies',
  'Skirt', 'Skirts', 'Pants', 'Trousers', 'Jeans', 'Shorts',
  'Blouse', 'Blouses', 'Top', 'Tops', 'Shirt', 'Shirts', 'T-Shirt',
  'Vest', 'Vests', 'Jumpsuit', 'Jumpsuits', 'Romper', 'Rompers',
  'Tote', 'Totes', 'Bag', 'Bags', 'Backpack', 'Backpacks',
  'Clutch', 'Wallet', 'Wallets', 'Crossbody', 'Handbag', 'Handbags',
  'Shoes', 'Shoe', 'Slip-On', 'Slip-Ons', 'Platform',
];
const PRODUCT_TYPE_SET = new Set(PRODUCT_TYPE_NOUNS.map((n) => n.toLowerCase()));

// ── Season words ────────────────────────────────────────────────────────────

const SEASON_WORDS = new Set([
  'winter', 'summer', 'spring', 'autumn', 'fall', 'seasonal', 'all-season',
]);

// ── Trend terms ─────────────────────────────────────────────────────────────

const TREND_TERMS = new Set([
  'trendy', 'fashionable', 'stylish', 'chic', 'aesthetic', 'minimalist', 'boho',
  'vintage', 'retro', 'classic', 'modern', 'contemporary', 'elegant',
]);

// ── Colour lexicon (common colour words to catch leakage) ───────────────────

const COLOUR_WORDS = new Set([
  'black', 'white', 'red', 'blue', 'green', 'yellow', 'pink', 'purple', 'orange',
  'brown', 'grey', 'gray', 'beige', 'cream', 'ivory', 'navy', 'burgundy', 'maroon',
  'tan', 'khaki', 'olive', 'teal', 'coral', 'gold', 'silver', 'rose', 'nude',
  'charcoal', 'camel', 'rust', 'mustard', 'lavender', 'lilac', 'sage', 'mint',
  'turquoise', 'aqua', 'mauve', 'plum', 'wine', 'champagne', 'blush',
  'matte black', 'glossy black', 'off-white', 'dark brown', 'light brown',
]);

// ── Size tokens ─────────────────────────────────────────────────────────────

const SIZE_RE = /\b(US|EU|UK)?\s?\d{1,2}(\.5)?\b/i;
const ALPHA_SIZES = new Set(['xs', 's', 'm', 'l', 'xl', '2xl', '3xl', '4xl', '5xl', 'xxl', 'xxxl']);

// ── Brand denylist ──────────────────────────────────────────────────────────

const BRAND_DENYLIST = new Set([
  'gucci', 'prada', 'chanel', 'dior', 'hermès', 'hermes', 'louis vuitton',
  'nike', 'adidas', 'ugg', 'dr. martens', 'dr martens', 'birkenstock',
  'skechers', 'zara', 'h&m', 'shein', 'lululemon', 'north face', 'the north face',
  'tech fleece', 'balenciaga', 'versace', 'fendi', 'valentino', 'ysl',
  'saint laurent', 'burberry', 'givenchy', 'bottega veneta', 'celine',
  'new balance', 'converse', 'vans', 'reebok', 'puma', 'asics',
  'timberland', 'clarks', 'steve madden', 'jimmy choo', 'manolo blahnik',
  'christian louboutin', 'stuart weitzman', 'tory burch', 'michael kors',
  'coach', 'kate spade', 'marc jacobs', 'tommy hilfiger', 'ralph lauren',
  'calvin klein', 'gap', 'old navy', 'uniqlo', 'asos', 'forever 21',
  'primark', 'mango', 'bershka', 'pull&bear', 'stradivarius',
]);

// ── Promo words (from SEO prompt) ───────────────────────────────────────────

const PROMO_WORDS = new Set([
  'sale', 'discount', 'cheap', 'best', 'buy', 'free', 'offer', 'deal', 'bargain',
  'clearance', 'promotion', 'hot', 'new arrival', 'limited', 'exclusive',
  'wholesale', 'dropship', 'dropshipping', 'aliexpress', '1688', 'taobao',
]);

// ── Attribute evidence words ────────────────────────────────────────────────

const ATTRIBUTE_WORDS = new Set([
  'leather', 'patent', 'suede', 'canvas', 'denim', 'silk', 'satin', 'velvet',
  'wool', 'cashmere', 'cotton', 'linen', 'nylon', 'mesh', 'knit', 'crochet',
  'fleece-lined', 'fleece', 'fur-lined', 'fur', 'shearling', 'quilted',
  'waterproof', 'water-resistant', 'breathable', 'non-slip', 'anti-slip',
  'height-boosting', 'platform', 'chunky', 'wedge', 'stiletto', 'block heel',
  'pointed toe', 'round toe', 'square toe', 'open toe', 'closed toe',
  'lace-up', 'buckle', 'zipper', 'zip', 'slip-on', 'elastic', 'strap',
  'ankle', 'knee-high', 'thigh-high', 'mid-calf', 'over-the-knee',
  'wide fit', 'narrow fit', 'comfort', 'orthopedic', 'arch support',
  'rubber sole', 'eva sole', 'memory foam',
  'embroidered', 'studded', 'rhinestone', 'beaded', 'fringe', 'tassel',
  'vintage', 'retro', 'classic', 'modern', 'minimalist',
  'winter', 'summer', 'spring', 'autumn', 'warm', 'lightweight',
]);

// ── CAPS exceptions ─────────────────────────────────────────────────────────

const CAPS_EXCEPTIONS = new Set(['US', 'USB', 'LED', 'UV', 'PU', 'EVA', 'TPR', 'UK', 'EU']);

// ── Light stemming ──────────────────────────────────────────────────────────

function stem(word) {
  const w = word.toLowerCase();
  // Simple plural removal: shoes→shoe, loafers→loafer, dresses→dress
  if (w.endsWith('ses') && w.length > 4) return w.slice(0, -2);
  if (w.endsWith('ies') && w.length > 4) return w.slice(0, -3) + 'y';
  if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) return w.slice(0, -1);
  return w;
}

// ── Tokenize ────────────────────────────────────────────────────────────────

function tokenize(title) {
  return title.split(/[\s,\-–—]+/).filter((t) => t.length > 0);
}

function contentTokens(title) {
  return tokenize(title).filter((t) => !STOP_WORDS.has(t.toLowerCase()));
}

// ═══════════════════════════════════════════════════════════════════════════
// Main lint function
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Lint an SEO title against all rules.
 * @param {string} title - the SEO title candidate
 * @param {Object} [opts]
 * @param {string} [opts.gender] - women/men/unisex/kids
 * @param {string} [opts.brandName] - the generated brand name
 * @param {string[]} [opts.variantColours] - English colour values for this product
 * @param {string[]} [opts.variantSizes] - size values
 * @param {string[]} [opts.evidence] - evidenced attribute words (from source title, keywords, variants)
 * @param {string[]} [opts.brandPool] - additional brand names to check
 * @param {string} [opts.storeName] - store name
 * @returns {{ valid: boolean, warn: boolean, reason: string|null, rules: Object[] }}
 */
export function lintSeoTitle(title, opts = {}) {
  const {
    gender, brandName, variantColours = [], variantSizes = [],
    evidence = [], brandPool = [], storeName,
  } = opts;

  const rules = [];
  const len = title.length;

  // ── Length ─────────────────────────────────────────────────────────────
  if (len < 90) {
    rules.push({ rule: 'length', pass: false, detail: `${len} chars (min 90)` });
  } else if (len > 120) {
    rules.push({ rule: 'length', pass: false, detail: `${len} chars (max 120)` });
  } else if (len > 110) {
    rules.push({ rule: 'length', pass: true, warn: true, detail: `${len} chars (warn: 111-120)` });
  } else {
    rules.push({ rule: 'length', pass: true, detail: `${len} chars` });
  }

  // ── Front-load ────────────────────────────────────────────────────────
  const first70 = title.slice(0, 70).toLowerCase();
  const hasProductType = PRODUCT_TYPE_NOUNS.some((n) => first70.includes(n.toLowerCase()));

  const genderPrefix = /^(Men's|Women's|Kids'|Unisex)\b/i;
  const needsGenderPrefix = gender && /^(women|men|kids)$/i.test(gender);
  const hasGenderPrefix = genderPrefix.test(title);

  if (!hasProductType) {
    rules.push({ rule: 'front_load', pass: false, detail: 'No product type in first 70 chars' });
  } else if (needsGenderPrefix && !hasGenderPrefix) {
    rules.push({ rule: 'front_load', pass: false, detail: `Missing ${gender}'s prefix` });
  } else {
    rules.push({ rule: 'front_load', pass: true });
  }

  // ── Repeats ───────────────────────────────────────────────────────────
  const tokens = contentTokens(title);
  const stemmed = tokens.map(stem);
  const stemCounts = {};
  for (const s of stemmed) {
    stemCounts[s] = (stemCounts[s] || 0) + 1;
  }
  const repeats = Object.entries(stemCounts).filter(([, c]) => c > 1).map(([w]) => w);
  if (repeats.length) {
    rules.push({ rule: 'repeats', pass: false, detail: `Repeated: ${repeats.join(', ')}` });
  } else {
    rules.push({ rule: 'repeats', pass: true });
  }

  // ── Stuffing ──────────────────────────────────────────────────────────
  const lowerTokens = tokens.map((t) => t.toLowerCase());
  const typeCount = lowerTokens.filter((t) => PRODUCT_TYPE_SET.has(t) || PRODUCT_TYPE_SET.has(stem(t))).length;
  const seasonCount = lowerTokens.filter((t) => SEASON_WORDS.has(t)).length;
  const trendCount = lowerTokens.filter((t) => TREND_TERMS.has(t)).length;
  const commaSegments = title.split(',').length;

  if (typeCount > 3 || seasonCount > 1 || trendCount > 1 || commaSegments > 6) {
    const reasons = [];
    if (typeCount > 3) reasons.push(`${typeCount} product-type nouns`);
    if (seasonCount > 1) reasons.push(`${seasonCount} season words`);
    if (trendCount > 1) reasons.push(`${trendCount} trend terms`);
    if (commaSegments > 6) reasons.push(`${commaSegments} comma segments`);
    rules.push({ rule: 'stuffing', pass: false, detail: reasons.join('; ') });
  } else {
    rules.push({ rule: 'stuffing', pass: true });
  }

  // ── Variant leakage (colour) ──────────────────────────────────────────
  const titleLower = title.toLowerCase();
  const allColours = [...COLOUR_WORDS, ...variantColours.map((c) => c.toLowerCase())];
  // Check colour words as whole words (avoid false positives like "platform" matching "plat")
  const colourMatch = allColours.find((c) => {
    const re = new RegExp(`\\b${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    return re.test(title);
  });
  if (colourMatch) {
    rules.push({ rule: 'variant_leakage', pass: false, detail: `Colour: ${colourMatch}` });
  } else {
    // Check sizes
    const sizeMatch = SIZE_RE.test(title) || lowerTokens.some((t) => ALPHA_SIZES.has(t));
    const sizeFromVariants = variantSizes.some((s) => titleLower.includes(s.toLowerCase()));
    if (sizeMatch || sizeFromVariants) {
      rules.push({ rule: 'variant_leakage', pass: false, detail: 'Size token found' });
    } else {
      rules.push({ rule: 'variant_leakage', pass: true });
    }
  }

  // ── Unsupported claim ─────────────────────────────────────────────────
  const evidenceLower = new Set();
  const evidenceTokens = new Set();
  for (const e of evidence) {
    const el = String(e || '').toLowerCase().trim();
    if (!el) continue;
    evidenceLower.add(el);
    for (const tok of el.split(/[\s,\-–—/]+/)) {
      if (tok) evidenceTokens.add(tok);
    }
  }
  const titleWords = titleLower.split(/[\s,\-–—]+/);
  const hasEvidenceFor = (attrLower) => {
    if (evidenceLower.has(attrLower)) return true;
    const parts = attrLower.split('-').filter(Boolean);
    if (parts.some((p) => evidenceTokens.has(p))) return true;
    for (const el of evidenceLower) {
      if (el.includes(attrLower) || attrLower.includes(el)) return true;
    }
    return false;
  };
  // Build multi-word attribute check
  const unsupported = [];
  for (const attr of ATTRIBUTE_WORDS) {
    const attrLower = attr.toLowerCase();
    if (titleLower.includes(attrLower) && !hasEvidenceFor(attrLower)) {
      const wordBoundary = new RegExp(`\\b${attrLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`);
      if (wordBoundary.test(titleLower) || titleLower.includes(attrLower)) {
        unsupported.push(attr);
      }
    }
  }
  if (unsupported.length) {
    rules.push({ rule: 'unsupported_claim', pass: false, detail: `Unsupported: ${unsupported.join(', ')}` });
  } else {
    rules.push({ rule: 'unsupported_claim', pass: true });
  }

  // ── Brands ────────────────────────────────────────────────────────────
  const brandMatch = [...BRAND_DENYLIST, ...brandPool.map((b) => b.toLowerCase())]
    .find((b) => titleLower.includes(b));
  const ownBrand = brandName && titleLower.includes(brandName.toLowerCase());
  const storeMatch = storeName && titleLower.includes(storeName.toLowerCase());
  if (brandMatch || ownBrand || storeMatch) {
    rules.push({ rule: 'brands', pass: false, detail: `Brand: ${brandMatch || brandName || storeName}` });
  } else {
    rules.push({ rule: 'brands', pass: true });
  }

  // ── Promo / format ────────────────────────────────────────────────────
  const promoMatch = [...PROMO_WORDS].find((p) => titleLower.includes(p));
  const capsWords = tokens.filter((t) => t === t.toUpperCase() && t.length > 1 && /^[A-Z]+$/.test(t) && !CAPS_EXCEPTIONS.has(t));
  const hasEmoji = /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u.test(title);
  const hasPoly = /\bpoly(ester)?\b/i.test(title);
  const hasPipe = title.includes('|');

  if (promoMatch || capsWords.length || hasEmoji || hasPoly || hasPipe) {
    const reasons = [];
    if (promoMatch) reasons.push(`promo: ${promoMatch}`);
    if (capsWords.length) reasons.push(`ALL CAPS: ${capsWords.join(', ')}`);
    if (hasEmoji) reasons.push('emoji');
    if (hasPoly) reasons.push('polyester');
    if (hasPipe) reasons.push('pipe');
    rules.push({ rule: 'promo_format', pass: false, detail: reasons.join('; ') });
  } else {
    rules.push({ rule: 'promo_format', pass: true });
  }

  // ── Summary ───────────────────────────────────────────────────────────
  const failed = rules.filter((r) => !r.pass);
  const warned = rules.filter((r) => r.warn);

  return {
    valid: failed.length === 0,
    warn: warned.length > 0,
    reason: failed[0]?.detail || null,
    rules,
  };
}

// Re-export for use in copyV2.js (validateSeoTitle already exists there)
export { BRAND_DENYLIST, PROMO_WORDS, COLOUR_WORDS, ATTRIBUTE_WORDS };
