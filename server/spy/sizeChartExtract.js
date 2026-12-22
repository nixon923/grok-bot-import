/**
 * Extract competitor size chart from Shopify product JSON (body_html / metafields).
 */
import { absoluteImageUrl } from '../intake/normalize.js';

const SIZE_IMG_RE = /size[\s_-]?chart|sizing|measurement/i;
const TABLE_RE = /<table[\s\S]*?<\/table>/i;

function firstSizeChartImage(html) {
  const re = /<img[^>]+>/gi;
  let m;
  while ((m = re.exec(html))) {
    const tag = m[0];
    const src = (tag.match(/\bsrc=["']([^"']+)["']/i) || [])[1];
    const alt = (tag.match(/\balt=["']([^"']*)["']/i) || [])[1] || '';
    if (!src) continue;
    if (SIZE_IMG_RE.test(src) || SIZE_IMG_RE.test(alt) || /size\s*guide/i.test(alt)) {
      return absoluteImageUrl(src);
    }
  }
  return '';
}

function tableSnippet(html) {
  const m = String(html || '').match(TABLE_RE);
  if (!m) return '';
  const t = m[0];
  if (!/size|bust|waist|hip|chest|length|shoulder|cm|in\b/i.test(t)) return '';
  return t.slice(0, 12000);
}

function metafieldChart(product) {
  const fields = product.metafields || product.metafields_global || [];
  const list = Array.isArray(fields) ? fields : [];
  for (const mf of list) {
    const key = `${mf.namespace || ''}.${mf.key || mf.name || ''}`.toLowerCase();
    if (!/size.?chart|sizing.?chart|size_guide/.test(key)) continue;
    const val = mf.value || mf.value_string || '';
    if (typeof val === 'string' && val.includes('<')) return { html: val.slice(0, 12000), source: 'metafield' };
    if (typeof val === 'string' && /^https?:\/\//i.test(val)) return { image_url: absoluteImageUrl(val), source: 'metafield' };
  }
  return null;
}

export function extractSpySizeChart(product = {}) {
  const body = String(product.body_html || '');
  const fromMeta = metafieldChart(product);
  if (fromMeta) return { ...fromMeta, found: true };
  const img = firstSizeChartImage(body);
  if (img) return { image_url: img, source: 'body_html', found: true };
  const html = tableSnippet(body);
  if (html) return { html, source: 'body_html', found: true };
  // R107: many stores put the size chart in the gallery (file name or alt says so).
  for (const image of [...(product.images || []), ...(product.media || [])]) {
    const src = typeof image === 'string' ? image : image?.src || image?.preview_image?.src || '';
    const alt = typeof image === 'object' ? String(image?.alt || '') : '';
    if (!src) continue;
    const file = String(src).split('?')[0].split('/').pop() || '';
    if (SIZE_IMG_RE.test(file) || SIZE_IMG_RE.test(alt) || /size\s*guide/i.test(alt)) {
      return { image_url: absoluteImageUrl(src), source: 'gallery', found: true };
    }
  }
  return { found: false, source: null };
}