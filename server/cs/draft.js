// Draft a support reply: one Vertex Gemini call per ticket per run, with a
// template-only fallback that never crashes the run. Mock mode never calls out.
import { geminiUrl, vertexUrl } from '../copy.js';
import Anthropic from '@anthropic-ai/sdk';
import { resolveClaudeKey, resolveClaudeModel, resolveGemini, resolveVertex } from '../settings.js';
import { draftingSourceFor } from './deskSettings.js';
import { mintServiceAccountToken } from '../vertexAuth.js';
import { withVertexGate } from '../vertexGate.js';
import { DRAFT_MODEL, PROMPT_VERSION, buildSystemPrompt, buildUserPrompt, isNonEnglishLocale, renderFallback } from './prompts.js';
import { qaDraft } from './qa.js';
import { supportMockEnabled } from './mock.js';
import { listCsStores } from './schema.js';
import { playbookText } from './deskSettings.js';

let anthropicFactory = (apiKey) => new Anthropic({ apiKey, timeout: 60_000, maxRetries: 1 });
export function setSupportAnthropicFactory(fn) { anthropicFactory = fn || ((apiKey) => new Anthropic({ apiKey, timeout: 60_000, maxRetries: 1 })); }

function claudeKey(db) {
  try { return db ? resolveClaudeKey(db).value || '' : ''; } catch { return ''; }
}

// Is any API writer set up (Claude key, Vertex or Gemini)? Session-only setups queue instead.
export function apiWriterAvailable(db) {
  if (!db) return false;
  const vertex = resolveVertex(db);
  const gemini = resolveGemini(db);
  return Boolean(claudeKey(db) || (vertex?.project && (vertex.apiKey || vertex.credentials)) || gemini?.apiKey || gemini?.value);
}

// One Claude API call for a support reply (text, not JSON, unless the prompt asks for it).
export async function callClaudeApi(db, { system, user }) {
  const apiKey = claudeKey(db);
  if (!apiKey) throw new Error('No Anthropic API key.');
  const model = resolveClaudeModel(db);
  const client = anthropicFactory(apiKey);
  const params = { model, max_tokens: 2000, system, messages: [{ role: 'user', content: user }] };
  if (/^claude-(opus|sonnet|haiku|fable)-5/.test(model)) params.output_config = { effort: 'low' };
  const response = await client.messages.create(params);
  if (response.stop_reason === 'refusal') throw new Error('Claude declined this reply.');
  const text = (response.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  if (!text) throw new Error('Claude returned no text.');
  const usage = response.usage || {};
  return { text, tokens: (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0), model: `claude/${response.model || model}`, source: 'claude_api' };
}

// The API writer for a store: "Claude API" tries Claude first; everything else tries
// Vertex/Gemini first and uses a Claude key (if saved) when Google fails.
export async function callWriter(db, { system, user, store }) {
  const preferClaude = store && db ? draftingSourceFor(db, store) === 'claude_api' : false;
  const errors = [];
  if (preferClaude) {
    try { return await callClaudeApi(db, { system, user }); } catch (error) { errors.push(`Claude: ${error.message}`); }
  }
  try {
    return { ...(await callVertexOrGemini(db, { system, user })), source: 'gemini' };
  } catch (error) {
    errors.push(error.message);
    if (!preferClaude && claudeKey(db)) {
      try { return await callClaudeApi(db, { system, user }); } catch (e) { errors.push(`Claude: ${e.message}`); }
    }
  }
  throw new Error(errors.join(' | '));
}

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

export async function callVertexOrGemini(db, { system, user }) {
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
  const geminiKey = gemini?.apiKey || gemini?.value || '';
  if (geminiKey) {
    try {
      const result = await withVertexGate(() => callText({ url: geminiUrl(DRAFT_MODEL), apiKey: geminiKey, system, user }));
      return { ...result, model: `gemini/${DRAFT_MODEL}` };
    } catch (error) {
      errors.push(`Gemini: ${error.message}`);
    }
  }
  const error = new Error(errors.join(' | ') || 'No Vertex or Gemini key.');
  error.noModel = errors.length === 0;
  throw error;
}

const JSON_ASK = '\n\nReturn ONLY a JSON object, no markdown: {"body": "<the email reply in the store language>", "customer_translation_en": "<English translation of the customer\'s latest message>", "draft_translation_en": "<English translation of your reply>"}';

// Non-English stores ask for JSON with English translations. If it does not parse,
// the raw text is the body and the translations stay empty.
export function parseTranslatedDraft(text) {
  const raw = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const data = JSON.parse(raw);
    const body = String(data?.body || '').trim();
    if (!body) throw new Error('no body');
    return {
      body,
      customer_translation_en: String(data.customer_translation_en || '').trim() || null,
      draft_translation_en: String(data.draft_translation_en || '').trim() || null,
    };
  } catch {
    return { body: String(text || '').trim(), customer_translation_en: null, draft_translation_en: null };
  }
}

// draftReply(db, { store, decision, facts, thread }) ->
//   { body, model, is_mock, qa_ok, qa_reasons, prompt_version, tokens, draft_source,
//     customer_translation_en?, draft_translation_en? }
// Never throws: on model failure it returns the template fallback.
export async function draftReply(db, { store, decision, facts, thread, mockBody, instruction = '', otherStores: otherStoresOpt }) {
  const base = { prompt_version: PROMPT_VERSION, tokens: 0 };
  const otherStores = otherStoresOpt || (db ? listCsStores(db).filter((row) => row.store_slug !== store.store_slug) : []);
  if (supportMockEnabled()) {
    const body = mockBody || renderFallback({ decision, facts, store });
    const qa = qaDraft(body, { decision, facts, store, otherStores, thread });
    return { ...base, body, model: 'mock', is_mock: 1, draft_source: 'mock', qa_ok: qa.ok ? 1 : 0, qa_reasons: qa.reasons.join('; ') };
  }
  try {
    const system = buildSystemPrompt(store, { playbook: db ? playbookText(db, store.store_slug) : undefined });
    const translate = isNonEnglishLocale(store.locale);
    const user = buildUserPrompt({ decision, facts, store, thread, instruction }) + (translate ? JSON_ASK : '');
    const result = await callWriter(db, { system, user, store });
    const parsed = translate ? parseTranslatedDraft(result.text) : { body: result.text };
    const qa = qaDraft(parsed.body, { decision, facts, store, otherStores, thread });
    return {
      ...base, body: parsed.body, model: result.model, is_mock: 0, draft_source: result.source || 'gemini', qa_ok: qa.ok ? 1 : 0, qa_reasons: qa.reasons.join('; '), tokens: result.tokens,
      customer_translation_en: parsed.customer_translation_en || null, draft_translation_en: parsed.draft_translation_en || null,
    };
  } catch (error) {
    const body = renderFallback({ decision, facts, store });
    const qa = qaDraft(body, { decision, facts, store, otherStores, thread });
    return { ...base, body, model: 'template-fallback', is_mock: 0, draft_source: 'template', qa_ok: qa.ok ? 1 : 0, qa_reasons: qa.reasons.join('; '), error: error.message };
  }
}
