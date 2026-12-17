/**
 * Colour-name matching for variant thumbnails.
 * Handles renames (Coffee → Brown) and grey/gray spelling.
 */
import { pipelineImgUrl } from './panelImages.js';
import { unwrapProxiedUrl } from './imageProxy.js';
import { isColorOptionName, canonicalEnVariant } from './locale.js';

export function normColour(value) {
  return String(value || '').trim().toLowerCase().replace(/grey/g, 'gray');
}

export function colourAliases(name, renames = {}) {
  const aliases = new Set([String(name || '').trim()]);
  for (const [from, to] of Object.entries(renames || {})) {
    if (normColour(from) === normColour(name)) aliases.add(to);
    if (normColour(to) === normColour(name)) aliases.add(from);
  }
  // Bridge languages: an image tagged "Black" matches the variant "Schwarz" and vice versa.
  // Only the name itself is bridged: a CN raw that collapses to the same word as a sibling
  // (草绿 → Green and Green 2) must not make the siblings match each other.
  const canon = canonicalEnVariant(name);
  if (canon) aliases.add(canon);
  return new Set([...aliases].map(normColour).filter(Boolean));
}

/** True when `label` is one of the wanted colour names, in any supported language. */
export function colourMatches(wanted, label, { exact = false } = {}) {
  if (!label) return false;
  if (wanted.has(normColour(label))) return true;
  return !exact && wanted.has(normColour(canonicalEnVariant(label)));
}

/** Exact name first, language-bridged name only when nothing matches exactly. */
function findColourMatch(items, wanted, labelOf) {
  return items.find((item) => colourMatches(wanted, labelOf(item), { exact: true }))
    || items.find((item) => colourMatches(wanted, labelOf(item)));
}

/**
 * Resolve a Review/chip colour to a generated or supplier thumbnail URL.
 * Looks at variantImages, shopify option imageUrl, then generated_images.
 */
export function sourceKey(url) {
  const text = String(unwrapProxiedUrl(url) || url || '').split('?')[0];
  const offer = text.match(/O1CN[0-9A-Za-z]+/);
  if (offer) return offer[0];
  const token = text.match(/\/m\/(?:pipeline\/[^/]+\/)?([a-f0-9]{16,})/i);
  if (token) return token[1];
  return text.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
}

/** A URL the Review page can put in an img src. Bare pipeline ids are not. */
export function isServableImageUrl(url) {
  const text = String(url || '');
  return /^https?:\/\//i.test(text) || text.startsWith('/m/') || text.startsWith('/media/');
}

function galleryImages(payload = {}) {
  return [
    ...(payload.image_pipeline?.gallery || []),
    ...(payload.generated_images || []),
  ];
}

export function galleryContainsImage(ref, payload = {}) {
  return Boolean(ref && galleryHit(ref, payload));
}

/** A picked thumbnail is usable when the gallery is still empty, or the image is in it. */
export function variantImageAllowed(ref, payload = {}) {
  if (!ref) return false;
  const listed = galleryImages(payload).filter((img) => img && (img.url || img.pipeline_url || img.file || img.filename));
  if (!listed.length) return true;
  return galleryContainsImage(ref, payload);
}

function galleryHit(ref, payload = {}) {
  const key = sourceKey(ref);
  return galleryImages(payload).find((img) =>
    (img?.id && (img.id === ref || img.id === key))
    || [img?.url, img?.source_url, img?.pipeline_url, img?.filename]
      .some((item) => item && (item === ref || sourceKey(item) === key)));
}

/** Same servable gallery URL the Shopify push uploads, never a bare image id. */
export function servableImageUrl(ref, payload = {}, jobId = '') {
  const hit = ref ? galleryHit(ref, payload) : null;
  if (hit) {
    if (isServableImageUrl(hit.pipeline_url)) return pipelineImgUrl(hit, jobId);
    if (isServableImageUrl(hit.url)) return hit.url;
    if (hit.filename && jobId) return `/m/pipeline/${jobId}/${hit.filename}`;
  }
  if (isServableImageUrl(ref)) return String(ref);
  return '';
}

/** The gallery copy of a supplier or cropped image, after crop, generation, or reorder. */
export function currentImageUrl(url, payload = {}, jobId = '') {
  return servableImageUrl(url, payload, jobId);
}

