import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { cropRect } from './crop.js';

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function dataDirectory() {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(process.cwd(), 'data');
}

export function mediaDir(dataDir) {
  const dir = path.join(dataDir, 'media');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function cropToFile(dataDir, bytes, { aspect, focus, token }) {
  const image = sharp(bytes, { failOn: 'none' });
  const meta = await image.metadata();
  const rect = cropRect({
    width: meta.width || 1,
    height: meta.height || 1,
    aspect,
    focus,
  });
  const out = await sharp(bytes, { failOn: 'none' })
    .extract({ left: rect.left, top: rect.top, width: rect.width, height: rect.height })
    .jpeg({ quality: 86 })
    .toBuffer();
  const name = `${token || randomBytes(18).toString('hex')}.jpg`;
  const file = path.join(mediaDir(dataDir), name);
  fs.writeFileSync(file, out);
  return {
    token: name.replace(/\.jpg$/, ''),
    filename: name,
    abs_path: file,
    mime: 'image/jpeg',
    bytes: out,
    width: rect.width,
    height: rect.height,
    crop: rect,
  };
}

export function bytesForToken(dataDir, token) {
  const file = readMediaFile(dataDir, token);
  if (!file) return null;
  return fs.readFileSync(file);
}

export function readMediaFile(dataDir, token) {
  if (!/^[a-f0-9]{20,64}$/.test(String(token || ''))) return null;
  const file = path.join(mediaDir(dataDir), `${token}.jpg`);
  const root = mediaDir(dataDir);
  if (!file.startsWith(root)) return null;
  if (!fs.existsSync(file)) return null;
  return file;
}

// Drops a fixed top band so eyes and nose leave the frame. No model call.
export async function cropFaceOff(bytes, { fraction = 0.18 } = {}) {
  const image = sharp(bytes, { failOn: 'none' });
  const meta = await image.metadata();
  const width = meta.width || 1;
  const height = meta.height || 1;
  if (height < 40 || width < 40) return bytes;
  const top = Math.min(height - 2, Math.max(1, Math.round(height * fraction)));
  return image.extract({ left: 0, top, width, height: height - top }).toBuffer();
}

export async function downscaleForVision(bytes, maxEdge = 512) {
  const image = sharp(bytes, { failOn: 'none' });
  const meta = await image.metadata();
  const edge = Math.max(meta.width || 0, meta.height || 0);
  if (edge && edge <= maxEdge) return { bytes, mime: 'image/jpeg', width: meta.width || edge, height: meta.height || edge };
  const out = await image.resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 70 }).toBuffer();
  const sized = await sharp(out).metadata();
  return { bytes: out, mime: 'image/jpeg', width: sized.width || maxEdge, height: sized.height || maxEdge };
}

export async function readImageSource(url, { dataDir, fetchImpl = fetch, publicDir }) {
  const value = String(url || '').trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    const response = await fetchImpl(value, { signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error(`Could not fetch supplier image (${response.status}).`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const mime = response.headers.get('content-type') || 'image/jpeg';
    return { url: value, bytes, mime: mime.split(';')[0], sha256: sha256(bytes), name: path.basename(new URL(value).pathname) };
  }
  const relative = value.replace(/^\//, '');
  const local = path.resolve(publicDir || path.join(process.cwd(), 'public'), relative);
  if (!local.startsWith(path.resolve(publicDir || path.join(process.cwd(), 'public')))) return null;
  if (!fs.existsSync(local)) return null;
  const bytes = fs.readFileSync(local);
  return { url: value, bytes, mime: 'image/jpeg', sha256: sha256(bytes), name: path.basename(local) };
}
