import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { applySettings, copyMode, presentSettings, resolveClaude } from '../server/settings.js';
import { activeClaude, partsToContent, setClaudeClientFactory, setClaudeResolver } from '../server/claude.js';
import { generateCopy } from '../server/copy.js';
import { callCopyModel } from '../server/importv2/copyV2.js';

const LISTING = JSON.stringify({
  brand_name: 'Rhys Calder',
  title: 'Rhys Calder Wool Hooded Parka',
  description: 'A hooded parka that blocks the wind.',
  bullets: ['Wool blend shell', 'Relaxed fit', 'Full zip', 'Drawcord hood', 'Machine wash cold'],
  seo_title: "Men's Wool Hooded Parka, Full Zip Winter Coat, Relaxed Fit",
  tags: ['parka', 'wool', 'hood', 'winter'],
});

function fakeClient(calls, reply = LISTING, stop = 'end_turn') {
  const create = async (params) => {
    calls.push(params);
    return {
      model: params.model,
      stop_reason: stop,
      content: [{ type: 'text', text: reply }],
      usage: { input_tokens: 100, output_tokens: 50 },
    };
  };
  return () => ({ messages: { create }, beta: { messages: { create } } });
}

afterEach(() => {
  setClaudeResolver(null);
  setClaudeClientFactory(null);
  delete process.env.ANTHROPIC_API_KEY;
});

function tempDb() {
  return openDatabase({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'moar-claude-copy-')) });
}

test('toggle is off by default and needs a key to be active', () => {
  const db = tempDb();
  assert.equal(resolveClaude(db).enabled, false);
  const warnings = applySettings(db, { claude_copy_enabled: true });
  assert.match(warnings.join(' '), /no Anthropic key/);
  setClaudeResolver(() => resolveClaude(db));
  assert.equal(activeClaude(), null);
  applySettings(db, { anthropic_api_key: 'sk-ant-test-123' });
  assert.equal(activeClaude().model, 'claude-opus-5-6');
  assert.equal(copyMode(db), 'claude');
  const shown = presentSettings(db);
  assert.equal(shown.claude_active, true);
  assert.equal(shown.copy_order[0], 'claude');
  assert.ok(!JSON.stringify(shown).includes('sk-ant-test-123'), 'key is never sent to the desk');
  applySettings(db, { claude_copy_enabled: false });
  assert.equal(activeClaude(), null);
  assert.notEqual(copyMode(db), 'claude');
});

test('rejects a non-Claude model name', () => {
  const db = tempDb();
  assert.throws(() => applySettings(db, { claude_model: 'gpt-5' }), /claude-/);
  applySettings(db, { claude_model: 'claude-sonnet-5-6' });
  assert.equal(resolveClaude(db).model, 'claude-sonnet-5-6');
});

test('partsToContent maps Gemini parts and drops unsupported images', () => {
  const content = partsToContent([
    { text: 'hello' },
    { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
    { inlineData: { mimeType: 'image/avif', data: 'BBBB' } },
  ]);
  assert.equal(content.length, 2);
  assert.equal(content[0].type, 'image');
  assert.equal(content[0].source.media_type, 'image/png');
  assert.equal(content[1].text, 'hello');
});

test('generateCopy uses Claude when the toggle is on, with no Vertex or Gemini set', async () => {
  const calls = [];
  setClaudeResolver(() => ({ enabled: true, apiKey: 'sk-ant-x', model: 'claude-opus-5-6' }));
  setClaudeClientFactory(fakeClient(calls));
  const copy = await generateCopy({
    candidate: { keyword_title: 'wool parka', category: 'Apparel' },
    brand: { category: 'Apparel' },
    store: { slug: 'adler-house', market: 'US', language: 'English', currency: 'USD' },
    copyPrompts: {},
    pricing: { retail: 49.99, currency: 'USD' },
    gemini: null,
    vertex: null,
    model: 'gemini-2.5-flash',
    brandName: 'Rhys Calder',
  });
  assert.equal(copy.source, 'claude');
  assert.ok(calls.length >= 1);
  assert.equal(calls[0].model, 'claude-opus-5-6');
  assert.equal(calls[0].fallbacks, 'default');
  assert.equal(calls[0].temperature, undefined);
});

test('generateCopy falls back to templates when Claude is off and nothing else is set', async () => {
  const calls = [];
  setClaudeClientFactory(fakeClient(calls));
  const copy = await generateCopy({
    candidate: { keyword_title: 'wool parka', category: 'Apparel' },
    brand: { category: 'Apparel' },
    store: { slug: 'adler-house', market: 'US', language: 'English', currency: 'USD' },
    copyPrompts: {},
    pricing: { retail: 49.99, currency: 'USD' },
    gemini: null,
    vertex: null,
  });
  assert.equal(calls.length, 0);
  assert.notEqual(copy.source, 'claude');
});

test('import v2 copy calls go to Claude and return a Gemini-shaped reply', async () => {
  const calls = [];
  setClaudeResolver(() => ({ enabled: true, apiKey: 'sk-ant-x', model: 'claude-haiku-5-5' }));
  setClaudeClientFactory(fakeClient(calls, '{"title":"x"}'));
  const data = await callCopyModel({ vertex: null, geminiPool: null, model: 'gemini-2.5-flash', systemText: 'sys', parts: [{ text: 'hi' }] });
  assert.equal(data.candidates[0].content.parts[0].text, '{"title":"x"}');
  assert.equal(data.usageMetadata.totalTokenCount, 150);
  assert.equal(calls[0].fallbacks, undefined, 'Haiku has no server-side fallbacks');
});

test('import v2 falls back to the normal path when Claude refuses', async () => {
  setClaudeResolver(() => ({ enabled: true, apiKey: 'sk-ant-x', model: 'claude-opus-5-6' }));
  setClaudeClientFactory(fakeClient([], '', 'refusal'));
  await assert.rejects(
    callCopyModel({ vertex: null, geminiPool: null, model: 'gemini-2.5-flash', systemText: 'sys', parts: [{ text: 'hi' }] }),
    /No Vertex or Gemini keys/,
  );
});
