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
export function swatchUrlForColour(name, payload = {}) {
  if (!name) return null;
  const wanted = colourAliases(name, payload._colourRenames);
  const variantImages = payload.image_pipeline?.variantImages || {};
  for (const [key, url] of Object.entries(variantImages)) {
    if (url && wanted.has(normColour(key))) return url;
  }
  const colorOpt = (payload.shopifyOptions || []).find((o) => /color|colour|颜色/i.test(o.name || ''));
  for (const row of colorOpt?.values || []) {
    const label = row.name || row.value;
    if (row.imageUrl && wanted.has(normColour(label))) return row.imageUrl;
  }
  const generated = payload.generated_images || [];
  const hit = generated.find((g) => g.colour && g.url && wanted.has(normColour(g.colour)));
  return hit?.url || null;
}