function explicitVariantImage(name, payload = {}) {
  const wanted = colourAliases(name, payload._colourRenames);
  const variantImages = payload.image_pipeline?.variantImages || {};
  const hitImage = findColourMatch(Object.entries(variantImages).filter(([, url]) => url), wanted, ([key]) => key);
  if (hitImage) return hitImage[1];
  const colorOpt = (payload.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
  const hitRow = findColourMatch((colorOpt?.values || []).filter((row) => row.imageUrl), wanted, (row) => row.name || row.value);
  if (hitRow) return hitRow.imageUrl;
  return '';
}

export function swatchUrlForColour(name, payload = {}, jobId = '') {
  if (!name) return null;
  const explicit = explicitVariantImage(name, payload);
  if (explicit) {
    if (!variantImageAllowed(explicit, payload)) return null;
    return servableImageUrl(explicit, payload, jobId) || null;
  }
  const wanted = colourAliases(name, payload._colourRenames);
  const tagged = findColourMatch(galleryImages(payload).filter((img) => img.colour), wanted, (img) => img.colour);
  if (!tagged) return null;
  return servableImageUrl(tagged.pipeline_url || tagged.url || tagged.id, payload, jobId) || null;
}

/** Colour → servable URL for the Review payload. */
export function variantSwatches(payload = {}, jobId = '') {
  const names = new Set();
  const colorOpt = (payload.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
  for (const row of colorOpt?.values || []) {
    const name = row.name || row.value;
    if (name) names.add(name);
  }
  for (const key of Object.keys(payload.image_pipeline?.variantImages || {})) {
    if (key) names.add(key);
  }
  const out = {};
  for (const name of names) {
    const url = swatchUrlForColour(name, payload, jobId);
    if (url && isServableImageUrl(url)) out[name] = url;
  }
  return out;
}

export function withReviewSwatches(job) {
  let payload = {};
  try { payload = JSON.parse(job?.payload_json || '{}'); } catch { payload = job?.payload_json || {}; }
  return { ...job, variant_swatches: variantSwatches(payload, job?.id || '') };
}

/** Tag gallery files with the colour thumbnail the plugin picked, matched by source URL. */
export function stampColourPicks(payload) {
  const gallery = payload?.image_pipeline?.gallery || [];
  const colorOpt = (payload?.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
  for (const row of colorOpt?.values || []) {
    const colour = row.name || row.value;
    const key = sourceKey(row.imageUrl);
    if (!colour || !key) continue;
    const hit = gallery.find((img) => img.id === row.imageUrl || img.id === key || [img.url, img.source_url, img.pipeline_url, img.legacy_id].some((item) => item && (item === row.imageUrl || sourceKey(item) === key)));
    if (hit && !hit.colour) hit.colour = colour;
  }
  return payload;
}

function imagePools(payload = {}) {
  const loose = [];
  for (const img of payload.images || []) {
    const url = typeof img === 'string' ? img : img?.url;
    if (url) loose.push({ url, source_url: url });
  }
  return [...galleryImages(payload), ...loose];
}

function imageMatchesRef(img, ref) {
  if (!img || !ref) return false;
  const key = sourceKey(ref);
  if (img.id && (img.id === ref || img.id === key || img.legacy_id === ref)) return true;
  return [img.url, img.source_url, img.pipeline_url, img.filename].some((item) => item && (item === ref || sourceKey(item) === key));
}

/** Resolve a variant thumbnail, including older ids that share a supplier source URL. */
export function resolveVariantMedia(payload, colour) {
  const ref = explicitVariantImage(colour, payload);
  if (!ref) return null;
  const hit = imagePools(payload).find((img) => imageMatchesRef(img, ref));
  // Unwrap /img?u= proxy URLs — the desk wraps alicdn URLs in /img?u= for display;
  // the real supplier URL must be used as the fetchUrl (and for supplierHostAllowed checks).
  const rawRef = unwrapProxiedUrl(ref);
  if (!hit && !/^https?:\/\//i.test(rawRef)) return null;
  const file = hit?.file || '';
  // Keep pipeline URL from gallery hit or from a bare /m/pipeline/ ref
  const pipelineUrl = hit?.pipeline_url || (ref.startsWith('/m/pipeline/') ? ref : '');
  // source_url / url on the hit may also be proxied — unwrap to get the real fetch URL
  const rawHitUrl = unwrapProxiedUrl(hit?.source_url || hit?.url || '');
  const fetchUrl = rawHitUrl || (/^https?:\/\//i.test(rawRef) ? rawRef : '');
  if (!file && !pipelineUrl && !fetchUrl) return null;
  return {
    colour,
    sourceKey: sourceKey(hit?.source_url || hit?.url || rawRef || ref),
    filePath: file,
    pipelineUrl,
    fetchUrl: /^https?:\/\//i.test(fetchUrl) ? fetchUrl : '',
  };
}

export function planVariantMedia(payload, uploaded = []) {
  const colorOpt = (payload?.shopifyOptions || []).find((o) => isColorOptionName(o.name || ''));
  const colours = (colorOpt?.values || []).map((row) => row.name || row.value).filter(Boolean);
  return colours.map((colour) => {
    const resolved = resolveVariantMedia(payload, colour);
    if (!resolved) return { colour, skip: true, warning: `No image for ${colour}` };
    // The picked photo is identified by its source key. A colour tag is only a fallback for
    // uploads that have no key, otherwise a stale tag on the OLD thumbnail would be treated
    // as "already uploaded" and the newly chosen photo would never be pushed or linked.
    const wantedNames = colourAliases(colour, payload?._colourRenames);
    const sameColour = (row) => row.colour && (normColour(row.colour) === normColour(colour) || colourMatches(wantedNames, row.colour));
    const existing = resolved.sourceKey
      ? uploaded.find((row) => row.sourceKey && row.sourceKey === resolved.sourceKey)
        || uploaded.find((row) => !row.sourceKey && sameColour(row))
      : uploaded.find(sameColour);
    if (existing?.mediaId) return { colour, upload: false, mediaId: existing.mediaId, sourceKey: resolved.sourceKey };
    return { colour, upload: true, ...resolved };
  });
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
