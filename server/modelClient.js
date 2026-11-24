import { geminiUrl, vertexUrl } from './copy.js';
import { downscaleForVision } from './media.js';
import { mintServiceAccountToken } from './vertexAuth.js';
import { qaDecision, faceShouldBeHidden } from './qaLoop.js';
import { withVertexGate } from './vertexGate.js';

const QA_RUBRIC = `Score image 2 against image 1. JSON only:
{"colour_preserved":true,"cut_preserved":true,"texture_preserved":true,"extra_limbs":false,"missing_limbs":false,"bad_fingers":false,"face_visible":false,"text":false,"logos":false,"watermarks":false,"product_in_frame":true}
Same garment colour, cut, and texture. face_visible is true when eyes or a nose are in frame.`;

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
  const source = vertex?.project && (vertex.apiKey || vertex.credentials) ? 'vertex' : 'gemini';

  function endpoint(model, body) {
    return withVertexGate(() => endpointOnce(model, body));
  }

  async function endpointOnce(model, body) {
    const modelName = String(model || '');
    if (source === 'gemini') {
      return postJson(geminiUrl(modelName), { apiKey: gemini.apiKey, body });
    }
    const project = vertex.project;
    const location = vertex.location || 'us-central1';
    const bearer = vertex.credentials ? await mintServiceAccountToken(vertex.credentials) : '';
    return postJson(vertexUrl({ project, location, model: modelName }), {
      apiKey: vertex.apiKey,
      bearer,
      body,
    });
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
    async reviewImage({ output, reference, prompt }) {
      const smallOut = await downscaleForVision(output.bytes);
      const smallRef = reference?.bytes ? await downscaleForVision(reference.bytes) : null;
      const parts = [{ text: QA_RUBRIC }];
      if (smallRef) parts.push({ inlineData: { mimeType: 'image/jpeg', data: Buffer.from(smallRef.bytes).toString('base64') } });
      parts.push({ inlineData: { mimeType: 'image/jpeg', data: Buffer.from(smallOut.bytes).toString('base64') } });
      const data = await endpoint(visionModel, {
        contents: [{ role: 'user', parts }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json', thinkingConfig: { thinkingBudget: 0 } },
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
