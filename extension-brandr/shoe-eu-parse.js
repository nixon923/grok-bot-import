/**
 * Shoe EU parser for the BRANDR panel (keep aligned with server/importv2/pluginShoeEuParse.js).
 */
(function (global) {
  'use strict';

  const EU_SHOE_CHIP_MIN = 35;
  const EU_SHOE_CHIP_MAX = 47;
  const EU_RANGE_SEP = /[-–—~/～至]/;

  // Foot length in mm → EU size (safe lookup, explicit mm suffix or 脚长/foot length prefix only).
  const MM_TO_EU = new Map([
    [215, 33], [220, 34], [225, 35], [230, 36], [235, 37], [240, 38],
    [245, 39], [250, 40], [255, 41], [260, 42], [265, 43], [270, 44],
    [275, 45], [280, 46], [285, 47], [290, 48],
  ]);

  function clampEu(n) {
    if (!Number.isFinite(n) || n < 20 || n > 52) return null;
    return n % 1 === 0 ? n : n;
  }

  function parseSupplierLabelToEuSizes(label) {
    let s = String(label || '').trim();
    if (!s) return [];

    // Safe: explicit foot-length mm labels (e.g. "235mm", "脚长245mm", "脚长24.5cm").
    const mmMatch = s.match(/^(?:脚长|foot\s*length)\s*(\d{3}(?:\.\d)?)\s*(?:mm|毫米)/i)
      || s.match(/^(\d{3})\s*mm$/i);
    if (mmMatch) {
      const mm = Math.round(parseFloat(mmMatch[1]));
      if (MM_TO_EU.has(mm)) return [MM_TO_EU.get(mm)];
      return [];
    }
    const cmMatch = s.match(/^(?:脚长|foot\s*length)\s*(\d{2}(?:\.\d)?)\s*(?:cm|厘米)/i);
    if (cmMatch) {
      const mm = Math.round(parseFloat(cmMatch[1]) * 10);
      if (MM_TO_EU.has(mm)) return [MM_TO_EU.get(mm)];
      return [];
    }

    s = s
      .replace(/^(EU|CN|UK|US|SIZE|尺码|码号)\s*/gi, '')
      .replace(/\s*yards$/i, '')
      .replace(/码/g, '')
      .trim();

    const sizes = new Set();
    const rangeMatch = s.match(new RegExp(`(\\d{2}(?:\\.\\d)?)\\s*${EU_RANGE_SEP.source}\\s*(\\d{2}(?:\\.\\d)?)`));
    if (rangeMatch) {
      const a = parseFloat(rangeMatch[1]);
      const b = parseFloat(rangeMatch[2]);
      const ca = clampEu(a);
      const cb = clampEu(b);
      if (ca != null) sizes.add(ca);
      if (cb != null) sizes.add(cb);
      if (ca != null && cb != null && Number.isInteger(ca) && Number.isInteger(cb) && cb > ca && cb - ca <= 4) {
        for (let i = ca; i <= cb; i++) sizes.add(i);
      }
      if (sizes.size) return [...sizes].sort((x, y) => x - y);
    }

    for (const m of s.matchAll(/\d{2}(?:\.\d)?/g)) {
      const n = clampEu(parseFloat(m[0]));
      if (n != null && n >= 33 && n <= 50) sizes.add(n);
    }
    if (sizes.size) return [...sizes].sort((x, y) => x - y);

    const fallback = clampEu(parseFloat(s.replace(/[^\d.]/g, '')));
    if (fallback != null && fallback >= 33 && fallback <= 50) return [fallback];
    return [];
  }

  function buildSupplierValueEuMap(values) {
    const map = new Map();
    const all = new Set();
    for (const v of values || []) {
      const eu = parseSupplierLabelToEuSizes(v.value ?? v.original ?? '');
      map.set(String(v.id), eu);
      eu.forEach((n) => all.add(n));
    }
    return { map, all };
  }

  function inferAutoEuRange(allEu) {
    if (!allEu?.size) return { min: EU_SHOE_CHIP_MIN, max: EU_SHOE_CHIP_MAX };
    const nums = [...allEu];
    return { min: Math.min(...nums), max: Math.max(...nums) };
  }

  function tagsIndicateShoes(tags) {
    if (!Array.isArray(tags)) return false;
    return tags.some((t) => {
      const s = String(t || '').toUpperCase();
      return s.includes('SHOES') || /^(WOMEN|MEN|KIDS)>SHOES$/.test(s);
    });
  }

  function looksLikeShoeSupplierSizes(values) {
    let parsed = 0;
    for (const v of values || []) {
      if (parseSupplierLabelToEuSizes(v.value ?? v.original ?? '').length) parsed++;
    }
    return parsed >= 2;
  }

  function shouldUseShoeEuUi(tags, _sizeValues) {
    // Only show EU shoe picker when product is tagged MEN>SHOES or WOMEN>SHOES.
    // Size-value heuristics alone are not reliable — weight-range labels on
    // clothing (e.g. "35-50kg") can look like EU shoe numbers.
    const up = (tags || []).map((t) => String(t || '').toUpperCase());
    return up.includes('SHOES') && (up.includes('MEN') || up.includes('WOMEN'));
  }

  global.ShoeEuParse = {
    EU_SHOE_CHIP_MIN,
    EU_SHOE_CHIP_MAX,
    parseSupplierLabelToEuSizes,
    buildSupplierValueEuMap,
    inferAutoEuRange,
    tagsIndicateShoes,
    looksLikeShoeSupplierSizes,
    shouldUseShoeEuUi,
  };
})(typeof globalThis !== 'undefined' ? globalThis : global);