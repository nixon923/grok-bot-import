/**
 * Pass-through proxy for raw 1688 / alicdn photos. Nothing is written to disk.
 * Images we already serve under /m/ stay as they are.
 */

const ALLOWED_HOST = /(^|\.)1688\.com$|(^|\.)alicdn\.com$/i;

export const IMG_PROXY_MAX_BYTES = 8 * 1024 * 1024;
export const IMG_PROXY_TIMEOUT_MS = 12000;

/** Recover the real supplier URL from a same-origin /img?u= proxy src. */
export function unwrapProxiedUrl(url) {
  const text = String(url || '').trim();
  if (!text) return '';
  try {
    const parsed = text.startsWith('/') ? new URL(text, 'http://localhost') : new URL(text);
    if (parsed.pathname === '/img' || parsed.pathname.endsWith('/img')) {
      const dest = parsed.searchParams.get('u');
      if (dest) return dest;
    }
  } catch { /* keep original */ }
  return text;
}


export function supplierHostAllowed(url) {
  try {
    return ALLOWED_HOST.test(new URL(String(url)).hostname);
  } catch {
    return false;
  }
}

/** Same-origin src for a raw supplier URL. Local /m/ and data URLs are unchanged. */
export function displayImageUrl(url) {
  const text = String(url || '').trim();
  if (!text || text.startsWith('/') || text.startsWith('data:')) return text;
  if (/^https?:\/\//i.test(text) && supplierHostAllowed(text)) {
    return `/img?u=${encodeURIComponent(text)}`;
  }
  return text;
}

export function cropImageSrc(img, jobId = '') {
  const own = img?.pipeline_url || (img?.filename && jobId ? `/m/pipeline/${jobId}/${img.filename}` : '');
  if (own && own.startsWith('/m/')) return own;
  return displayImageUrl(img?.source_url || img?.url || own || '');
}

/**
 * Image the crop editor should load. A saved crop_box is a fraction of the
 * ORIGINAL picture, so once an image has been cropped the editor must open the
 * original and not the already-cropped file; otherwise the box lands in the wrong place
 * (and "Crop all" would leave nothing to move).
 */
export function cropEditorSrc(img, jobId = '') {
  if (img?.crop_box) {
    const source = String(img.source_url || '').trim();
    if (source) return displayImageUrl(source);
    const url = String(img.url || '').trim();
    if (url && url !== img.pipeline_url && !url.includes('/m/pipeline/')) return displayImageUrl(url);
  }
  return cropImageSrc(img, jobId);
}

export async function readSupplierImage(url, fetchImpl = fetch) {
  if (!supplierHostAllowed(url)) {
    const error = new Error('Image host is not allowed.');
    error.status = 400;
    throw error;
  }
  const response = await fetchImpl(url, {
    headers: {
      Referer: 'https://detail.1688.com/',
      'User-Agent': 'Mozilla/5.0',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(IMG_PROXY_TIMEOUT_MS),
  });
  if (!response.ok) {
    const error = new Error(`Upstream image HTTP ${response.status}`);
    error.status = 502;
    throw error;
  }
  if (!response.body) {
    const error = new Error('Upstream image was empty.');
    error.status = 502;
    throw error;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > IMG_PROXY_MAX_BYTES) {
      await reader.cancel();
      const error = new Error('Image is too large.');
      error.status = 413;
      throw error;
    }
    chunks.push(Buffer.from(value));
  }
  return {
    bytes: Buffer.concat(chunks),
    contentType: response.headers.get('content-type') || 'image/jpeg',
  };
}
