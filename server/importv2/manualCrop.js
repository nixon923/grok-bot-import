/**
 * Review-panel crops: one box, or a max-size centred box for several images.
 */
import fs from 'node:fs';
import path from 'node:path';
import { clampCropBox, maxFitCropBox } from './cropMath.js';
import { aspectToDimensions } from './imageCrop.js';
import { dataDirectory } from '../media.js';

export function bustPipelineUrl(jobId, filename, rev) {
  const base = `/m/pipeline/${jobId}/${filename}`;
  return rev ? `${base}?v=${rev}` : base;
}

export async function loadImageBuffer(img) {
  if (img?.url && /^https?:\/\//i.test(img.url)) {
    try {
      const resp = await fetch(img.url, {
        signal: AbortSignal.timeout(10000),
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (resp.ok) return Buffer.from(await resp.arrayBuffer());
    } catch { /* fall through to the stored file */ }
  }
  if (img?.file && fs.existsSync(img.file)) return fs.readFileSync(img.file);
  return null;
}

export async function planMaxCrop(buf, shape, productBox) {
  const sharp = (await import('sharp')).default;
  const meta = await sharp(buf).metadata();
  const imgAr = (meta.width || 1) / (meta.height || 1);
  const [a, b] = String(shape || '1:1').split(':').map(Number);
  const ar = a > 0 && b > 0 ? a / b : 1;
  return maxFitCropBox(ar, imgAr, productBox || null);
}

export async function renderFractionCrop(buf, cropBox, shape) {
  const sharp = (await import('sharp')).default;
  const meta = await sharp(buf).metadata();
  const srcW = meta.width || 1;
  const srcH = meta.height || 1;
  const imgAr = srcW / srcH;
  const [a, b] = String(shape || '1:1').split(':').map(Number);
  const ar = a > 0 && b > 0 ? a / b : 1;
  const box = clampCropBox(cropBox || maxFitCropBox(ar, imgAr), ar, imgAr);
  const { width: tw, height: th } = aspectToDimensions(shape || '1:1');
  const extractLeft = Math.max(0, Math.min(srcW - 1, Math.round(box.left * srcW)));
  const extractTop = Math.max(0, Math.min(srcH - 1, Math.round(box.top * srcH)));
  const extractW = Math.max(1, Math.min(srcW - extractLeft, Math.round(box.width * srcW)));
  const extractH = Math.max(1, Math.min(srcH - extractTop, Math.round(box.height * srcH)));
  const out = await sharp(buf)
    .extract({ left: extractLeft, top: extractTop, width: extractW, height: extractH })
    .resize(tw, th, { fit: 'fill', kernel: 'lanczos3' })
    .toColorspace('srgb')
    .jpeg({ quality: 86, progressive: true, mozjpeg: true })
    .toBuffer();
  return { buf: out, cropBox: box, width: tw, height: th };
}

export async function writeReviewCrop(job, img, cropBox, shape, srcBuf = null) {
  const buf = srcBuf || await loadImageBuffer(img);
  if (!buf) return { error: 'No source image — cannot crop' };
  let rendered;
  try {
    rendered = await renderFractionCrop(buf, cropBox, shape);
  } catch (err) {
    return { error: err.message || 'Crop failed' };
  }
  const outDir = path.join(dataDirectory(), 'pipeline-images', String(job.id));
  fs.mkdirSync(outDir, { recursive: true });
  const rawName = String(img.filename || `${img.id || 'img'}-crop.jpg`);
  const filename = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_') || 'crop.jpg';
  const filePath = path.join(outDir, filename);
  if (!filePath.startsWith(outDir + path.sep)) return { error: 'Invalid crop filename' };
  fs.writeFileSync(filePath, rendered.buf);
  const rev = Date.now();
  return {
    image: {
      ...img,
      file: filePath,
      filename,
      pipeline_url: bustPipelineUrl(job.id, filename, rev),
      crop_box: rendered.cropBox,
      crop_rev: rev,
    },
  };
}
