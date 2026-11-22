/**
 * Supplier tray — capped / dropped / amateur shots kept for Review add-back.
 */

export function isAmateurSupplierShot(img, opts = {}) {
  if (!img) return false;
  const t = String(img.type || '').toLowerCase();
  if (t === 'collage' || t === 'text_graphic' || t === 'size_chart') return false;

  const supplierColours = (opts.supplierColours || opts.colourOptions || [])
    .map((c) => String(c || '').toLowerCase().trim())
    .filter(Boolean);
  if (img.colour && supplierColours.length) {
    const c = String(img.colour).toLowerCase().trim();
    if (!supplierColours.includes(c)) return true;
  }

  if (img.mannequin || img.hanger_shot || img.phone_shot) return true;
  if (t === 'realistic' || t === 'store' || img.realistic_shot || img.store_shot) return true;
  const bg = String(img.background || img.background_type || '').toLowerCase();
  if (bg.includes('messy') || bg.includes('grey') || bg.includes('gray') || bg.includes('room')) return true;
  if (t === 'lifestyle' && ((img.quality ?? 5) < 4 || img.phone_shot || img.realistic_shot)) return true;
  if (t === 'on_model' && (img.hero_score ?? 5) < 4 && !(img.full_product_visible)) return true;
  if (t === 'product_clean' && !img.full_product_visible && (img.quality ?? 5) < 4) return true;
  if (img._amateur) return true;
  return false;
}

export function trayRow(img, reason, extra = {}) {
  return {
    id: img.id,
    url: img.url || extra.url || '',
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