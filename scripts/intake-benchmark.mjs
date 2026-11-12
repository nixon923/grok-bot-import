// Mocked speed report. No network.
// node scripts/intake-benchmark.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIntakePrompt, estimateTokens } from '../server/copy.js';
import { openDatabase } from '../server/db.js';
import { enqueueIntake, runIntakeJob } from '../server/intake/run.js';

const prompt = buildIntakePrompt({
  categoryPath: 'WOMEN>CLOTHING',
  market: 'US',
  language: 'English',
  title: "Women's wool coat",
  price: 48,
  currency: 'CNY',
});
const promptTokens = estimateTokens(`${prompt.system}\n${prompt.user}`);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-bench-'));
process.env.DATA_DIR = dir;
const db = openDatabase({ dataDir: dir });
db.prepare('UPDATE stores SET generate_images = 1, intake_copy_n = 1, generated_image_count = 2 WHERE slug = ?').run('adler-house');
const enqueued = enqueueIntake(db, {
  url: 'https://detail.1688.com/offer/7000000000099.html',
  store_slug: 'adler-house',
  source: 'bot',
  scraped: { title: "Women's wool coat", price: 48, currency: 'CNY', images: ['https://cdn.test/coat.jpg'] },
}, { id: 'bench' }, { process: false });
const original = global.fetch;
global.fetch = async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify({
    candidates: [{ content: { parts: [{ text: JSON.stringify({ title: 'Léa Wool Hooded Coat', description: 'A warm hooded coat for cold days. The wool layer keeps the shape.', seo_title: "Women's Wool Hooded Coat, Winter Parka", tags: ['wool', 'coat', 'hooded', 'winter'] }) }] } }],
    usageMetadata: { promptTokenCount: promptTokens, candidatesTokenCount: 80 },
  }),
});
const started = Date.now();
const job = await runIntakeJob(db, enqueued.jobs[0].id, {
  vertex: { project: 'demo', location: 'us-central1', apiKey: 'bench' },
  gemini: null,
  kie: { model: 'nano-banana-2-1', async generateImage() { return { bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'), mime: 'image/png', cost: { credits: 4, usd: 0.02 }, usage: {} }; } },
  client: null,
});
global.fetch = original;
const seconds = Math.round((Date.now() - started)) / 1000;
const report = {
  stage: job.stage,
  prompt_tokens_estimate: promptTokens,
  tokens_used: job.tokens_used,
  copy_calls: job.stage_usage?.copy?.calls || [],
  images: job.generated_images?.length || 0,
  credits: job.credits,
  seconds,
  under_4k: promptTokens < 4000 && job.tokens_used < 4000,
};
console.log(JSON.stringify(report, null, 2));
if (!report.under_4k || report.stage !== 'ready_for_review') process.exitCode = 1;
db.close();
