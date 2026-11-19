/**
 * Import v2 — Smart 4:5 crop (§6).
 * Centre on product_box. Product fills 78–86% of frame (default 82%).
 * Canvas extension on clean backgrounds. Never cut the product.
 * Output: sRGB, EXIF stripped, progressive JPEG q86 mozjpeg, 1080×1350 (or store override).
 */

const DEFAULT_FILL = 0.82;
const MIN_FILL = 0.78;
const MAX_FILL = 0.86;
const MAX_UPSCALE = 1.6;
const JPEG_QUALITY = 86;
const MAX_FILE_SIZE = 450 * 1024; // 450 KB

/**
 * Compute the median colour of a narrow edge strip (for canvas extension).
 * @param {Buffer} buf
 * @param {Function} sharpFn
 * @returns {Promise<{r:number,g:number,b:number}>}
 */
async function medianEdgeColour(buf, sharpFn) {
  const meta = await sharpFn(buf).metadata();
  const w = meta.width;
  const h = meta.height;
  const strip = 6; // px

  // Extract edge pixels from all 4 sides
  const { data } = await sharpFn(buf)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const channels = meta.channels || 3;
  const rs = [], gs = [], bs = [];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (y < strip || y >= h - strip || x < strip || x >= w - strip) {
        const idx = (y * w + x) * channels;
        rs.push(data[idx]);
        gs.push(data[idx + 1]);
        bs.push(data[idx + 2]);
      }
    }
  }

  const median = (arr) => { arr.sort((a, b) => a - b); return arr[Math.floor(arr.length / 2)] || 255; };
  return { r: median(rs), g: median(gs), b: median(bs) };
}

/**
 * Check if a background is "uniform" (low variance in edge strip).
 * @param {Buffer} buf
 * @param {Function} sharpFn
 * @returns {Promise<boolean>}
 */
async function isUniformBackground(buf, sharpFn) {
  const meta = await sharpFn(buf).metadata();
  const w = meta.width;
  const h = meta.height;
  const strip = 6;

  const { data } = await sharpFn(buf).greyscale().raw().toBuffer({ resolveWithObject: true });

  let sum = 0, sumSq = 0, count = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (y < strip || y >= h - strip || x < strip || x >= w - strip) {
        const v = data[y * w + x];
        sum += v;
        sumSq += v * v;
        count++;
      }
    }
  }

  if (count === 0) return false;
  const mean = sum / count;
  const variance = sumSq / count - mean * mean;
  return variance < 400; // low variance = uniform
}

/**
 * Smart crop an image to target dimensions, centred on product_box.
 *
 * @param {Buffer} buf - source image bytes
 * @param {Function} sharpFn - sharp constructor
 * @param {Object} opts
 * @param {[number,number,number,number]|null} opts.productBox - [x,y,w,h] fractions 0–1
 * @param {string} opts.type - image type from vision (hero, on_model, etc.)
 * @param {string} opts.background - clean_white, clean_plain, busy, etc.
 * @param {boolean} opts.fullProductVisible
 * @param {number} opts.targetWidth - default 1080
 * @param {number} opts.targetHeight - default 1350
 * @param {boolean} opts.isShoeOrBag - optical centre shift
 * @returns {Promise<{ buf: Buffer, dropped: string|null }>}
 */
