/**
 * Supplier tray — capped / dropped / amateur shots kept for Review add-back.
 */

import { unwrapProxiedUrl } from './imageProxy.js';
import { sourceKey } from './colourMatch.js';

export function isAmateurSupplierShot(img, opts = {}) {
  if (!img) return false;
  const t = String(img.type || '').toLowerCase();
  if (t === 'collage' || t === 'text_graphic' || t === 'size_chart') return false;

  const supplierColours = (opts.supplierColours || opts.colourOptions || [])
    .map((c) => String(c || '').toLowerCase().trim())
    .filter(Boolean);
  const colourSet = new Set(supplierColours);
  const renames = opts.colourRenames || opts.renames || {};
  for (const [raw, clean] of Object.entries(renames)) {
    if (raw) colourSet.add(String(raw).toLowerCase().trim());
    if (clean) colourSet.add(String(clean).toLowerCase().trim());
  }
  if (img.colour && colourSet.size) {
    const c = String(img.colour).toLowerCase().trim();
    if (c && !colourSet.has(c)) return true;
  }

  if (img.mannequin || img.hanger_shot || img.phone_shot || img.warehouse_shot) return true;
  if (t === 'realistic' || t === 'store' || t === 'packaging' || t === 'other') return true;
  if (img.realistic_shot || img.store_shot) return true;
  const bg = String(img.background || img.background_type || '').toLowerCase();
  if (bg.includes('messy') || bg.includes('grey') || bg.includes('gray') || bg.includes('room') || bg.includes('warehouse') || bg.includes('floor')) return true;
  if (t === 'lifestyle' && ((img.quality ?? 5) < 4 || img.phone_shot || img.realistic_shot)) return true;
  if (t === 'on_model' && (img.mannequin || ((img.hero_score ?? 5) < 4 && !img.full_product_visible))) return true;
  // Weak or incomplete "clean" shots are usually amateur phone / stall photos.
  if (t === 'product_clean' && (img.quality ?? 5) < 2) return true;
  if (t === 'product_clean' && img.full_product_visible === false) return true;
  if (img._amateur) return true;
  return false;
}

export function trayRow(img, reason, extra = {}) {
  const url = img.url || extra.url || '';
  return {
    id: img.id,
    url,
    source_url: img.source_url || url,
    reason,
    type: img.type || null,
    view: img.view || null,
    quality: img.quality ?? null,
    ...extra,
  };
}

export function mergeSupplierTray(rows) {
  const byId = new Map();
  for (const r of rows) {
    if (!r?.id || !r.url) continue;
    if (!byId.has(r.id)) byId.set(r.id, r);
  }
  return [...byId.values()];
}

export const _test = { isAmateurSupplierShot, trayRow, mergeSupplierTray };
/** Find a tray row by id or by a (possibly proxied) source URL. */
export function findTrayEntry(tray = [], { imageId = '', sourceUrl = '' } = {}) {
  const list = Array.isArray(tray) ? tray : [];
  const id = String(imageId || '').trim();
  if (id) {
    const hit = list.find((row) => String(row?.id || '') === id);
    if (hit) return hit;
  }
  const key = sourceKey(sourceUrl || id);
  if (!key) return null;
  return list.find((row) => [row?.id, row?.source_url, row?.url].some((item) => sourceKey(item) === key)) || null;
}

export function galleryHasTrayImage(gallery = [], entry) {
  const keys = new Set();
  for (const img of gallery || []) {
    for (const item of [img?.id, img?.source_url, img?.url, img?.pipeline_url]) {
      const key = sourceKey(item);
      if (key) keys.add(key);
    }
  }
  return [entry?.id, entry?.source_url, entry?.url].some((item) => {
    const key = sourceKey(item);
    return key && keys.has(key);
  });
}

/** Real fetch URL for a tray row. Never crops — the caller just copies the bytes. */
export function traySourceUrl(entry) {
  return unwrapProxiedUrl(entry?.source_url || entry?.url || '');
}

export function canFetchTrayUrl(url) {
  const text = String(url || '');
  return /^https?:\/\//i.test(text) || text.startsWith('/m/');
}
