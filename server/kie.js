// Image generation and edits go through Kie only.
// Docs: https://docs.kie.ai/market/google/nanobanana2 (same createTask contract)
// and https://kie.ai/nano-banana-2-1 (model nano-banana-2-1, November 2026).
// Auth: Authorization: Bearer KIE_API_KEY
// Create: POST https://api.kie.ai/api/v1/jobs/createTask
// Poll:   GET  https://api.kie.ai/api/v1/jobs/recordInfo?taskId=
// Upload: POST https://kieai.redpandaai.co/api/file-base64-upload
//         https://docs.kie.ai/file-upload-api/upload-file-base-64

const API = 'https://api.kie.ai';
const UPLOAD = 'https://kieai.redpandaai.co';
const DEFAULT_MODEL = 'nano-banana-2-1';
const USD_PER_CREDIT = 0.005;

const tasks = new Set();
const callbacks = new Map();

export function acceptKieCallback(body) {
  const data = body?.data || {};
  if (!data.taskId || !tasks.has(data.taskId)) return { ok: false };
  callbacks.set(data.taskId, body);
  return { ok: true };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultLog(cost) {
  if (process.env.NODE_ENV === 'test') return;
  const usd = Number.isFinite(cost.usd) ? ` ($${cost.usd.toFixed(3)})` : '';
  console.log(`Kie image ${cost.model} ${cost.taskId}: ${cost.credits} credits${usd}`);
}

async function kieFetch(fetchImpl, url, options, { attempts, pause }) {
  let last = new Error('Kie request failed.');
  for (let i = 0; i < attempts; i += 1) {
    const response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(20000) });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { msg: text.slice(0, 180) }; }
    const code = Number(data.code || response.status);
    const retry = response.status === 429 || code === 429 || response.status === 455 || code === 455 || response.status >= 500 || code >= 500;
    if (retry && i < attempts - 1) {
      last = new Error(data.msg || `Kie ${code}`);
      await pause(200 * (i + 1));
      continue;
    }
    if (!response.ok || (data.code && Number(data.code) !== 200)) {
      throw new Error(data.msg || `Kie ${code}`);
    }
    return data;
  }
  throw last;
}

export function createKieClient({
  apiKey,
  model = process.env.KIE_IMAGE_MODEL || DEFAULT_MODEL,
  fetchImpl = fetch,
  pause = sleep,
  timeoutMs = 120000,
  pollMs = 1500,
  attempts = 3,
  log = defaultLog,
} = {}) {
  if (!apiKey) return null;
  const headers = { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' };

  async function upload(reference) {
    if (reference?.url && /^https:\/\//i.test(reference.url)) return reference.url;
    if (!reference?.bytes) return '';
    const mime = reference.mime || 'image/jpeg';
    const uploaded = await kieFetch(fetchImpl, `${UPLOAD}/api/file-base64-upload`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        base64Data: `data:${mime};base64,${Buffer.from(reference.bytes).toString('base64')}`,
        uploadPath: 'images',
        fileName: 'reference.jpg',
      }),
    }, { attempts, pause });
    const url = uploaded.data?.downloadUrl;
    if (!url) throw new Error('Kie upload did not return a file URL.');
    return url;
  }

  return {
    provider: 'kie',
    model,
    async generateImage({ prompt, reference, aspect = '4:5', resolution = '1K', callBackUrl = '' }) {
      const imageUrl = await upload(reference);
      const created = await kieFetch(fetchImpl, `${API}/api/v1/jobs/createTask`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model,
          ...(callBackUrl ? { callBackUrl } : {}),
          input: {
            prompt: String(prompt || '').slice(0, 20000),
            image_input: imageUrl ? [imageUrl] : [],
            aspect_ratio: aspect || 'auto',
            resolution: resolution || '1K',
            output_format: 'jpg',
          },
        }),
      }, { attempts, pause });
      const taskId = created.data?.taskId;
      if (!taskId) throw new Error('Kie did not return a task id.');
      tasks.add(taskId);
      const deadline = Date.now() + timeoutMs;
      let detail = null;
      while (Date.now() < deadline) {
        const pushed = callbacks.get(taskId);
        detail = pushed || await kieFetch(fetchImpl, `${API}/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        }, { attempts: 2, pause });
        const state = detail.data?.state;
        if (state === 'success' || state === 'fail') break;
        await pause(pollMs);
        detail = null;
      }
      callbacks.delete(taskId);
      if (detail?.data?.state !== 'success') {
        throw new Error(detail?.data?.failMsg || 'Kie image task timed out.');
      }
      const parsed = typeof detail.data.resultJson === 'string' ? JSON.parse(detail.data.resultJson) : (detail.data.resultJson || {});
      const remote = parsed.resultUrls?.[0] || detail.data.response?.resultUrls?.[0];
      if (!remote) throw new Error('Kie returned no image URL.');
      const file = await fetchImpl(remote, { signal: AbortSignal.timeout(20000) });
      if (!file.ok) throw new Error(`Kie image download failed (${file.status}).`);
      const bytes = Buffer.from(await file.arrayBuffer());
      const credits = Number(detail.data.creditsConsumed);
      const cost = {
        provider: 'kie',
        taskId,
        model,
        credits: Number.isFinite(credits) ? credits : null,
        usd: Number.isFinite(credits) ? Math.round(credits * USD_PER_CREDIT * 1000) / 1000 : null,
        resolution: resolution || '1K',
        seconds: Number(detail.data.costTime) || null,
      };
      log(cost);
      return { bytes, mime: 'image/jpeg', usage: { input_tokens: 0, output_tokens: 0 }, cost };
    },
  };
}

export function createMockKie() {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  return {
    provider: 'kie',
    model: 'mock',
    async generateImage() {
      return {
        bytes: png,
        mime: 'image/png',
        usage: { input_tokens: 0, output_tokens: 0 },
        cost: { provider: 'kie', model: 'mock', credits: 0, usd: 0, taskId: 'mock' },
      };
    },
  };
}
