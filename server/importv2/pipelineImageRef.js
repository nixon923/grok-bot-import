/**
 * One resolver for "which pipeline image does this reference mean?".
 *
 * The desk, the plugin and older saved jobs name the same photo in different ways: its id,
 * its file name (with or without extension), a /m/ token, a proxied or plain URL, or an
 * older id that only shares the supplier source URL. Every image action (set thumbnail,
 * add colour, keep, hero, crop, drop) uses this, so "Image not in pipeline gallery" cannot
 * appear for a photo that is in the gallery, the generated list, the tray or the dropped list.
 */

import { sourceKey } from './colourMatch.js';
import { unwrapProxiedUrl } from './imageProxy.js';

const POOLS = ['gallery', 'generated', 'tray', 'dropped'];

function stripExt(name) {
  return String(name || '').replace(/\.[a-z0-9]+$/i, '');
}

function baseName(value) {
  const text = String(unwrapProxiedUrl(value) || value || '').split('?')[0];
  return text.split('/').pop() || '';
}

function urlsOf(img) {
  return [img?.url, img?.source_url, img?.pipeline_url]
    .map((u) => String(u || '').trim())
    .filter(Boolean);
}

/** Exact identity: id, legacy id, file name, or an identical URL. */
function strictMatch(img, ref, plain) {
  if (!img) return false;
  const id = String(img.id || '');
  if (id && (id === ref || id === plain)) return true;
  if (img.legacy_id && String(img.legacy_id) === ref) return true;
  const file = String(img.filename || '');
  if (file) {
    const refBase = baseName(ref);
    if (file === ref || file === refBase || stripExt(file) === ref || stripExt(file) === stripExt(refBase)) return true;
  }
  return urlsOf(img).some((url) => url === ref || url.split('?')[0] === plain);
}

/** Same photo by another name: shared supplier key, /m/ token, or pipeline path. */
function looseMatch(img, ref) {
  if (!img) return false;
  const key = sourceKey(ref);
  if (!key) return false;
  if (img.id && sourceKey(img.id) === key) return true;
  if (urlsOf(img).some((url) => sourceKey(url) === key)) return true;
  if (ref.length >= 8 && urlsOf(img).some((url) => url.includes(ref))) return true;
  return false;
}

function poolList(payload, pool) {
  const pipeline = payload?.image_pipeline || {};
  if (pool === 'gallery') return pipeline.gallery || [];
  if (pool === 'generated') return payload?.generated_images || [];
  if (pool === 'tray') return pipeline.supplier_tray || [];
  return pipeline.dropped || [];
}

/**
 * Find an image by any reference. Exact matches win over looser ones, and the gallery
 * wins over the tray and dropped lists.
 * @returns {{ img: object, pool: 'gallery'|'generated'|'tray'|'dropped', index: number } | null}
 */
export function findPipelineImage(payload, ref, { pools = POOLS } = {}) {
  const text = String(ref || '').trim();
  if (!text) return null;
  const plain = String(unwrapProxiedUrl(text) || text).split('?')[0];
  for (const matcher of [(img) => strictMatch(img, text, plain), (img) => looseMatch(img, text)]) {
    for (const pool of pools) {
      const list = poolList(payload, pool);
      const index = Array.isArray(list) ? list.findIndex(matcher) : -1;
      if (index >= 0) return { img: list[index], pool, index };
    }
  }
  return null;
}

/** The URL the desk and the Shopify push use for this image. */
export function pipelineUrlOf(img, jobId = '') {
  if (!img) return '';
  if (img.pipeline_url && String(img.pipeline_url).startsWith('/m/')) return img.pipeline_url;
  if (img.filename && jobId) return `/m/pipeline/${jobId}/${img.filename}`;
  return img.url || img.source_url || '';
}

/** A gallery entry for an image restored from the tray or dropped list. Keeps files and crops. */
export function galleryEntryFrom(img) {
  const url = img.url || img.source_url || img.pipeline_url || '';
  return {
    ...img,
    id: img.id,
    url,
    source_url: img.source_url || url,
    type: img.type || 'detail',
    view: img.view || 'na',
    hero_score: img.hero_score ?? 3,
    colour: img.colour ?? null,
    quality: img.quality ?? 3,
    reason: undefined,
  };
}

/**
 * Resolve a thumbnail reference for a colour chip. A photo that is only in the tray or the
 * dropped list is brought into the gallery first, so the chip is accepted and the push uploads it.
 * `gallery` is the live array that will be saved.
 * @returns {{ img: object, url: string, pool: string } | null}
 */
export function resolveThumbnail(payload, gallery, ref, jobId = '') {
  const hit = findPipelineImage(payload, ref);
  if (!hit) return null;
  if (hit.pool === 'tray' || hit.pool === 'dropped') {
    if (hit.pool === 'dropped') {
      const dropped = payload.image_pipeline?.dropped;
      if (Array.isArray(dropped)) dropped.splice(hit.index, 1);
    }
    const already = (gallery || []).some((g) => g.id && g.id === hit.img.id);
    if (!already) gallery.push(galleryEntryFrom(hit.img));
  }
  const url = pipelineUrlOf(hit.img, jobId);
  return url ? { img: hit.img, url, pool: hit.pool } : null;
}

export const _test = { strictMatch, looseMatch, baseName };
