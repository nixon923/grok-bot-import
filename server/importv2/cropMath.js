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
  let left = Number(box?.left) || 0;
  let top = Number(box?.top) || 0;
  let width = Number(box?.width) || 0;
  let height = Number(box?.height) || 0;
  const ar = Number(aspectRatio) || 0;
  const MIN = 0.05;

  if (ar > 0) {
    width = Math.max(MIN, width);
    height = width / ar;
    if (height < MIN) {
      height = MIN;
      width = height * ar;
    }
    if (width > 1) {
      width = 1;
      height = width / ar;
    }
    if (height > 1) {
      height = 1;
      width = height * ar;
    }
  } else {
    width = Math.max(MIN, Math.min(1, width));
    height = Math.max(MIN, Math.min(1, height));
  }

  left = Math.max(0, Math.min(1 - width, left));
  top = Math.max(0, Math.min(1 - height, top));
  return { left, top, width, height };
}
