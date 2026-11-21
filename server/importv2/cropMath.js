/**
 * Crop box math — shared between client overlay and tests.
 * All values are fractions 0-1 relative to source image.
 */

/**
 * Clamp a crop box to stay on-ratio and inside the image.
 * @param {{ left: number, top: number, width: number, height: number }} box
 * @param {number} aspectRatio - width/height ratio, 0 = no constraint
 * @returns {{ left: number, top: number, width: number, height: number }}
 */
export function clampCropBox(box, aspectRatio) {
  let { left, top, width, height } = box;
  // Enforce aspect ratio
  if (aspectRatio > 0) {
    const currentRatio = width / height;
    if (currentRatio > aspectRatio) width = height * aspectRatio;
    else height = width / aspectRatio;
  }
  // Clamp dimensions to [0.05, 1]
  width = Math.max(0.05, Math.min(1, width));
  height = Math.max(0.05, Math.min(1, height));
  // Clamp position so box stays inside
  left = Math.max(0, Math.min(1 - width, left));
  top = Math.max(0, Math.min(1 - height, top));
  return { left, top, width, height };
}
