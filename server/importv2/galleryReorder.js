/**
 * Gallery reorder logic — pure functions for drag-sort.
 * Used by both the UI (gallerySlots) and tests.
 */

/**
 * Compute a stable key for an image object.
 * Prefers .id, falls back to a hash-like token from the URL, then the full URL.
 */
export function stableImageKey(img) {
  if (!img) return '';
  if (img.id) return String(img.id);
  const url = String(img.url || img.pipeline_url || '');
  const token = url.match(/\/m\/([a-f0-9]{20,64})/i);
  if (token && !url.includes('/pipeline/')) return token[1];
  return url.split('?')[0];
}

/**
 * Build ordered gallery slots for rendering during a drag operation.
 *
 * @param {Array} images - panel images array
 * @param {string|null} dragId - stable key of the image being dragged (null = no drag)
 * @param {string|null} dragOverId - stable key of the current drop target (null = no target)
 * @returns {Array<{ kind: 'tile'|'placeholder', key: string, id: string, i?: number }>}
 */
export function computeGallerySlots(images, dragId, dragOverId) {
  const imgs = images || [];
  // Build ordered list of stable IDs
  const ids = imgs.map((im, i) => stableImageKey(im) || `idx-${i}`);

  // If dragging, rearrange to show preview
  if (dragId && dragOverId && dragId !== dragOverId) {
    const fromIdx = ids.indexOf(dragId);
    const toIdx = ids.indexOf(dragOverId);
    if (fromIdx >= 0 && toIdx >= 0) {
      const [movedId] = ids.splice(fromIdx, 1);
      ids.splice(toIdx, 0, movedId);
    }
  }

  return ids.map((id) => {
    if (id === dragId) return { kind: 'placeholder', key: `ph-${id}`, id };
    const origIdx = imgs.findIndex((im, i) => (stableImageKey(im) || `idx-${i}`) === id);
    return { kind: 'tile', i: origIdx, key: id, id };
  });
}

/**
 * Apply a reorder: move image with fromId to the position of toId.
 * Returns a new array of image IDs in the final order, or null if invalid.
 *
 * @param {Array} images - current images array
 * @param {string} fromId - stable key of the image to move
 * @param {string} toId - stable key of the drop target
 * @param {function} galleryIdFn - function(img) => gallery ID string for the API
 * @returns {string[]|null} ordered gallery IDs, or null
 */
export function reorderImageIds(images, fromId, toId, galleryIdFn) {
  if (!fromId || !toId || fromId === toId) return null;
  const imgs = images || [];
  const fromIdx = imgs.findIndex((im, i) => (stableImageKey(im) || `idx-${i}`) === fromId);
  const toIdx = imgs.findIndex((im, i) => (stableImageKey(im) || `idx-${i}`) === toId);
  if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return null;
  const next = imgs.slice();
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  const ids = next.map(galleryIdFn).filter(Boolean);
  return ids.length ? ids : null;
}

/**
 * Apply a saved manual order (list of stableImageKey values) to an image list.
 * Images named in `order` come first in that order; anything new (added from the
 * tray, freshly generated) keeps its relative position after them. Stale keys
 * are ignored, so the result is always a permutation of `images`.
 */
export function applyImageOrder(images, order) {
  const list = Array.isArray(images) ? images : [];
  if (!Array.isArray(order) || !order.length) return list.slice();
  const byKey = new Map();
  list.forEach((img, i) => {
    const key = stableImageKey(img) || `idx-${i}`;
    if (!byKey.has(key)) byKey.set(key, img);
  });
  const used = new Set();
  const out = [];
  for (const raw of order) {
    const key = String(raw || '');
    if (!key || used.has(key) || !byKey.has(key)) continue;
    used.add(key);
    out.push(byKey.get(key));
  }
  list.forEach((img, i) => {
    const key = stableImageKey(img) || `idx-${i}`;
    if (used.has(key)) return;
    used.add(key);
    out.push(img);
  });
  return out;
}

/** Keys of an image list, in display order. */
export function imageOrderKeys(images) {
  return (images || []).map((img, i) => stableImageKey(img) || `idx-${i}`);
}

/** Move `fromKey` so it sits at `toIndex`. Returns a new key list, or null if nothing changes. */
export function moveKeyToIndex(keys, fromKey, toIndex) {
  const list = (keys || []).slice();
  const from = list.indexOf(fromKey);
  if (from < 0) return null;
  const to = Math.max(0, Math.min(list.length - 1, Number(toIndex)));
  if (!Number.isFinite(to) || to === from) return null;
  const [moved] = list.splice(from, 1);
  list.splice(to, 0, moved);
  return list;
}

/**
 * Which slot is the pointer closest to? Inside a tile it is that tile; in a gap or
 * past either end it is the nearest tile centre, so first and last always work.
 * rects: [{ left, top, width, height }] in display order.
 */
export function nearestSlotIndex(rects, x, y) {
  const list = rects || [];
  if (!list.length) return -1;
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < list.length; i += 1) {
    const r = list[i];
    if (x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height) return i;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const d = (cx - x) ** 2 + (cy - y) ** 2;
    if (d < bestDist) { bestDist = d; best = i; }
  }
  return best;
}

/**
 * Save a manual order on the pipeline (panel keys: gallery and generated images) and
 * reorder the gallery array to match. Mutates `pipeline`. Returns the saved keys.
 */
export function commitImageOrder(pipeline, order) {
  const keys = [];
  const seen = new Set();
  for (const raw of order || []) {
    const key = String(raw || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  pipeline.image_order = keys;
  const gallery = Array.isArray(pipeline.gallery) ? pipeline.gallery : [];
  pipeline.gallery = applyImageOrder(gallery, keys);
  return keys;
}
