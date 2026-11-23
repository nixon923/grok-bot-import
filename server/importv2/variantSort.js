/**
 * Canonical variant / size ordering for Shopify push (within each colour).
 */
import { SIZE_ORDER } from './sizeChart.js';

const SIZE_ALIASES = { '2XL': 'XXL', XXXL: '3XL', 'ONE SIZE': 'OS' };

/** @returns {[number, number, string]} sort tuple */
export function sizeSortKey(size, { shoe = false } = {}) {
  const s = String(size || '').trim();
  if (!s) return [0, 0, ''];
  if (shoe) {
    const n = parseFloat(s);
    if (!Number.isNaN(n)) return [1, n, s];
  }
  const upper = s.toUpperCase();
  const canon = SIZE_ALIASES[upper] || upper;
  const idx = SIZE_ORDER.indexOf(canon);
  if (idx >= 0) return [2, idx, canon];
  const num = parseFloat(s);
  if (!Number.isNaN(num)) return [1, num, s];
  return [3, 0, upper];
}

function compareKeys(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

export function sortVariantsCanonical(variants, opts = {}) {
  return [...variants].sort((a, b) => {
    const cc = String(a.color || '').localeCompare(String(b.color || ''));
    if (cc) return cc;
    return compareKeys(sizeSortKey(a.size, opts), sizeSortKey(b.size, opts));
  });
}

export function sortUniqueSizeValues(sizes, opts = {}) {
  return [...new Set(sizes.filter(Boolean))].sort((a, b) =>
    compareKeys(sizeSortKey(a, opts), sizeSortKey(b, opts)),
  );
}

export function colorOrderFromVariants(variants) {
  const seen = new Set();
  const out = [];
  for (const v of variants) {
    const c = v.color;
    if (c && !seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}