/**
 * Import v2 — Smart crop.
 * Centre on the product. The product fills about 70% of the frame's long side.
 * A page margin, gutter, or inner backdrop edge is trimmed, never shown.
 * If the frame needs more canvas than the photo has, the background is extended.
 * Never upscale past 1.6× and never cut the product.
 * Output: sRGB, EXIF stripped, progressive JPEG q86 mozjpeg, 1080 px on the short side.
 */

const DEFAULT_FILL = 0.70;
const MIN_FILL = 0.55;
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

function regionMean(data, w, h, x0, y0, x1, y1) {
  let s = 0;
  let n = 0;
  const step = 2;
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      s += data[y * w + x];
      n++;
    }
  }
  return n ? s / n : 0;
}

/**
 * Page margin, gutter, or an inner backdrop card: a flat band outside a
 * straight edge, with flat photo-background just inside. The product's own
 * outline is not a full-length straight edge with a flat interior.
 * @returns {Promise<{left:number,top:number,width:number,height:number}>}
 */
export async function detectSafeRect(buf, sharpFn) {
  const meta = await sharpFn(buf).metadata();
  const w = meta.width || 1;
  const h = meta.height || 1;
  const { data } = await sharpFn(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
  const maxBand = Math.round(Math.min(w, h) * 0.22);
  let left = 0;
  let right = w;
  let top = 0;
  let bottom = h;

  const sides = [
    { axis: 'x', from: 4, dir: 1, limit: maxBand, apply: (at) => { left = at + 3; } },
    { axis: 'x', from: w - 5, dir: -1, limit: w - maxBand, apply: (at) => { right = at - 2; } },
    { axis: 'y', from: 4, dir: 1, limit: maxBand, apply: (at) => { top = at + 3; } },
    { axis: 'y', from: h - 5, dir: -1, limit: h - maxBand, apply: (at) => { bottom = at - 2; } },
  ];

  for (const side of sides) {
    for (let at = side.from; side.dir > 0 ? at < side.limit : at > side.limit; at += side.dir) {
      if (edgeFraction(data, w, h, side.axis, at) < 0.72) continue;
      let outerVar;
      let innerVar;
      let outerMean;
      let innerMean;
      if (side.axis === 'x' && side.dir > 0) {
        outerVar = regionVariance(data, w, h, 0, 0, at, h);
        innerVar = regionVariance(data, w, h, at + 4, 0, Math.min(w, at + 18), h);
        outerMean = regionMean(data, w, h, 0, 0, at, h);
        innerMean = regionMean(data, w, h, at + 4, 0, Math.min(w, at + 18), h);
      } else if (side.axis === 'x') {
        outerVar = regionVariance(data, w, h, at + 1, 0, w, h);
        innerVar = regionVariance(data, w, h, Math.max(0, at - 18), 0, at - 3, h);
        outerMean = regionMean(data, w, h, at + 1, 0, w, h);
        innerMean = regionMean(data, w, h, Math.max(0, at - 18), 0, at - 3, h);
      } else if (side.dir > 0) {
        outerVar = regionVariance(data, w, h, 0, 0, w, at);
        innerVar = regionVariance(data, w, h, 0, at + 4, w, Math.min(h, at + 18));
        outerMean = regionMean(data, w, h, 0, 0, w, at);
        innerMean = regionMean(data, w, h, 0, at + 4, w, Math.min(h, at + 18));
      } else {
        outerVar = regionVariance(data, w, h, 0, at + 1, w, h);
        innerVar = regionVariance(data, w, h, 0, Math.max(0, at - 18), w, at - 3);
        outerMean = regionMean(data, w, h, 0, at + 1, w, h);
        innerMean = regionMean(data, w, h, 0, Math.max(0, at - 18), w, at - 3);
      }
      if (outerVar > 140 || innerVar > 240 || innerMean < 185) continue;
      if (Math.abs(innerMean - outerMean) < 16) continue;
      side.apply(at);
      break;
    }
  }

  // A backdrop card or a shoe fills most of a line. A caption does not.
  // Step just inside that span so the card edge itself is not in the frame.
  function contentSpan(axis) {
    const count = axis === 'y' ? h : w;
    const length = axis === 'y' ? w : h;
    let first = null;
    let last = null;
    for (let i = 0; i < count; i++) {
      let dark = 0;
      let n = 0;
      for (let j = 0; j < length; j += 2) {
        n++;
        const v = axis === 'y' ? data[i * w + j] : data[j * w + i];
        if (v < 232) dark++;
      }
      if (n && dark / n > 0.5) {
        if (first == null) first = i;
        last = i;
      }
    }
    return { first, last };
  }
  const rows = contentSpan('y');
  const cols = contentSpan('x');
  if (rows.first != null && cols.first != null && rows.last > rows.first && cols.last > cols.first) {
    // Only a backdrop card: the middle of the span is a flat light field,
    // and the outside is a white page. A shoe on a studio ground is not a card.
    let cardish = 0;
    let darkPx = 0;
    let seen = 0;
    for (let y = rows.first; y <= rows.last; y += 3) {
      for (let x = cols.first; x <= cols.last; x += 3) {
        seen++;
        const v = data[y * w + x];
        if (v < 120) darkPx++;
        else if (v >= 170 && v < 246) cardish++;
      }
    }
    const outside = rows.first > 4 ? regionMean(data, w, h, 0, 0, w, Math.min(rows.first, 10)) : 0;
    if (seen && cardish / seen > 0.68 && darkPx / seen < 0.22 && outside > 246 && rows.first > 8) {
      left = cols.first > 6 ? cols.first + 4 : 0;
      right = w - 1 - cols.last > 6 ? cols.last - 3 : w;
      top = rows.first + 4;
      bottom = h - 1 - rows.last > 6 ? rows.last - 3 : h;
    }
  }

  // A thin white page margin beside a flat backdrop. A shoe on white is
  // left alone because the pixels just inside the margin are the product.
  function lineMedianAt(axis, at) {
    const vals = [];
    const n = axis === 'y' ? w : h;
    for (let i = 0; i < n; i += 3) vals.push(axis === 'y' ? data[at * w + i] : data[i * w + at]);
    if (!vals.length) return 0;
    vals.sort((a, b) => a - b);
    return { mid: vals[vals.length >> 1], spread: vals[vals.length - 1] - vals[0] };
  }
  const sideTrim = [
    { axis: 'x', from: 0, dir: 1, limit: Math.round(w * 0.18), set: (at) => { left = Math.max(left, at + 2); } },
    { axis: 'x', from: w - 1, dir: -1, limit: w - Math.round(w * 0.18), set: (at) => { right = Math.min(right, at - 1); } },
    { axis: 'y', from: 0, dir: 1, limit: Math.round(h * 0.18), set: (at) => { top = Math.max(top, at + 2); } },
    { axis: 'y', from: h - 1, dir: -1, limit: h - Math.round(h * 0.18), set: (at) => { bottom = Math.min(bottom, at - 1); } },
  ];
  for (const s of sideTrim) {
    const edge = lineMedianAt(s.axis, s.from);
    if (edge.mid < 248 || edge.spread > 20) continue;
    let boundary = null;
    for (let at = s.from; s.dir > 0 ? at < s.limit : at > s.limit; at += s.dir) {
      const row = lineMedianAt(s.axis, at);
      if (row.mid > 246 && row.spread < 24) continue;
      boundary = at;
      break;
    }
    if (boundary == null || Math.abs(boundary - s.from) < 6) continue;
    const inside = lineMedianAt(s.axis, boundary + s.dir * 6);
    if (inside.mid > 180 && inside.mid < 246) s.set(boundary);
  }

  if (right - left < w * 0.35 || bottom - top < h * 0.22) {
    return { left: 0, top: 0, width: w, height: h };
  }
  return { left, top, width: right - left, height: bottom - top };
}

/** Foreground against the background colour, inside the safe photo. Fractions of the full frame. */
export async function foregroundBox(buf, sharpFn, safe = null) {
  const meta = await sharpFn(buf).metadata();
  const w = meta.width || 1;
  const h = meta.height || 1;
  const rect = safe || { left: 0, top: 0, width: w, height: h };
  const { data } = await sharpFn(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
  const m = Math.max(4, Math.round(Math.min(rect.width, rect.height) * 0.08));
  const patches = [
    [rect.left + 2, rect.top + 2],
    [rect.left + rect.width - m - 2, rect.top + 2],
    [rect.left + 2, rect.top + rect.height - m - 2],
    [rect.left + rect.width - m - 2, rect.top + rect.height - m - 2],
  ];
  const vals = [];
  for (const [x0, y0] of patches) {
    for (let y = y0; y < y0 + m; y++) {
      for (let x = x0; x < x0 + m; x++) {
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        vals.push(data[y * w + x]);
      }
    }
  }
  if (!vals.length) return null;
  vals.sort((a, b) => a - b);
  const light = vals.filter((v) => v > 140);
  const use = light.length > vals.length * 0.35 ? light : vals;
  const bg = use[Math.floor(use.length / 2)];
  let minX = w;
  let maxX = 0;
  let minY = h;
  let maxY = 0;
  let found = false;
  const step = Math.max(1, Math.round(Math.min(w, h) / 380));
  const x1 = rect.left + rect.width;
  const y1 = rect.top + rect.height;
  for (let y = rect.top; y < y1; y += step) {
    for (let x = rect.left; x < x1; x += step) {
      if (Math.abs(data[y * w + x] - bg) < 28) continue;
      found = true;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (!found || maxX <= minX || maxY <= minY) return null;
  const padX = Math.round(w * 0.012);
  const padY = Math.round(h * 0.012);
  minX = Math.max(0, minX - padX);
  minY = Math.max(0, minY - padY);
  maxX = Math.min(w - 1, maxX + padX);
  maxY = Math.min(h - 1, maxY + padY);
  return [minX / w, minY / h, (maxX - minX) / w, (maxY - minY) / h];
}

async function sampleInnerColour(buf, sharpFn, rect) {
  const { data, info } = await sharpFn(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const ch = info.channels || 3;
  const m = Math.max(4, Math.round(Math.min(rect.width, rect.height) * 0.06));
  const inset = Math.max(m + 2, Math.round(Math.min(rect.width, rect.height) * 0.1));
  const patches = [
    [rect.left + inset, rect.top + inset],
    [rect.left + rect.width - m - inset, rect.top + inset],
    [rect.left + inset, rect.top + rect.height - m - inset],
    [rect.left + rect.width - m - inset, rect.top + rect.height - m - inset],
  ];
  const rs = [];
  const gs = [];
  const bs = [];
  for (const [x0, y0] of patches) {
    for (let y = y0; y < y0 + m; y++) {
      for (let x = x0; x < x0 + m; x++) {
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const i = (y * w + x) * ch;
        const luma = data[i] * 0.3 + data[i + 1] * 0.5 + data[i + 2] * 0.2;
        if (luma < 175) continue;
        rs.push(data[i]);
        gs.push(data[i + 1]);
        bs.push(data[i + 2]);
      }
    }
  }
  const med = (arr) => {
    if (!arr.length) return 245;
    arr.sort((a, b) => a - b);
    return arr[Math.floor(arr.length / 2)];
  };
  return { r: med(rs), g: med(gs), b: med(bs) };
}

function sideIsGradient(data, w, h, rect, side) {
  const band = 14;
  let x0 = rect.left;
  let y0 = rect.top;
  let x1 = rect.left + rect.width;
  let y1 = rect.top + rect.height;
  if (side === 'top') y1 = Math.min(y1, y0 + band);
  if (side === 'bottom') y0 = Math.max(y0, y1 - band);
  if (side === 'left') x1 = Math.min(x1, x0 + band);
  if (side === 'right') x0 = Math.max(x0, x1 - band);
  let dark = 0;
  let n = 0;
  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      n++;
      if (data[y * w + x] < 110) dark++;
    }
  }
  // A shoe touching the edge is not a gradient. Mirroring it ghosts the product.
  if (!n || dark / n > 0.04) return false;
  const variance = regionVariance(data, w, h, x0, y0, x1, y1);
  return variance > 420 && variance < 2200;
}

async function mirrorStrip(buf, sharpFn, rect, side, length, span) {
  const band = Math.max(8, Math.min(28, Math.round(Math.min(rect.width, rect.height) * 0.06)));
  let extract;
  if (side === 'top') extract = { left: rect.left, top: rect.top, width: rect.width, height: band };
  if (side === 'bottom') extract = { left: rect.left, top: rect.top + rect.height - band, width: rect.width, height: band };
  if (side === 'left') extract = { left: rect.left, top: rect.top, width: band, height: rect.height };
  if (side === 'right') extract = { left: rect.left + rect.width - band, top: rect.top, width: band, height: rect.height };
  let img = sharpFn(buf).extract(extract).blur(6);
  if (side === 'top' || side === 'bottom') img = img.flip();
  else img = img.flop();
  const width = side === 'left' || side === 'right' ? length : span;
  const height = side === 'top' || side === 'bottom' ? length : span;
  return img.resize(Math.max(1, width), Math.max(1, height), { fit: 'fill' }).toBuffer();
}

/**
 * Cover crop without canvas padding — product centred, no white bars.
 */
export async function coverProductCrop(buf, sharpFn, opts = {}) {
  const {
    productBox = null,
    targetWidth = 1080,
    targetHeight = 1350,
    fill: fillOverride,
  } = opts;

  const meta = await sharpFn(buf).metadata();
  const srcW = meta.width || 1;
  const srcH = meta.height || 1;
  const targetAspect = targetWidth / targetHeight;
  const fill = fillOverride ?? DEFAULT_FILL;

  const box = productBox
    ? {
      x: Math.round(productBox[0] * srcW),
      y: Math.round(productBox[1] * srcH),
      w: Math.max(1, Math.round(productBox[2] * srcW)),
      h: Math.max(1, Math.round(productBox[3] * srcH)),
    }
    : { x: Math.round(srcW * 0.1), y: Math.round(srcH * 0.1), w: Math.round(srcW * 0.8), h: Math.round(srcH * 0.8) };

  let cropW;
  let cropH;
  const long = Math.max(box.w, box.h) / fill;
  if (targetAspect >= 1) {
    cropW = Math.max(box.w / fill, long);
    cropH = cropW / targetAspect;
    if (cropH < box.h / fill) {
      cropH = box.h / fill;
      cropW = cropH * targetAspect;
    }
  } else {
    cropH = Math.max(box.h / fill, long);
    cropW = cropH * targetAspect;
    if (cropW < box.w / fill) {
      cropW = box.w / fill;
      cropH = cropW / targetAspect;
    }
  }

  // Largest on-ratio window that fits in the photo, centred on the product.
  // May trim the subject; never pad with a white canvas.
  if (cropW > srcW) { cropW = srcW; cropH = cropW / targetAspect; }
  if (cropH > srcH) { cropH = srcH; cropW = cropH * targetAspect; }
  cropW = Math.max(1, Math.min(cropW, srcW));
  cropH = Math.max(1, Math.min(cropH, srcH));
  let cropX = box.x + box.w / 2 - cropW / 2;
  let cropY = box.y + box.h / 2 - cropH / 2;
  cropX = Math.max(0, Math.min(cropX, srcW - cropW));
  cropY = Math.max(0, Math.min(cropY, srcH - cropH));

  const scale = Math.max(targetWidth / cropW, targetHeight / cropH);
  if (scale > MAX_UPSCALE + 0.01) return { buf: null, dropped: 'low_res_after_crop' };

  const out = await sharpFn(buf)
    .extract({
      left: Math.round(cropX),
      top: Math.round(cropY),
      width: Math.max(1, Math.round(cropW)),
      height: Math.max(1, Math.round(cropH)),
    })
    .resize(targetWidth, targetHeight, { fit: 'cover', position: 'centre', kernel: 'lanczos3' })
    .toColorspace('srgb')
    .jpeg({ quality: JPEG_QUALITY, progressive: true, mozjpeg: true })
    .toBuffer();

  return { buf: out, dropped: null, fill: Math.max(box.w, box.h) / Math.max(cropW, cropH), upscale: scale, textCleared: true };
}

/**
 * Smart crop an image to target dimensions, centred on the product.
 *
 * @returns {Promise<{ buf: Buffer|null, dropped: string|null, fill?: number, upscale?: number, textCleared?: boolean }>}
 */
export async function smartCrop(buf, sharpFn, opts = {}) {
  if (opts.coverProduct !== false) {
    return coverProductCrop(buf, sharpFn, opts);
  }
  const {
    productBox = null,
    type = 'hero',
    background = 'clean_white',
    targetWidth = 1080,
    targetHeight = 1350,
    isShoeOrBag = false,
  } = opts;

  const meta = await sharpFn(buf).metadata();
  const srcW = meta.width || 1;
  const srcH = meta.height || 1;
  const targetAspect = targetWidth / targetHeight;
  const canExtend = background !== 'busy' && background !== 'outdoor';
  const safe = await detectSafeRect(buf, sharpFn);
  const measured = await foregroundBox(buf, sharpFn, safe);

  const toPx = (box) => ({
    x: Math.round(box[0] * srcW),
    y: Math.round(box[1] * srcH),
    w: Math.max(1, Math.round(box[2] * srcW)),
    h: Math.max(1, Math.round(box[3] * srcH)),
  });
  const longOf = (b) => Math.max(b.w, b.h);
  const minFrameLong = Math.min(targetWidth, targetHeight) / MAX_UPSCALE;

  function wouldPass(b) {
    const frameLong = Math.max(longOf(b) / DEFAULT_FILL, minFrameLong);
    return longOf(b) / frameLong >= MIN_FILL;
  }

  let box;
  if (productBox) box = toPx(productBox);
  if ((!box || !wouldPass(box)) && measured && wouldPass(toPx(measured))) {
    box = toPx(measured);
  }
  if (box && measured) {
    const m = toPx(measured);
    const inside = m.x >= box.x - 4 && m.y >= box.y - 4
      && m.x + m.w <= box.x + box.w + 8 && m.y + m.h <= box.y + box.h + 8;
    if (inside && box.w * box.h > m.w * m.h * 1.45) box = m;
  }
  if (!box) {
    box = measured ? toPx(measured) : {
      x: Math.round(srcW * 0.1), y: Math.round(srcH * 0.1),
      w: Math.round(srcW * 0.8), h: Math.round(srcH * 0.8),
    };
  }

  // A labelled box can sit inside the real shoe. Use the dark product when it
  // is larger, still passes the 1.6× gate, and is not the whole photograph.
  const darkFrac = await measureDarkBox(buf, sharpFn);
  if (darkFrac) {
    const dark = toPx(darkFrac);
    const darkArea = (dark.w * dark.h) / (srcW * srcH);
    if (darkArea > 0.12 && darkArea < 0.82 && longOf(dark) > longOf(box) * 1.08 && wouldPass(dark)) {
      box = dark;
    }
  }

  // Keep the product inside the photograph. A backdrop edge stays outside the frame.
  box.x = Math.max(safe.left, box.x);
  box.y = Math.max(safe.top, box.y);
  box.w = Math.min(box.w, safe.left + safe.width - box.x);
  box.h = Math.min(box.h, safe.top + safe.height - box.y);
  if (box.w < 8 || box.h < 8) return { buf: null, dropped: 'cant_frame' };

  const isLoose = type === 'on_model' || type === 'lifestyle';
  const fillTarget = opts.fill ?? (isLoose ? 0.66 : DEFAULT_FILL);

  function frameFor(fill) {
    let frameLong = longOf(box) / fill;
    let frameW;
    let frameH;
    if (targetAspect >= 1) {
      frameW = frameLong;
      frameH = frameLong / targetAspect;
    } else {
      frameH = frameLong;
      frameW = frameLong * targetAspect;
    }
    if (box.w > frameW || box.h > frameH) {
      const grow = Math.max(box.w / frameW, box.h / frameH);
      frameW *= grow;
      frameH *= grow;
    }
    return { frameW: Math.max(1, Math.round(frameW)), frameH: Math.max(1, Math.round(frameH)) };
  }

  let { frameW, frameH } = frameFor(fillTarget);
  if (targetWidth / frameW > MAX_UPSCALE) {
    const minW = Math.ceil(targetWidth / MAX_UPSCALE);
    const grow = minW / frameW;
    frameW = minW;
    frameH = Math.max(1, Math.round(frameH * grow));
    const fillNow = longOf(box) / Math.max(frameW, frameH);
    if (fillNow < MIN_FILL) return { buf: null, dropped: 'low_res_after_crop' };
  }

  // Shoes sit a little high: a small extra margin along the bottom.
  let centreX = box.x + box.w / 2;
  let centreY = box.y + box.h / 2;
  if (isShoeOrBag && !isLoose) centreY += frameH * 0.03;

  let cropX = Math.round(centreX - frameW / 2);
  let cropY = Math.round(centreY - frameH / 2);

  let textCleared = !(opts.textBoxes || []).length;
  for (const tb of opts.textBoxes || []) {
    if (!Array.isArray(tb)) continue;
    const tx = tb[0] * srcW;
    const ty = tb[1] * srcH;
    const tw = tb[2] * srcW;
    const th = tb[3] * srcH;
    const hits = !(tx + tw <= cropX || tx >= cropX + frameW || ty + th <= cropY || ty >= cropY + frameH);
    if (!hits) { textCleared = true; continue; }
    if (ty >= box.y + box.h * 0.45) cropY -= (cropY + frameH) - Math.round(ty - 4);
    else if (ty + th <= box.y + box.h * 0.55) cropY = Math.round(ty + th + 4);
    else return { buf: null, dropped: 'text_in_frame' };
    const still = !(tx + tw <= cropX || tx >= cropX + frameW || ty + th <= cropY || ty >= cropY + frameH);
    if (still) return { buf: null, dropped: 'text_in_frame' };
    if (cropX > box.x || cropY > box.y || cropX + frameW < box.x + box.w || cropY + frameH < box.y + box.h) {
      return { buf: null, dropped: 'text_in_frame' };
    }
    textCleared = true;
  }

  const safeRight = safe.left + safe.width;
  const safeBottom = safe.top + safe.height;
  const needsPad = canExtend && (
    cropX < safe.left || cropY < safe.top || cropX + frameW > safeRight || cropY + frameH > safeBottom
  );

  if (!canExtend && (cropX < 0 || cropY < 0 || cropX + frameW > srcW || cropY + frameH > srcH)) {
    frameW = Math.min(frameW, srcW);
    frameH = Math.min(frameH, srcH);
    cropX = Math.max(0, Math.min(cropX, srcW - frameW));
    cropY = Math.max(0, Math.min(cropY, srcH - frameH));
    if (cropX > box.x || cropY > box.y || cropX + frameW < box.x + box.w || cropY + frameH < box.y + box.h) {
      return { buf: null, dropped: 'cant_frame' };
    }
  }

  const srcLeft = Math.max(cropX, safe.left, 0);
  const srcTop = Math.max(cropY, safe.top, 0);
  const srcRight = Math.min(cropX + frameW, safeRight, srcW);
  const srcBottom = Math.min(cropY + frameH, safeBottom, srcH);
  const copyW = srcRight - srcLeft;
  const copyH = srcBottom - srcTop;
  if (copyW < 2 || copyH < 2) return { buf: null, dropped: 'cant_frame' };
  if (srcLeft > box.x + 1 || srcTop > box.y + 1 || srcRight < box.x + box.w - 1 || srcBottom < box.y + box.h - 1) {
    return { buf: null, dropped: 'cant_frame' };
  }

  const destX = srcLeft - cropX;
  const destY = srcTop - cropY;
  const bg = await sampleInnerColour(buf, sharpFn, safe);
  const piece = await sharpFn(buf).extract({
    left: srcLeft, top: srcTop, width: copyW, height: copyH,
  }).toBuffer();

  const pads = [];
  if (needsPad) {
    const { data, info } = await sharpFn(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
    const colour = await sharpFn(buf).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const ch = colour.info.channels || 3;
    const edgeColour = (side) => {
      const band = 8;
      let x0 = srcLeft;
      let y0 = srcTop;
      let x1 = srcRight;
      let y1 = srcBottom;
      if (side === 'left') x1 = Math.min(srcRight, srcLeft + band);
      if (side === 'right') x0 = Math.max(srcLeft, srcRight - band);
      if (side === 'top') y1 = Math.min(srcBottom, srcTop + band);
      if (side === 'bottom') y0 = Math.max(srcTop, srcBottom - band);
      const rs = [];
      const gs = [];
      const bs = [];
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          const i = (y * info.width + x) * ch;
          const luma = colour.data[i] * 0.3 + colour.data[i + 1] * 0.5 + colour.data[i + 2] * 0.2;
          if (luma < 215) continue;
          rs.push(colour.data[i]);
          gs.push(colour.data[i + 1]);
          bs.push(colour.data[i + 2]);
        }
      }
      const med = (arr) => {
        if (!arr.length) return null;
        arr.sort((a, b) => a - b);
        return arr[Math.floor(arr.length / 2)];
      };
      const r = med(rs);
      if (r == null) return bg;
      return { r, g: med(gs), b: med(bs) };
    };
    const regions = [
      ['left', destX, 0, destX, frameH],
      ['right', frameW - (destX + copyW), destX + copyW, frameW - (destX + copyW), frameH],
      ['top', destY, 0, frameW, destY],
      ['bottom', frameH - (destY + copyH), 0, frameW, frameH - (destY + copyH)],
    ];
    for (const [side, length, left, width, height] of regions) {
      if (length < 2 || width < 2 || height < 2) continue;
      if (left < 0 || left + width > frameW || height > frameH) continue;
      const top = side === 'bottom' ? destY + copyH : 0;
      if (top < 0 || top + height > frameH) continue;
      let strip;
      if (sideIsGradient(data, info.width, info.height, safe, side)) {
        const span = side === 'left' || side === 'right' ? height : width;
        strip = await mirrorStrip(buf, sharpFn, safe, side, length, span);
      } else {
        strip = await sharpFn({
          create: { width, height, channels: 3, background: bg },
        }).png().toBuffer();
      }
      const meta = await sharpFn(strip).metadata();
      if ((meta.width || 0) > width || (meta.height || 0) > height) continue;
      pads.push({ input: strip, left, top });
    }
  }

  const scale = targetWidth / frameW;
  if (scale > MAX_UPSCALE + 0.01) return { buf: null, dropped: 'low_res_after_crop' };

  async function render(layers) {
    // Composite must be materialised before resize. Chained resize runs first
    // and leaves the photo at its native size on the finished canvas.
    const composited = await sharpFn({
      create: { width: frameW, height: frameH, channels: 3, background: bg },
    }).composite(layers).png().toBuffer();
    let canvas = sharpFn(composited).resize(targetWidth, targetHeight, { fit: 'fill', kernel: 'lanczos3' });
    if (scale > 1.05) canvas = canvas.sharpen({ sigma: 0.6 });
    return canvas.toColorspace('srgb').jpeg({
      quality: JPEG_QUALITY,
      progressive: true,
      mozjpeg: true,
    }).toBuffer();
  }

  const photo = { input: piece, left: Math.max(0, destX), top: Math.max(0, destY) };
  let output;
  try {
    output = await render([...pads, photo]);
  } catch {
    output = await render([photo]);
  }
  if (output.length > MAX_FILE_SIZE) {
    output = await sharpFn(output).jpeg({ quality: 78, progressive: true, mozjpeg: true }).toBuffer();
  }

  const fillNow = longOf(box) / Math.max(frameW, frameH);
  return { buf: output, dropped: null, fill: fillNow, upscale: scale, textCleared };
}

const SEAM_BAND = 0.08;
const SEAM_FRACTION = 0.42;

function edgeFraction(data, w, h, axis, at) {
  let strong = 0;
  let n = 0;
  const step = Math.max(1, Math.round((axis === 'x' ? h : w) / 280));
  if (axis === 'x') {
    const x = at;
    for (let y = 0; y < h; y += step) {
      n++;
      const a = data[y * w + Math.max(0, x - 1)];
      const b = data[y * w + Math.min(w - 1, x + 1)];
      if (Math.abs(a - b) > 34) strong++;
    }
  } else {
    const y = at;
    for (let x = 0; x < w; x += step) {
      n++;
      const a = data[Math.max(0, y - 1) * w + x];
      const b = data[Math.min(h - 1, y + 1) * w + x];
      if (Math.abs(a - b) > 34) strong++;
    }
  }
  return n ? strong / n : 0;
}

function regionVariance(data, w, h, x0, y0, x1, y1) {
  let s = 0;
  let ss = 0;
  let n = 0;
  const step = 3;
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const v = data[y * w + x];
      s += v;
      ss += v * v;
      n++;
    }
  }
  if (!n) return 0;
  const mean = s / n;
  return ss / n - mean * mean;
}