export async function smartCrop(buf, sharpFn, opts = {}) {
  const {
    productBox = null,
    type = 'hero',
    background = 'clean_white',
    fullProductVisible = true,
    targetWidth = 1080,
    targetHeight = 1350,
    isShoeOrBag = false,
  } = opts;

  const meta = await sharpFn(buf).metadata();
  const srcW = meta.width;
  const srcH = meta.height;

  // Target aspect
  const targetAspect = targetWidth / targetHeight;

  // Determine product box in pixels (default: centre 80%)
  let boxX, boxY, boxW, boxH;
  if (productBox) {
    boxX = Math.round(productBox[0] * srcW);
    boxY = Math.round(productBox[1] * srcH);
    boxW = Math.round(productBox[2] * srcW);
    boxH = Math.round(productBox[3] * srcH);
  } else {
    boxX = Math.round(srcW * 0.1);
    boxY = Math.round(srcH * 0.1);
    boxW = Math.round(srcW * 0.8);
    boxH = Math.round(srcH * 0.8);
  }

  // Determine fill ratio based on type
  const isLoose = type === 'on_model' || type === 'lifestyle';
  const fillTarget = isLoose ? 0.60 : DEFAULT_FILL;

  // Compute frame size to achieve the fill target
  // The product should fill fillTarget of the limiting dimension
  const productAspect = boxW / boxH;
  let frameW, frameH;

  if (targetAspect > productAspect) {
    // Frame is wider than product — height is the limiting dimension
    frameH = Math.round(boxH / fillTarget);
    frameW = Math.round(frameH * targetAspect);
  } else {
    // Frame is taller than product — width is the limiting dimension
    frameW = Math.round(boxW / fillTarget);
    frameH = Math.round(frameW / targetAspect);
  }

  // Centre on product box (with optical shift for shoes/bags)
  let centreX = boxX + boxW / 2;
  let centreY = boxY + boxH / 2;
  if (isShoeOrBag && !isLoose) {
    centreY -= frameH * 0.02; // slightly above geometric centre
  }

  // Compute crop region
  let cropX = Math.round(centreX - frameW / 2);
  let cropY = Math.round(centreY - frameH / 2);

  // Check if we need to extend the canvas
  const needsExtend = cropX < 0 || cropY < 0 || cropX + frameW > srcW || cropY + frameH > srcH;

  if (needsExtend && (background === 'busy' || background === 'outdoor')) {
    // On busy backgrounds, don't extend — reframe looser or drop
    // Try to fit within source
    frameW = Math.min(frameW, srcW);
    frameH = Math.min(frameH, srcH);
    cropX = Math.max(0, Math.min(cropX, srcW - frameW));
    cropY = Math.max(0, Math.min(cropY, srcH - frameH));

    // Check if product is still inside
    if (cropX > boxX || cropY > boxY || cropX + frameW < boxX + boxW || cropY + frameH < boxY + boxH) {
      return { buf: null, dropped: 'cant_frame' };
    }
  }

  let pipeline;

  if (needsExtend && background !== 'busy' && background !== 'outdoor') {
    // Extend canvas with background colour
    const bgCol = await medianEdgeColour(buf, sharpFn);

    // Compute extension amounts
    const extLeft = Math.max(0, -cropX);
    const extTop = Math.max(0, -cropY);
    const extRight = Math.max(0, (cropX + frameW) - srcW);
    const extBottom = Math.max(0, (cropY + frameH) - srcH);

    // Sharp applies extract against original dimensions when chained,
    // so we must materialise the extended buffer first.
    const extBuf = await sharpFn(buf)
      .extend({
        top: extTop,
        bottom: extBottom,
        left: extLeft,
        right: extRight,
        background: bgCol,
      })
      .toBuffer();

    pipeline = sharpFn(extBuf);
    cropX = cropX + extLeft;
    cropY = cropY + extTop;
  } else {
    // Clamp to source bounds — ensure frameW/frameH don't exceed source
    frameW = Math.min(frameW, srcW);
    frameH = Math.min(frameH, srcH);
    cropX = Math.max(0, Math.min(cropX, srcW - frameW));
    cropY = Math.max(0, Math.min(cropY, srcH - frameH));
    pipeline = sharpFn(buf);
  }

  // Extract the frame region
  pipeline = pipeline.extract({
    left: cropX,
    top: cropY,
    width: frameW,
    height: frameH,
  });

  // Resize to target dimensions (may upscale)
  const scale = targetWidth / frameW;
  if (scale > MAX_UPSCALE) {
    return { buf: null, dropped: 'low_res_after_crop' };
  }

  pipeline = pipeline.resize(targetWidth, targetHeight, {
    fit: 'fill',
    kernel: 'lanczos3',
  });

  // Light unsharp mask if upscaled
  if (scale > 1.05) {
    pipeline = pipeline.sharpen({ sigma: 0.6 });
  }

  // Output: sRGB, strip EXIF, progressive JPEG, mozjpeg
  pipeline = pipeline
    .toColorspace('srgb')
    .rotate() // auto-orient from EXIF
    .jpeg({
      quality: JPEG_QUALITY,
      progressive: true,
      mozjpeg: true,
    });

  let output = await pipeline.toBuffer();

  // If over max file size, reduce quality
  if (output.length > MAX_FILE_SIZE) {
    output = await sharpFn(output)
      .jpeg({ quality: 78, progressive: true, mozjpeg: true })
      .toBuffer();
  }

  return { buf: output, dropped: null };
}

/**
 * Parse a store's aspect setting into target dimensions.
 * Default: 4:5 → 1080×1350. Adler Bay 3:4 → 1080×1440.
 * @param {string} aspect - e.g. "4:5", "3:4"
 * @returns {{ width: number, height: number }}
 */
export function aspectToDimensions(aspect = '4:5') {
  const match = String(aspect).match(/^(\d+):(\d+)$/);
  if (!match) return { width: 1080, height: 1350 };
  const w = Number(match[1]);
  const h = Number(match[2]);
  // Always 1080 wide, height proportional
  return { width: 1080, height: Math.round(1080 * h / w) };
}
