/**
 * Browser build — loaded before 1688-extract.js in the extension.
 */
(function (global) {
  'use strict';

  const COLOR_MAP = {
    black: 'Black', 'jet black': 'Black', 'pure black': 'Black',
    white: 'White', 'cream white': 'White', 'pure white': 'White', 'off white': 'White',
    ivory: 'Ivory', cream: 'Cream',
    grey: 'Gray', gray: 'Gray', 'light grey': 'Light Gray', 'dark grey': 'Dark Gray',
    'light gray': 'Light Gray', 'dark gray': 'Dark Gray', silver: 'Silver',
    red: 'Red', 'wine red': 'Red', 'dark red': 'Red', 'brick red': 'Red', 'rose red': 'Rose',
    'cherry red': 'Red', burgundy: 'Burgundy', wine: 'Burgundy', 'wine red': 'Burgundy',
    blue: 'Blue', 'navy blue': 'Navy', navy: 'Navy', 'klein blue': 'Blue',
    'light blue': 'Light Blue', 'dark blue': 'Navy',
    green: 'Green', 'light green': 'Green', 'dark green': 'Green', olive: 'Green', 'olive green': 'Green', 'army green': 'Green',
    khaki: 'Khaki', 'khaki color': 'Khaki', camel: 'Camel', brown: 'Brown', coffee: 'Brown', 'coffee brown': 'Brown', 'coffee color': 'Brown',
    apricot: 'Beige', 'apricot color': 'Beige', tan: 'Tan', beige: 'Beige',
    pink: 'Pink', 'light pink': 'Pink', 'hot pink': 'Pink', rose: 'Rose', mauve: 'Mauve',
    purple: 'Purple', lavender: 'Lavender', violet: 'Purple',
    yellow: 'Yellow', orange: 'Orange', mustard: 'Yellow', nude: 'Nude', champagne: 'Champagne'
  };

  const SIZE_MAP = {
    xs: 'XS', 'x-small': 'XS', 'extra small': 'XS',
    s: 'S', small: 'S', m: 'M', medium: 'M', l: 'L', large: 'L',
    xl: 'XL', 'x-large': 'XL', 'extra large': 'XL',
    xxl: 'XXL', '2xl': 'XXL', 'xx-large': 'XXL',
    xxxl: 'XXXL', '3xl': 'XXXL', xxxxl: '4XL', '4xl': '4XL', '5xl': '5XL', '6xl': '6XL',
    '7xl': '7XL', '7x': '7XL', 'xxxxxxl': '7XL',
    '8xl': '8XL', '8x': '8XL', 'xxxxxxxxl': '8XL',
    '35': '35', '36': '36', '37': '37', '38': '38', '39': '39',
    '40': '40', '41': '41', '42': '42', '43': '43', '44': '44'
  };

  function decodeSkuMapKey(label) {
    return String(label || '').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
  }

  function isJunkVariantName(name) {
    if (!name) return true;
    const s = String(name).trim();
    if (!s || s.length > 40) return true;
    return /available|in stock|ready to list|all colors|all sizes/i.test(s);
  }

  function isColorProp(propName) {
    return /^(颜色|color|colour|色系)$/i.test(String(propName || '').trim());
  }

  function isSizeProp(propName) {
    // D4: match option names that contain size-related terms (not exact only)
    return /size|尺码|尺寸|码数|身高|体重/i.test(String(propName || ''));
  }

  function normalizeColor(raw) {
    if (!raw) return null;
    let decoded = decodeSkuMapKey(raw).trim();
    if (decoded.includes('>')) decoded = decoded.split('>')[0].trim();
    decoded = decoded.replace(/颜色/g, ' ').replace(/\bcolou?rs?\b/gi, ' ').replace(/\s+/g, ' ').trim();
    if (!decoded) return null;
    return COLOR_MAP[decoded.toLowerCase()] ?? decoded;
  }

  function normalizeSize(raw) {
    if (!raw) return raw;
    const decoded = decodeSkuMapKey(raw).trim();
    if (!decoded) return decoded;
    const key = decoded.toLowerCase().replace(/\s+/g, '');
    return SIZE_MAP[key] ?? decoded.toUpperCase();
  }

  function normalizeOptionValue(propName, raw) {
    if (isColorProp(propName)) return normalizeColor(raw);
    if (isSizeProp(propName)) return normalizeSize(raw);
    const decoded = decodeSkuMapKey(raw).trim();
    return decoded || null;
  }

  function dedupeOptionValues(values, propName) {
    const seen = new Set();
    const out = [];
    for (const v of values || []) {
      const norm = normalizeOptionValue(propName, v.value ?? v.name);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      const entry = { ...v, value: norm, name: norm };
      if (isJunkVariantName(norm)) entry.suspect = true;
      out.push(entry);
    }
    return out;
  }

  function aliasKeysForParts(parts) {
    const slash = parts.join(' / ');
    const gt = parts.join('>');
    const semi = parts.join('；');
    return [slash, gt, semi, decodeSkuMapKey(slash), decodeSkuMapKey(gt)];
  }

  function buildNormalizedSkuLookup(skuInfoMap, skuProps) {
    const lookup = {};
    const propNames = (skuProps || []).map((p) => String(p.prop || p.skuPropertyName || '').trim());
    const normalizePart = (part, index) => {
      const propName = propNames[index] || (index === 0 ? 'color' : 'size');
      return normalizeOptionValue(propName, part);
    };
    for (const [key, info] of Object.entries(skuInfoMap || {})) {
      if (key === '$ref' || !info) continue;
      const decoded = decodeSkuMapKey(key);
      const parts = decoded.split(/>|／|\//).map((p) => p.trim()).filter(Boolean);
      const normalizedParts = parts.map((p, i) => normalizePart(p, i)).filter(Boolean);
      if (normalizedParts.length !== parts.length) continue;
      const entry = {
        skuCode: info.skuId != null ? String(info.skuId) : null,
        price: info.price != null ? String(info.price) : null,
        inventory: info.canBookCount != null ? Number(info.canBookCount) : null
      };
      aliasKeysForParts(normalizedParts).forEach((alias) => {
        if (alias && !lookup[alias]) lookup[alias] = entry;
      });
    }
    return lookup;
  }

  function lookupNormalizedSku(lookup, optionValues) {
    if (!lookup || !optionValues?.length) return {};
    for (const alias of aliasKeysForParts(optionValues)) {
      if (lookup[alias]) return lookup[alias];
    }
    return {};
  }

  global.VariantNormalize1688 = {
    decodeSkuMapKey,
    isJunkVariantName,
    normalizeColor,
    normalizeSize,
    normalizeOptionValue,
    dedupeOptionValues,
    buildNormalizedSkuLookup,
    lookupNormalizedSku,
    isColorProp,
    isSizeProp
  };
})(typeof window !== 'undefined' ? window : global);
