import { geminiUrl, vertexUrl } from './copy.js';
import { mintServiceAccountToken } from './vertexAuth.js';
import { qaDecision, faceShouldBeHidden } from './qaLoop.js';

const CLASSIFY_PROMPT = `You score one supplier product photo for a fashion listing. Reply with JSON only:
{"sharpness":0to1,"resolution_ok":true,"watermark":false,"text_overlay":false,"text_language":"","collage":false,"size_chart":false,"banner":false,"presentation":"on-model|flat-lay|lifestyle|detail|other","background":"clean|busy","angle":"front|side|back|detail|other","variant":"colour name or empty","product_box":{"x":0,"y":0,"w":1,"h":1}}
product_box is the garment's box as fractions of the frame. Mark size charts, collages, banners, watermarks, and any text overlay, including Chinese.`;

function usageFrom(data) {
  const usage = data?.usageMetadata || {};
  return {
    input_tokens: Number(usage.promptTokenCount) || 0,
    output_tokens: Number(usage.candidatesTokenCount) || 0,
  };
}

function textFrom(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts.map((part) => part.text || '').join('');
}

function imageFrom(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const image = parts.find((part) => part.inlineData?.data || part.inline_data?.data);
  const inline = image?.inlineData || image?.inline_data;
  if (!inline?.data) return null;
  return { bytes: Buffer.from(inline.data, 'base64'), mime: inline.mimeType || inline.mime_type || 'image/png' };
}

export function parseModelJson(text) {
  const cleaned = String(text || '').replace(/```json|```/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('Model did not return JSON.');
  return JSON.parse(cleaned.slice(start, end + 1));
}

async function postJson(url, { apiKey, bearer, body }) {
  const headers = { 'Content-Type': 'application/json' };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  else headers['x-goog-api-key'] = apiKey;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60000),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`Model HTTP ${response.status}: ${raw.slice(0, 180)}`);
  return JSON.parse(raw);
}