/**
 * A straight edge in the outer 8% of the frame: a gutter, a second photo,
 * or a border strip. The product itself sits further in on a finished crop.
 */
export function findBorderSeam(data, w, h) {
  const band = Math.max(4, Math.round(Math.min(w, h) * SEAM_BAND));
  const sides = [
    ['left', 'x', 2, band],
    ['right', 'x', w - band, w - 2],
    ['top', 'y', 2, band],
    ['bottom', 'y', h - band, h - 2],
  ];
  for (const [side, axis, from, to] of sides) {
    for (let at = from; at < to; at++) {
      if (edgeFraction(data, w, h, axis, at) >= SEAM_FRACTION) {
        return { side, at: axis === 'x' ? at / w : at / h };
      }
    }
  }
  return null;
}

/** Product's longer side as a fraction of the frame's longer side. */
export function measureProductFill(data, w, h) {
  let minX = w;
  let maxX = 0;
  let minY = h;
  let maxY = 0;
  let found = false;
  const step = Math.max(1, Math.round(Math.min(w, h) / 360));
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      if (data[y * w + x] < 170) {
        found = true;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!found) return 0;
  const productLong = Math.max(maxX - minX, maxY - minY);
  return productLong / Math.max(w, h);
}

export async function frameStats(buf, sharpFn) {
  const { data, info } = await sharpFn(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  return {
    fill: measureProductFill(data, w, h),
    seam: findBorderSeam(data, w, h),
  };
}

/**
 * Cut off a neighbouring photo or gutter stuck to a panel edge.
 * A flat white margin is left alone. A busy strip outside a full-length edge is removed.
 */
export async function trimForeignEdge(buf, sharpFn) {
  const meta = await sharpFn(buf).metadata();
  const w = meta.width || 1;
  const h = meta.height || 1;
  const { data } = await sharpFn(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
  let left = 0;
  let right = w;
  let top = 0;
  let bottom = h;
  const startX = Math.round(w * 0.70);
  const startY = Math.round(h * 0.70);

  for (let x = startX; x < w - 4; x++) {
    if (edgeFraction(data, w, h, 'x', x) < 0.34) continue;
    if (regionVariance(data, w, h, x + 2, 0, w, h) < 400) continue;
    right = x;
    break;
  }
  for (let x = Math.round(w * 0.22); x > 4; x--) {
    if (edgeFraction(data, w, h, 'x', x) < 0.34) continue;
    if (regionVariance(data, w, h, 0, 0, x - 2, h) < 400) continue;
    left = x;
    break;
  }
  for (let y = startY; y < h - 4; y++) {
    if (edgeFraction(data, w, h, 'y', y) < 0.34) continue;
    if (regionVariance(data, w, h, 0, y + 2, w, h) < 400) continue;
    bottom = y;
    break;
  }
  for (let y = Math.round(h * 0.30); y > 4; y--) {
    if (edgeFraction(data, w, h, 'y', y) < 0.34) continue;
    if (regionVariance(data, w, h, 0, 0, w, y - 2) < 400) continue;
    top = y;
    break;
  }

  if (right - left < w * 0.45 || bottom - top < h * 0.45) return buf;
  if (left === 0 && right === w && top === 0 && bottom === h) return buf;
  return sharpFn(buf).extract({
    left, top, width: right - left, height: bottom - top,
  }).toBuffer();
}

/** Tight box around the dark product. A light card behind it counts as background. */
export async function measureDarkBox(buf, sharpFn) {
  const meta = await sharpFn(buf).metadata();
  const w = meta.width || 1;
  const h = meta.height || 1;
  const { data } = await sharpFn(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
  let minX = w;
  let maxX = 0;
  let minY = h;
  let maxY = 0;
  let found = false;
  const step = Math.max(1, Math.round(Math.min(w, h) / 400));
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      if (data[y * w + x] < 165) {
        found = true;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!found || maxX <= minX || maxY <= minY) return null;
  const padX = Math.round(w * 0.015);
  const padY = Math.round(h * 0.015);
  minX = Math.max(0, minX - padX);
  minY = Math.max(0, minY - padY);
  maxX = Math.min(w - 1, maxX + padX);
  maxY = Math.min(h - 1, maxY + padY);
  return [minX / w, minY / h, (maxX - minX) / w, (maxY - minY) / h];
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
