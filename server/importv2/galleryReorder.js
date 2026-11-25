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
  return url;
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