export function createModelClient({ gemini, vertex, visionModel, imageModel }) {
  const ready = Boolean(gemini?.apiKey || (vertex?.project && (vertex.apiKey || vertex.credentials)));
  if (!ready) return null;
  const source = gemini?.apiKey ? 'gemini' : 'vertex';

  async function endpoint(model, body) {
    if (source === 'gemini') {
      return postJson(geminiUrl(model), { apiKey: gemini.apiKey, body });
    }
    const bearer = vertex.credentials ? await mintServiceAccountToken(vertex.credentials) : '';
    return postJson(vertexUrl({
      project: vertex.project,
      location: vertex.location || 'us-central1',
      model,
    }), { apiKey: vertex.apiKey, bearer, body });
  }

  return {
    source,
    label: source === 'vertex' ? 'Vertex' : 'Gemini',
    visionModel,
    imageModel,
    async classify({ bytes, mime }) {
      const data = await endpoint(visionModel, {
        contents: [{
          role: 'user',
          parts: [
            { text: CLASSIFY_PROMPT },
            { inlineData: { mimeType: mime || 'image/jpeg', data: Buffer.from(bytes).toString('base64') } },
          ],
        }],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
      });
      const parsed = parseModelJson(textFrom(data));
      return { ...normalizeClass(parsed), usage: usageFrom(data) };
    },
    async generateImage({ prompt, reference }) {
      const parts = [{ text: prompt }];
      if (reference?.bytes) {
        parts.push({
          inlineData: {
            mimeType: reference.mime || 'image/jpeg',
            data: Buffer.from(reference.bytes).toString('base64'),
          },
        });
      }
      const data = await endpoint(imageModel, {
        contents: [{ role: 'user', parts }],
        generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
      });
      const image = imageFrom(data);
      if (!image) throw new Error('Image model returned no image.');
      return { ...image, usage: usageFrom(data) };
    },
    async reviewImage({ output, reference, prompt }) {
      const data = await endpoint(visionModel, {
        contents: [{
          role: 'user',
          parts: [
            { text: `Compare the generated photo to the reference. The prompt was: ${prompt}\nReply JSON only: {"colour_preserved":true,"cut_preserved":true,"texture_preserved":true,"extra_limbs":false,"missing_limbs":false,"bad_fingers":false,"face_visible":false,"text":false,"logos":false,"watermarks":false,"product_in_frame":true}` },
            { inlineData: { mimeType: reference?.mime || 'image/jpeg', data: Buffer.from(reference.bytes).toString('base64') } },
            { inlineData: { mimeType: output.mime || 'image/jpeg', data: Buffer.from(output.bytes).toString('base64') } },
          ],
        }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json' },
      });
      const decision = qaDecision(parseModelJson(textFrom(data)), { faceShouldBeCropped: faceShouldBeHidden(prompt) });
      decision.usage = usageFrom(data);
      return decision;
    },
  };
}

function normalizeClass(raw) {
  const box = raw.product_box || {};
  return {
    sharpness: clamp01(raw.sharpness),
    resolution_ok: raw.resolution_ok !== false,
    watermark: Boolean(raw.watermark),
    text_overlay: Boolean(raw.text_overlay),
    collage: Boolean(raw.collage),
    size_chart: Boolean(raw.size_chart),
    banner: Boolean(raw.banner),
    presentation: oneOf(raw.presentation, ['on-model', 'flat-lay', 'lifestyle', 'detail', 'other'], 'other'),
    background: oneOf(raw.background, ['clean', 'busy'], 'busy'),
    angle: oneOf(raw.angle, ['front', 'side', 'back', 'detail', 'other'], 'other'),
    variant: String(raw.variant || '').slice(0, 40),
    product_box: {
      x: clamp01(box.x),
      y: clamp01(box.y),
      w: clamp01(box.w || 1),
      h: clamp01(box.h || 1),
    },
  };
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function oneOf(value, allowed, fallback) {
  const text = String(value || '').toLowerCase();
  return allowed.includes(text) ? text : fallback;
}

export function mockClassify(name) {
  const n = String(name || '').toLowerCase();
  const base = {
    sharpness: 0.82,
    resolution_ok: true,
    watermark: false,
    text_overlay: false,
    collage: false,
    size_chart: false,
    banner: false,
    presentation: 'on-model',
    background: 'clean',
    angle: 'front',
    variant: 'Black',
    product_box: { x: 0.18, y: 0.08, w: 0.64, h: 0.84 },
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  if (n.includes('chart')) return { ...base, size_chart: true, presentation: 'other', angle: 'other' };
  if (n.includes('banner')) return { ...base, banner: true, text_overlay: true, presentation: 'other' };
  if (n.includes('collage')) return { ...base, collage: true, presentation: 'other' };
  if (n.includes('watermark')) return { ...base, watermark: true };
  if (n.includes('sand') || n.includes('white')) return { ...base, variant: 'Sand', angle: 'front' };
  if (n.includes('side')) return { ...base, angle: 'side' };
  if (n.includes('back')) return { ...base, angle: 'back' };
  if (n.includes('detail')) return { ...base, angle: 'detail', presentation: 'detail', sharpness: 0.9 };
  if (n.includes('life')) return { ...base, presentation: 'lifestyle', background: 'busy' };
  if (n.includes('flat')) return { ...base, presentation: 'flat-lay' };
  if (n.includes('soft')) return { ...base, sharpness: 0.35 };
  return base;
}

export function createMockClient() {
  return {
    source: 'mock',
    label: 'Mock model',
    visionModel: 'mock',
    imageModel: 'mock',
    async classify({ name }) {
      return mockClassify(name);
    },
    async generateImage() {
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        'base64',
      );
      return { bytes: png, mime: 'image/png', usage: { input_tokens: 0, output_tokens: 0 } };
    },
    async reviewImage({ prompt }) {
      return {
        ...qaDecision({
          colour_preserved: true,
          cut_preserved: true,
          texture_preserved: true,
          extra_limbs: false,
          missing_limbs: false,
          bad_fingers: false,
          face_visible: false,
          text: false,
          logos: false,
          watermarks: false,
          product_in_frame: true,
        }, { faceShouldBeCropped: faceShouldBeHidden(prompt) }),
        usage: { input_tokens: 0, output_tokens: 0 },
      };
    },
  };
}
