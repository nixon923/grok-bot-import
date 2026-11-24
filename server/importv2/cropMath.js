/**
 * Crop box math — shared between client overlay and tests.
 * All values are fractions 0-1 relative to source image.
 */

/**
 * Clamp a crop box to stay on-ratio and inside the image.
 * @param {{ left: number, top: number, width: number, height: number }} box
 * @param {number} aspectRatio - width/height ratio, 0 = no constraint
 * @param {number} [imageAspect] - source image width/height (default 1)
 * @returns {{ left: number, top: number, width: number, height: number }}
 */
export function clampCropBox(box, aspectRatio, imageAspect = 1) {
  let left = Number(box?.left) || 0;
  let top = Number(box?.top) || 0;
  let width = Number(box?.width) || 0;
  let height = Number(box?.height) || 0;
  const ar = Number(aspectRatio) || 0;
  const imgAr = Math.max(0.01, Number(imageAspect) || 1);
  const MIN = 0.05;

  const pixelAspect = (w, h) => (w * imgAr) / h;

  if (ar > 0) {
    width = Math.max(MIN, width);
    height = (width * imgAr) / ar;
    if (height < MIN) {
      height = MIN;
      width = (height * ar) / imgAr;
    }
    if (width > 1) {
      width = 1;
      height = (width * imgAr) / ar;
    }
    if (height > 1) {
      height = 1;
      width = (height * ar) / imgAr;
    }
    if (Math.abs(pixelAspect(width, height) - ar) > 0.02) {
      height = (width * imgAr) / ar;
    }
  } else {
    width = Math.max(MIN, Math.min(1, width));
    height = Math.max(MIN, Math.min(1, height));
  }

  left = Math.max(0, Math.min(1 - width, left));
  top = Math.max(0, Math.min(1 - height, top));
  return { left, top, width, height };
}

export function pixelAspectOfBox(box, imageAspect = 1) {
  const imgAr = Math.max(0.01, Number(imageAspect) || 1);
  return (Number(box.width) * imgAr) / Number(box.height);
}

/**
 * Largest on-ratio crop that still fits the photo (full width or full height),
 * centred on the image or on a product box [x, y, w, h] in fractions.
 */
export function maxFitCropBox(aspectRatio, imageAspect = 1, focus = null) {
  const ar = Number(aspectRatio) > 0 ? Number(aspectRatio) : 1;
  const imgAr = Math.max(0.01, Number(imageAspect) || 1);
  let width = 1;
  let height = (width * imgAr) / ar;
  if (height > 1) {
    height = 1;
    width = (height * ar) / imgAr;
  }
  let left = (1 - width) / 2;
  let top = (1 - height) / 2;
  if (Array.isArray(focus) && focus.length >= 4) {
    const cx = Number(focus[0]) + Number(focus[2]) / 2;
    const cy = Number(focus[1]) + Number(focus[3]) / 2;
    if (Number.isFinite(cx) && Number.isFinite(cy)) {
      left = cx - width / 2;
      top = cy - height / 2;
    }
  }
  return clampCropBox({ left, top, width, height }, ar, imgAr);
}