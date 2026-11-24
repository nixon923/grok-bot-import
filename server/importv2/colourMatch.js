/**
 * Colour-name matching for variant thumbnails.
 * Handles renames (Coffee → Brown) and grey/gray spelling.
 */

export function normColour(value) {
  return String(value || '').trim().toLowerCase().replace(/grey/g, 'gray');
}

export function colourAliases(name, renames = {}) {
  const aliases = new Set([String(name || '').trim()]);
  for (const [from, to] of Object.entries(renames || {})) {
    if (normColour(from) === normColour(name)) aliases.add(to);
    if (normColour(to) === normColour(name)) aliases.add(from);
  }
  return new Set([...aliases].map(normColour).filter(Boolean));
}

/**
 * Resolve a Review/chip colour to a generated or supplier thumbnail URL.
 * Looks at variantImages, shopify option imageUrl, then generated_images.
 */
export function sourceKey(url) {
  const text = String(url || '').split('?')[0];
  const offer = text.match(/O1CN[0-9A-Za-z]+/);
  if (offer) return offer[0];
  const token = text.match(/\/m\/(?:pipeline\/[^/]+\/)?([a-f0-9]{16,})/i);
  if (token) return token[1];
  return text.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
}

/** The gallery copy of a supplier or cropped image, after crop, generation, or reorder. */
export function currentImageUrl(url, payload = {}) {
  const key = sourceKey(url);
  if (!key) return url || '';
  const images = [
    ...(payload.image_pipeline?.gallery || []),
    ...(payload.generated_images || []),
    ...(payload.image_pipeline?.supplier_tray || []),
  ];
  const hit = images.find((img) =>
    (img?.id && img.id === url) ||
    [img?.url, img?.source_url, img?.pipeline_url, img?.filename]
      .some((item) => sourceKey(item) === key));
  if (!hit) return url || '';
  return hit.pipeline_url || hit.url || url || '';
}

export function swatchUrlForColour(name, payload = {}) {
  if (!name) return null;
  const wanted = colourAliases(name, payload._colourRenames);
  const variantImages = payload.image_pipeline?.variantImages || {};
  for (const [key, url] of Object.entries(variantImages)) {
    if (url && wanted.has(normColour(key))) return currentImageUrl(url, payload);
  }
  const colorOpt = (payload.shopifyOptions || []).find((o) => /color|colour|颜色/i.test(o.name || ''));
  for (const row of colorOpt?.values || []) {
    const label = row.name || row.value;
    if (row.imageUrl && wanted.has(normColour(label))) return currentImageUrl(row.imageUrl, payload);
  }
  const generated = payload.generated_images || [];
  const hit = generated.find((g) => g.colour && g.url && wanted.has(normColour(g.colour)));
  return hit ? currentImageUrl(hit.url, payload) : null;
}

/** Tag gallery files with the colour thumbnail the plugin picked, matched by source URL. */
export function stampColourPicks(payload) {
  const gallery = payload?.image_pipeline?.gallery || [];
  const colorOpt = (payload?.shopifyOptions || []).find((o) => /color|colour|颜色/i.test(o.name || ''));
  for (const row of colorOpt?.values || []) {
    const colour = row.name || row.value;
    const key = sourceKey(row.imageUrl);
    if (!colour || !key) continue;
    const hit = gallery.find((img) => [img.url, img.source_url, img.pipeline_url].some((item) => sourceKey(item) === key));
    if (hit && !hit.colour) hit.colour = colour;
  }
  return payload;
}

export function deriveSupplierTray(tray = [], gallery = []) {
  const used = new Set();
  for (const img of gallery) {
    for (const item of [img?.source_url, img?.url, img?.pipeline_url]) {
      const key = sourceKey(item);
      if (key) used.add(key);
    }
  }
  return (tray || []).filter((img) => {
    const key = sourceKey(img?.source_url || img?.url);
    return key && !used.has(key);
  });
}
