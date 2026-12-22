// Claude copy override (text only, never images).
//
// When the "Use Claude for copy" setting is on and an Anthropic key is set,
// every listing text call (titles, descriptions, SEO, variants, tone) tries
// Claude first. If Claude fails, the call falls back to Vertex, then Gemini,
// exactly as before. Turning the setting off restores the old path at once.
import Anthropic from '@anthropic-ai/sdk';

export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-6';

// Models that accept server-side refusal fallbacks (`fallbacks: "default"`).
const FALLBACK_MODELS = new Set([
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-opus-5-6',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-6',
  'claude-sonnet-5-5',
]);

const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);

let resolver = () => null;
let clientFactory = (apiKey) => new Anthropic({ apiKey, timeout: 120_000, maxRetries: 1 });

/** Register how to read the current Claude settings (called once by createApp). */
export function setClaudeResolver(fn) {
  resolver = typeof fn === 'function' ? fn : () => null;
}

/** Test hook: replace the SDK client factory. Pass null to restore. */
export function setClaudeClientFactory(fn) {
  clientFactory = fn || ((apiKey) => new Anthropic({ apiKey, timeout: 120_000, maxRetries: 1 }));
}

/** The active Claude config, or null when the toggle is off or no key is set. */
export function activeClaude() {
  try {
    const config = resolver();
    if (!config?.enabled || !config.apiKey) return null;
    return { apiKey: config.apiKey, model: config.model || DEFAULT_CLAUDE_MODEL };
  } catch {
    return null;
  }
}

function imageBlock(mime, data) {
  const mediaType = String(mime || 'image/jpeg').toLowerCase();
  if (!IMAGE_TYPES.has(mediaType) || !data) return null;
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
}

/** Convert Gemini-style user parts ({text} | {inlineData}) to Claude content blocks. */
export function partsToContent(parts = []) {
  const content = [];
  for (const part of parts) {
    if (part?.text) content.push({ type: 'text', text: String(part.text) });
    else if (part?.inlineData) {
      const block = imageBlock(part.inlineData.mimeType, part.inlineData.data);
      if (block) content.push(block);
    }
  }
  // Claude reads images before text best.
  content.sort((a, b) => (a.type === 'image' ? 0 : 1) - (b.type === 'image' ? 0 : 1));
  if (!content.some((block) => block.type === 'text')) content.push({ type: 'text', text: 'Return the JSON.' });
  return content;
}

/**
 * One Claude text call. Returns { text, tokens, model }.
 * Throws on refusal, truncation, or an empty reply so the caller can fall back.
 */
export async function claudeGenerate({ config, system, parts }) {
  const active = config || activeClaude();
  if (!active) throw new Error('Claude is not enabled.');
  const client = clientFactory(active.apiKey);
  const model = active.model;
  const params = {
    model,
    max_tokens: 16000,
    system: `${system || ''}\n\nReturn only one JSON object. No markdown, no commentary.`.trim(),
    messages: [{ role: 'user', content: partsToContent(parts) }],
  };
  if (/^claude-(opus|sonnet|haiku|fable|mythos)-5/.test(model)) params.output_config = { effort: 'low' };
  let response;
  if (FALLBACK_MODELS.has(model)) {
    response = await client.beta.messages.create({
      ...params,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    });
  } else {
    response = await client.messages.create(params);
  }
  if (response.stop_reason === 'refusal') throw new Error('Claude declined this product.');
  if (response.stop_reason === 'max_tokens') throw new Error('Claude reply was cut off.');
  const text = (response.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  if (!text.trim()) throw new Error('Claude returned no text.');
  const usage = response.usage || {};
  const tokens = (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0);
  return { text, tokens, model: response.model || model, usage };
}

/** Same as claudeGenerate, shaped like a Gemini generateContent response (for import v2). */
export async function claudeAsGemini({ config, systemText, parts }) {
  const result = await claudeGenerate({ config, system: systemText, parts });
  return {
    candidates: [{ content: { parts: [{ text: result.text }] } }],
    usageMetadata: {
      promptTokenCount: Number(result.usage.input_tokens) || 0,
      candidatesTokenCount: Number(result.usage.output_tokens) || 0,
      totalTokenCount: result.tokens,
    },
    modelVersion: result.model,
    source: 'claude',
  };
}

/** Short connection check for the Settings page. */
export async function testClaudeConnection(config) {
  if (!config?.apiKey) return { ok: false, error: 'No Anthropic API key.' };
  try {
    const client = clientFactory(config.apiKey);
    const model = await client.models.retrieve(config.model || DEFAULT_CLAUDE_MODEL);
    return { ok: true, detail: `${model.display_name || model.id} answered.` };
  } catch (error) {
    return { ok: false, error: safeClaudeError(error) };
  }
}

export function safeClaudeError(error) {
  return String(error?.message || error)
    .replace(/sk-ant-[\w-]+/g, 'REDACTED')
    .slice(0, 300);
}
