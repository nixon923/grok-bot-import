/**
 * Browser build — title keyword heuristics for extension prepare sheet.
 */
(function (global) {
  'use strict';

  const STOP_WORDS = new Set([
    'a', 'an', 'the', 'and', 'or', 'for', 'with', 'in', 'on', 'at', 'to', 'of', 'by',
    'new', 'hot', 'sale', 'free', 'shipping', 'wholesale', 'factory', 'custom', 'style',
    'fashion', 'trendy', '2024', '2025', '2026', 'pcs', 'pc', 'set', 'piece', 'pieces'
  ]);

  const MATERIAL_HINTS = [
    'leather', 'pu leather', 'genuine leather', 'suede', 'canvas', 'cotton', 'linen',
    'silk', 'polyester', 'nylon', 'wool', 'cashmere', 'denim', 'mesh', 'rubber',
    'stainless steel', 'gold', 'silver', 'sterling', 'pearl', 'crystal', 'zircon'
  ];

  const USE_CASE_HINTS = [
    'casual', 'formal', 'party', 'wedding', 'office', 'outdoor', 'beach', 'summer',
    'winter', 'evening', 'daily', 'travel', 'workout', 'yoga', 'running'
  ];

  function tokenize(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s\-']/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
  }

  function findPhrase(text, phrases) {
    const lower = String(text || '').toLowerCase();
    for (const p of phrases) {
      if (lower.includes(p.toLowerCase())) return p;
    }
    return null;
  }

  function extractTitleKeywords(title, tags) {
    tags = tags || [];
    const seen = new Set();
    const out = [];
    const push = (kw) => {
      const k = String(kw || '').trim();
      if (!k || k.length < 2) return;
      const key = k.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      out.push(k);
    };
    for (const tag of tags) {
      push(tag.charAt(0) + tag.slice(1).toLowerCase().replace(/_/g, ' '));
    }
    const material = findPhrase(title, MATERIAL_HINTS);
    if (material) push(material.replace(/\b\w/g, (c) => c.toUpperCase()));
    const useCase = findPhrase(title, USE_CASE_HINTS);
    if (useCase) push(useCase.charAt(0).toUpperCase() + useCase.slice(1));
    for (const word of tokenize(title)) {
      if (out.length >= 8) break;
      push(word.charAt(0).toUpperCase() + word.slice(1));
    }
    return out.slice(0, 8);
  }

  function buildSeoTitleSeed(keywords, fallbackTitle) {
    fallbackTitle = fallbackTitle || '';
    if (!keywords.length) return fallbackTitle.slice(0, 60);
    let title = keywords.slice(0, 4).join(' ');
    if (title.length > 58) title = title.slice(0, 55).replace(/\s+\S*$/, '');
    return title || fallbackTitle.slice(0, 60);
  }

  global.ExtensionKeywords = { extractTitleKeywords, buildSeoTitleSeed };
})(typeof window !== 'undefined' ? window : global);
