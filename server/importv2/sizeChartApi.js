/**
 * POST /api/v2/jobs/:id/size-chart actions (S8).
 */
import { cropToFile, dataDirectory } from '../media.js';
import {
  GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT,
  applySizeChartAdditionalInstructions,
  normalizeSizeChartHtml,
} from './sizeChart.js';
import { callV2Model } from './copyV2.js';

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
  const basePrompt = applySizeChartAdditionalInstructions(
    GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT,
    payload,
  );
  const chartPrompt = `${basePrompt}\n\nIf the image does not contain a size table, respond with exactly NO_CHART. Never estimate measurements.`;
  const imgParts = [];
  try {
    const fetchImpl = opts.fetchImpl || fetch;
    const imgResp = await fetchImpl(url, { signal: AbortSignal.timeout(10_000), headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (imgResp.ok) {
      const buf = Buffer.from(await imgResp.arrayBuffer());
      const mime = (imgResp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
      imgParts.push({ inlineData: { data: buf.toString('base64'), mimeType: mime } });
    }
  } catch { /* fetch failed */ }
  if (!imgParts.length && !opts.vertex && !opts.geminiPool) {
    throw new Error('Could not load size chart image');
  }
  const chartData = await callV2Model({
    vertex: opts.vertex,
    geminiPool: opts.geminiPool,
    model: 'gemini-2.5-flash',
    systemText: chartPrompt,
    parts: [...imgParts, { text: 'Extract the size chart from this image.' }],
    temperature: 0,
  });
  const rawHtml = (chartData?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  // Treat NO_CHART sentinel (or empty/no-table/no-digits) as "no chart" — store nothing
  const rawTrimmed = rawHtml.trim().toUpperCase();
  if (rawTrimmed === 'NO_CHART' || rawTrimmed.startsWith('NO_CHART')) {
    payload.ai_size_chart_html = '';
    return null;
  }
  const cleanHtml = normalizeSizeChartHtml(rawHtml);
  const bodyRows = (cleanHtml?.match(/<tr[\s>]/gi) || []).length;
  const hasDigits = /\d/.test(cleanHtml || '');
  if (!cleanHtml?.includes('<t') || bodyRows < 2 || !hasDigits) {
    payload.ai_size_chart_html = '';
    return null;
  }
  // Sanity-check: extracted size labels must overlap with variant sizes
  const variantSizes = new Set(
    (payload.variants || [])
      .flatMap((v) => [v.size, v.option1, v.option2, v.option3])
      .filter(Boolean)
      .map((s) => String(s).toUpperCase().trim()),
  );
  if (variantSizes.size > 0) {
    const cellText = (cleanHtml.match(/<t[dh][^>]*>([^<]*)<\/t[dh]>/gi) || [])
      .map((cell) => cell.replace(/<[^>]+>/g, '').trim().toUpperCase());
    const overlap = cellText.some((c) => variantSizes.has(c));
    if (!overlap) {
      payload.ai_size_chart_html = '';
      return null;
    }
  }
  payload.ai_size_chart_html = cleanHtml;
  return cleanHtml;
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