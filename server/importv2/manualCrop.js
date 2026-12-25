/**
 * Review-panel crops: one box, or a max-size centred box for several images.
 */
import fs from 'node:fs';
import { writeFileReplacing } from './fileWrite.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { clampCropBox, maxFitCropBox } from './cropMath.js';
import { aspectToDimensions } from './imageCrop.js';
import { bytesForToken, dataDirectory } from '../media.js';

/** `/m/<token>` media file, not a pipeline derivative. */
export function mediaTokenFromUrl(url) {
  const value = String(url || '').split('?')[0];
  if (value.includes('/m/pipeline/')) return '';
  const match = value.match(/\/m\/([a-f0-9]{20,64})$/i);
  return match ? match[1] : '';
}

function bufferFromLocalUrl(url) {
  const value = String(url || '').split('?')[0];
  const token = mediaTokenFromUrl(value);
  if (token) {
    const bytes = bytesForToken(dataDirectory(), token);
    if (bytes) return bytes;
  }
  const pipe = value.match(/^\/m\/pipeline\/([^/]+)\/([^/]+)$/);
  if (!pipe) return null;
  const root = path.join(dataDirectory(), 'pipeline-images');
  const file = path.join(root, pipe[1], pipe[2]);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return null;
  return fs.readFileSync(file);
}

export function bustPipelineUrl(jobId, filename, rev) {
  const base = `/m/pipeline/${jobId}/${filename}`;
  return rev ? `${base}?v=${rev}` : base;
}

async function bufferFromRemote(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const resp = await fetch(url, {
      signal: AbortSignal.timeout(6000),
      headers: { 'User-Agent': 'Mozilla/5.0' },
    });
    if (resp.ok) return Buffer.from(await resp.arrayBuffer());
  } catch { /* try the next source */ }
  return null;
}

const isCropPath = (v) => /-crop\.jpe?g$/i.test(String(v || '').split('?')[0]);

/** Local original URL of an image that has not been cropped yet. */
function localOriginalUrl(img) {
  if (img?.orig_url) return img.orig_url;
  if (img?.crop_box) return '';
  for (const u of [img?.source_url, img?.url, img?.pipeline_url]) {
    const v = String(u || '').split('?')[0];
    if (v.startsWith('/m/') && !isCropPath(v)) return v;
  }
  return '';
}

/**
 * Bytes of the UNTOUCHED original. Never returns a `-crop` file or the pipeline
 * file once a crop box exists, so repeat crops never crop the crop.
 */
export async function loadImageBuffer(img) {
  if (img?.orig_file && fs.existsSync(img.orig_file) && !isCropPath(img.orig_file)) {
    return fs.readFileSync(img.orig_file);
  }
  for (const url of [img?.orig_url, img?.source_url, img?.url]) {
    if (!url || isCropPath(url)) continue;
    const local = bufferFromLocalUrl(url);
    if (local) return local;
  }
  const hasFile = img?.file && fs.existsSync(img.file) && !isCropPath(img.file);
  if (hasFile && !img.crop_box) return fs.readFileSync(img.file);
  for (const url of [img?.source_url, img?.url]) {
    if (isCropPath(url)) continue;
    const remote = await bufferFromRemote(url);
    if (remote) return remote;
  }
  if (!img?.crop_box && img?.pipeline_url && !isCropPath(img.pipeline_url)) {
    const local = bufferFromLocalUrl(img.pipeline_url);
    if (local) return local;
  }
  return null;
}

/** Max-fit crop box. With `withMeta`, returns `{ box, meta }` so the source is measured once. */
export async function planMaxCrop(buf, shape, productBox, withMeta = false) {
  const sharp = (await import('sharp')).default;
  const meta = await sharp(buf, { failOn: 'none' }).metadata();
  const imgAr = (meta.width || 1) / (meta.height || 1);
  const [a, b] = String(shape || '1:1').split(':').map(Number);
  const ar = a > 0 && b > 0 ? a / b : 1;
  const box = maxFitCropBox(ar, imgAr, productBox || null);
  return withMeta ? { box, meta } : box;
}

export async function renderFractionCrop(buf, cropBox, shape, knownMeta = null) {
  const sharp = (await import('sharp')).default;
  const meta = knownMeta || await sharp(buf, { failOn: 'none' }).metadata();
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
  const out = await sharp(buf, { failOn: 'none' })
    .extract({ left: extractLeft, top: extractTop, width: extractW, height: extractH })
    .resize(tw, th, { fit: 'fill', kernel: 'lanczos3' })
    .toColorspace('srgb')
    .jpeg({ quality: 86, progressive: true, mozjpeg: false })
    .toBuffer();
  return { buf: out, cropBox: box, width: tw, height: th };
}

export async function writeReviewCrop(job, img, cropBox, shape, srcBuf = null, meta = null) {
  const buf = srcBuf || await loadImageBuffer(img);
  if (!buf) return { error: 'No source image — cannot crop' };
  let rendered;
  try {
    rendered = await renderFractionCrop(buf, cropBox, shape, meta);
  } catch (err) {
    return { error: err.message || 'Crop failed' };
  }
  const outDir = path.join(dataDirectory(), 'pipeline-images', String(job.id));
  fs.mkdirSync(outDir, { recursive: true });
  // Per-image filename: AI images carry no id/filename, so key them on their /m/<token>
  // (kept in source_url after a crop) or a hash of their source URL. Never a shared name.
  const token = mediaTokenFromUrl(img.source_url) || mediaTokenFromUrl(img.url);
  const base = token
    || (img.filename ? path.parse(String(img.filename)).name : '')
    || img.id
    || createHash('sha1').update(String(img.source_url || img.url || '')).digest('hex').slice(0, 16);
  const rawName = /-crop$/i.test(String(base)) ? `${base}.jpg` : `${base}-crop.jpg`;
  const filename = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_') || 'crop.jpg';
  const filePath = path.join(outDir, filename);
  if (!filePath.startsWith(outDir + path.sep)) return { error: 'Invalid crop filename' };
  if (img.file && path.resolve(img.file) === filePath && !isCropPath(img.file)) {
    return { error: 'Refusing to overwrite the original image' };
  }
  writeFileReplacing(filePath, rendered.buf);
  const rev = Date.now();
  return {
    image: {
      ...img,
      orig_file: img.orig_file || (!img.crop_box && img.file && !isCropPath(img.file) ? img.file : ''),
      orig_url: localOriginalUrl(img),
      file: filePath,
      filename,
      pipeline_url: bustPipelineUrl(job.id, filename, rev),
      crop_box: rendered.cropBox,
      crop_rev: rev,
    },
  };
}
