/**
 * POST /api/v2/jobs/:id/size-chart actions (S8).
 */
import { cropToFile, dataDirectory } from '../media.js';
import {
  SIZE_CHART_JSON_PROMPT,
  addDimensionsBullet,
  isBagProduct,
  isClothingProduct,
  normalizeSizeChartHtml,
  parseSizeChartReply,
  shiftStepsFromPayload,
} from './sizeChart.js';
import { callCopyModel } from './copyV2.js';

export function mergeSizeChartCandidates(payload, pipe) {
  const byUrl = new Map();
  for (const c of payload.sizeChartCandidates || []) {
    if (c?.url) byUrl.set(c.url, { id: c.id || null, url: c.url });
  }
  for (const s of pipe?.sizeCharts || []) {
    const url = s.url || s.image_url || '';
    if (url) byUrl.set(url, { id: s.id || null, url });
  }
  const primary = payload.size_chart_image_url || payload.sizeChartImageUrl;
  if (primary && !byUrl.has(primary)) byUrl.set(primary, { url: primary });
  return [...byUrl.values()];
}

export function readSizeChartState(payload) {
  const pipeline = payload.image_pipeline || {};
  return {
    size_chart_image_url: payload.size_chart_image_url || payload.sizeChartImageUrl || '',
    ai_size_chart_html: payload.ai_size_chart_html || '',
    sizeChartCandidates: mergeSizeChartCandidates(payload, pipeline),
  };
}

async function saveDataUrlImage(dataUrl) {
  const m = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
  if (!m) throw new Error('Invalid image data URL');
  const bytes = Buffer.from(m[2], 'base64');
  const stored = await cropToFile(dataDirectory(), bytes, { aspect: '4:5' });
  return `/m/${stored.token}`;
}

export async function regenerateSizeChartHtml(payload, imageUrl, opts = {}) {
  if (opts.mockHtml) {
    payload.ai_size_chart_html = opts.mockHtml;
    return opts.mockHtml;
  }
  if (opts.html) {
    const clean = normalizeSizeChartHtml(opts.html);
    if (!clean?.includes('<t')) throw new Error('Invalid size chart HTML');
    payload.ai_size_chart_html = clean;
    return clean;
  }
  const url = imageUrl || payload.size_chart_image_url || payload.sizeChartImageUrl;
  if (!url) throw new Error('No size chart image');
  const bag = !isClothingProduct(payload.tags || []) && isBagProduct(payload.tags || [], payload.category || '');
  const read = await extractSizeChartFromImage(url, { ...opts, kind: bag ? 'bag' : 'clothing' });
  if (read.fetchFailed && !opts.vertex && !opts.geminiPool) throw new Error('Could not load size chart image');
  if (bag && read.dimensions) {
    payload.ai_dimensions = read.dimensions;
    if (payload.copy?.description_html) {
      payload.copy.description_html = addDimensionsBullet(payload.copy.description_html, read.dimensions, { lang: opts.lang || 'en' });
    }
  }
  if (!read.html) {
    payload.ai_size_chart_html = '';
    return null;
  }
  payload.ai_size_chart_html = read.html;
  payload.ai_size_chart_shift_applied = 0;
  return read.html;
}

/**
 * One Vertex/Gemini call: size chart image → { html, dimensions }. The model returns compact
 * JSON with the numbers as printed; code builds the table (every size row kept, sizes not shifted).
 * Never throws: a failed fetch or call gives empty results.
 */
export async function extractSizeChartFromImage(url, opts = {}) {
  const out = { html: '', dimensions: '', fetchFailed: false };
  const imgParts = [];
  const fetchImpl = opts.fetchImpl || fetch;
  for (let attempt = 0; attempt < (opts.retries ?? 1) + 1 && !imgParts.length; attempt++) {
    try {
      const imgResp = await fetchImpl(url, { signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (imgResp.ok) {
        const buf = Buffer.from(await imgResp.arrayBuffer());
        const mime = (imgResp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
        imgParts.push({ inlineData: { data: buf.toString('base64'), mimeType: mime } });
      }
    } catch { /* retry */ }
  }
  if (!imgParts.length) {
    out.fetchFailed = true;
    return out; // no image, no call
  }
  try {
    const hint = opts.kind === 'bag' ? 'This product is a bag: return dimensions.' : 'This product is clothing.';
    // Claude first when the Claude copy toggle is on, then Vertex → Gemini (same as listing copy).
    const chartData = await (opts.callModel || callCopyModel)({
      vertex: opts.vertex,
      geminiPool: opts.geminiPool,
      model: 'gemini-2.5-flash',
      systemText: SIZE_CHART_JSON_PROMPT,
      parts: [...imgParts, { text: `Read this size chart. ${hint}` }],
      temperature: 0,
    });
    const raw = (chartData?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    const read = parseSizeChartReply(raw);
    out.html = opts.kind === 'bag' ? '' : read.html;
    out.dimensions = read.dimensions;
  } catch (err) {
    console.warn(`[size chart] extraction failed: ${err.message}`);
  }
  return out;
}

/**
 * Apply a size-chart action; mutates payload.
 */
export async function applySizeChartAction(payload, body, opts = {}) {
  const action = String(body?.action || '').toLowerCase();
  if (!action) return { error: 'action required', status: 400 };

  if (action === 'select') {
    const imageUrl = String(body.imageUrl || '').trim();
    if (!imageUrl) return { error: 'imageUrl required', status: 400 };
    payload.size_chart_image_url = imageUrl;
    payload.sizeChartImageUrl = imageUrl;
    await regenerateSizeChartHtml(payload, imageUrl, opts);
  } else if (action === 'paste') {
    if (body.html) {
      await regenerateSizeChartHtml(payload, null, { ...opts, html: body.html });
      // User typed/pasted the labels they want — marker = requested steps (no further shift)
      payload.ai_size_chart_shift_applied = shiftStepsFromPayload(payload);
    } else if (body.imageDataUrl) {
      const url = await saveDataUrlImage(body.imageDataUrl);
      payload.size_chart_image_url = url;
      payload.sizeChartImageUrl = url;
      await regenerateSizeChartHtml(payload, url, opts);
    } else {
      return { error: 'html or imageDataUrl required', status: 400 };
    }
  } else if (action === 'upload') {
    let dataUrl = body.imageDataUrl;
    if (!dataUrl && body.fileBase64) {
      dataUrl = `data:image/jpeg;base64,${body.fileBase64}`;
    }
    if (!dataUrl) return { error: 'file or imageDataUrl required', status: 400 };
    const url = await saveDataUrlImage(dataUrl);
    payload.size_chart_image_url = url;
    payload.sizeChartImageUrl = url;
    await regenerateSizeChartHtml(payload, url, opts);
  } else if (action === 'regenerate') {
    await regenerateSizeChartHtml(payload, null, opts);
  } else {
    return { error: 'Unknown action', status: 400 };
  }

  const state = readSizeChartState(payload);
  return { ok: true, ...state };
}

export const _test = { mergeSizeChartCandidates, saveDataUrlImage };