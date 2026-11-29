/**
 * Review panel image list (generated + pipeline gallery only).
 */

import { applyImageOrder } from './galleryReorder.js';

const SIZE_CHART_HINT = /size[\s_-]*chart|尺码|尺寸表/i;

export function isSizeChartEntry(img, payload = {}) {
  const url = String(img?.url || img || '');
  if (SIZE_CHART_HINT.test(url)) return true;
  const scUrl = payload.sizeChartImageUrl || payload.size_chart_image_url || '';
  if (scUrl && url && url === scUrl) return true;
  const candidates = payload.sizeChartCandidates || [];
  for (const c of candidates) {
    const cu = typeof c === 'string' ? c : c?.url;
    if (cu && url === cu) return true;
  }
  const chartIds = (payload.image_pipeline?.sizeCharts || []).map((s) => s.id || s);
  if (img?.id && chartIds.includes(img.id)) return true;
  if (img?.type === 'size_chart') return true;
  if (img?.type === 'description') {
    if (SIZE_CHART_HINT.test(String(img?.alt || ''))) return true;
  }
  return false;
}

function imageSortRank(entry) {
  const type = String(entry?.type || '').toLowerCase();
  const view = String(entry?.view || '').toLowerCase();
  if (type === 'generated') return 0;
  if (view === 'on_model' || type === 'on_model') return 1;
  if (view === 'product' || type === 'product' || type === 'detail') return 2;
  if (view === 'packshot' || type === 'packshot' || type === 'white') return 4;
  return 3;
}

export function sortPanelImages(images) {
  return [...images].sort((a, b) => {
    const ra = imageSortRank(a);
    const rb = imageSortRank(b);
    if (ra !== rb) return ra - rb;
    const ha = Number(a?.hero_score ?? 3);
    const hb = Number(b?.hero_score ?? 3);
    if (ha !== hb) return hb - ha;
    return 0;
  });
}

export function withCropToken(url, rev) {
  if (!url || rev == null || rev === '') return url || '';
  if (/[?&]v=/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}v=${rev}`;
}

export function pipelineImgUrl(img, jobId) {
  if (!img) return '';
  const url = img.pipeline_url || (img.filename && jobId ? `/m/pipeline/${jobId}/${img.filename}` : '') || img.url || '';
  return withCropToken(url, img.crop_rev);
}

/**
 * @param {object} payload
 * @param {string} jobId
 */
export function buildPanelImages(payload, jobId) {
  const out = [];
  const seen = new Set();
  const add = (url, meta = {}) => {
    if (!url || seen.has(url)) return;
    if (isSizeChartEntry({ ...meta, url }, payload)) return;
    seen.add(url);
    const token = String(url).match(/\/m\/([a-f0-9]{20,64})(?:\?|$)/i);
    const id = meta.id || (token && !String(url).includes('/m/pipeline/') ? token[1] : '');
    out.push({ ...meta, ...(id ? { id } : {}), url });
  };

  for (const g of payload.generated_images || []) {
    add(g.url, g);
  }
  for (const img of payload.image_pipeline?.gallery || []) {
    if (isSizeChartEntry(img, payload)) continue;
    add(pipelineImgUrl(img, jobId), img);
  }

  const sorted = sortPanelImages(out);
  // A manual drag order wins over the default sort, on the desk and in the Shopify push.
  return applyImageOrder(sorted, payload.image_pipeline?.image_order);
}

/**
 * Keep hero index when the image list changes but the job is the same.
 */
export function preserveShotIndex(prevIndex, prevImages, nextImages) {
  const prev = prevImages?.[prevIndex];
  if (!prev) return 0;
  if (prev.id) {
    const byId = (nextImages || []).findIndex((im) => im?.id && im.id === prev.id);
    if (byId >= 0) return byId;
  }
  const prevUrl = prev.url;
  if (!prevUrl) return 0;
  const idx = (nextImages || []).findIndex((im) => im?.url === prevUrl);
  return idx >= 0 ? idx : Math.min(prevIndex, Math.max(0, (nextImages?.length || 1) - 1));
}

export const _test = { isSizeChartEntry, imageSortRank };
