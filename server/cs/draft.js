// Draft a support reply: one Vertex Gemini call per ticket per run, with a
// template-only fallback that never crashes the run. Mock mode never calls out.
import { geminiUrl, vertexUrl } from '../copy.js';
import { resolveGemini, resolveVertex } from '../settings.js';
import { mintServiceAccountToken } from '../vertexAuth.js';
import { withVertexGate } from '../vertexGate.js';
import { DRAFT_MODEL, PROMPT_VERSION, buildSystemPrompt, buildUserPrompt, renderFallback } from './prompts.js';
import { qaDraft } from './qa.js';
import { supportMockEnabled } from './mock.js';
import { listCsStores } from './schema.js';

export { supportMockEnabled };

async function callText({ url, apiKey, bearer, system, user }) {
  const headers = { 'Content-Type': 'application/json' };
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  else headers['x-goog-api-key'] = apiKey;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { temperature: 0.4, thinkingConfig: { thinkingBudget: 0 } },
    }),
    signal: AbortSignal.timeout(20000),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${raw.slice(0, 200)}`);
  const data = JSON.parse(raw);
  const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
  if (!text.trim()) throw new Error('Model returned no text.');
  const usage = data.usageMetadata || {};
  return { text: text.trim(), tokens: (Number(usage.promptTokenCount) || 0) + (Number(usage.candidatesTokenCount) || 0) };
}

async function callVertexOrGemini(db, { system, user }) {
  const vertex = resolveVertex(db);
  const gemini = resolveGemini(db);
  const errors = [];
  if (vertex?.project && (vertex.apiKey || vertex.credentials)) {
    try {
      const url = vertexUrl({ project: vertex.project, location: vertex.location || 'us-central1', model: DRAFT_MODEL });
      const bearer = vertex.credentials ? await mintServiceAccountToken(vertex.credentials) : '';
      const result = await withVertexGate(() => callText({ url, apiKey: vertex.apiKey, bearer, system, user }));
      return { ...result, model: `vertex/${DRAFT_MODEL}` };
    } catch (error) {
      errors.push(`Vertex: ${error.message}`);
    }
  }
  if (gemini?.apiKey) {
    try {
      const result = await withVertexGate(() => callText({ url: geminiUrl(DRAFT_MODEL), apiKey: gemini.apiKey, system, user }));
      return { ...result, model: `gemini/${DRAFT_MODEL}` };
    } catch (error) {
      errors.push(`Gemini: ${error.message}`);
    }
  }
  const error = new Error(errors.join(' | ') || 'No Vertex or Gemini key.');
  error.noModel = errors.length === 0;
  throw error;
}

// draftReply(db, { store, decision, facts, thread }) ->
//   { body, model, is_mock, qa_ok, qa_reasons, prompt_version, tokens }
// Never throws: on model failure it returns the template fallback.
export async function draftReply(db, { store, decision, facts, thread, mockBody, instruction = '', otherStores: otherStoresOpt }) {
  const base = { prompt_version: PROMPT_VERSION, tokens: 0 };
  const otherStores = otherStoresOpt || (db ? listCsStores(db).filter((row) => row.store_slug !== store.store_slug) : []);
  if (supportMockEnabled()) {
    const body = mockBody || renderFallback({ decision, facts, store });
    const qa = qaDraft(body, { decision, facts, store, otherStores });
    return { ...base, body, model: 'mock', is_mock: 1, qa_ok: qa.ok ? 1 : 0, qa_reasons: qa.reasons.join('; ') };
  }
  try {
    const system = buildSystemPrompt(store, { otherStores });
    const user = buildUserPrompt({ decision, facts, store, thread, instruction });
    const result = await callVertexOrGemini(db, { system, user });
    const qa = qaDraft(result.text, { decision, facts, store, otherStores });
    return { ...base, body: result.text, model: result.model, is_mock: 0, qa_ok: qa.ok ? 1 : 0, qa_reasons: qa.reasons.join('; '), tokens: result.tokens };
  } catch (error) {
    const body = renderFallback({ decision, facts, store });
    const qa = qaDraft(body, { decision, facts, store, otherStores });
    return { ...base, body, model: 'template-fallback', is_mock: 0, qa_ok: qa.ok ? 1 : 0, qa_reasons: qa.reasons.join('; '), error: error.message };
  }
}
