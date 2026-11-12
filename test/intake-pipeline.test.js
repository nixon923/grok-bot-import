import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/db.js';
import { extractJson, listingToCopy, shapeProductTitle } from '../server/copy.js';
import { selectListingSet } from '../server/curate.js';
import { enqueueIntake, runIntakeJob } from '../server/intake/run.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function listingJson() {
  return JSON.stringify({
    brand_name: 'Penelope Lane',
    title: 'Penelope Lane Wool Hooded Coat',
    perceived_value: 8,
    description: 'A wool hooded coat that blocks the wind and still layers cleanly.',
    bullets: ['Wool blend shell', 'Relaxed fit through the body', 'Full zip with a storm flap', 'Drawcord hood', 'Machine wash cold'],
    seo_title: "Women's Wool Hooded Coat, Full Zip Winter Parka, Relaxed Fit",
    tags: ['wool', 'coat', 'hooded', 'winter'],
  });
}

function vertexFetch() {
  return async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      candidates: [{ content: { parts: [{ text: listingJson() }] } }],
      usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 180 },
    }),
  });
}

test('intake writes Vertex copy, records tokens, and Kie credits when images are on', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-pipe-'));
  const previousData = process.env.DATA_DIR;
  process.env.DATA_DIR = dir;
  const db = openDatabase({ dataDir: dir });
  db.prepare('UPDATE stores SET generate_images = 1, background_key = ?, copy_candidates = 1 WHERE slug = ?').run('Studio', 'adler-house');
  const enqueued = enqueueIntake(db, {
    url: 'https://detail.1688.com/offer/9123000001.html',
    store_slug: 'adler-house',
    source: 'bot',
    scraped: {
      title: "Women's wool coat",
      price: 48,
      currency: 'CNY',
      images: ['https://cdn.test/coat.jpg'],
      variants: [{ name: 'Black / M', stock: 3, price: 48 }],
    },
  }, { kind: 'bot', id: 'bot' }, { process: false });
  const original = global.fetch;
  global.fetch = vertexFetch();
  const kie = {
    model: 'nano-banana-2-1',
    async generateImage() {
      return { bytes: PNG, mime: 'image/png', cost: { credits: 4, usd: 0.02 }, usage: { input_tokens: 0, output_tokens: 0 } };
    },
  };
  try {
    const job = await runIntakeJob(db, enqueued.jobs[0].id, {
      kie,
      client: null,
      vertex: { project: 'demo', location: 'us-central1', apiKey: 'vertex-test' },
      gemini: null,
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => PNG }),
    });
    assert.equal(job.stage, 'ready_for_review');
    assert.equal(job.copy.title, 'Penelope Lane Wool Hooded Coat');
    assert.match(job.copy.description_html, /<ul>/);
    assert.ok((job.copy.description_html.match(/<li/g) || []).length >= 4);
    assert.equal(job.copy.seo_title, "Women's Wool Hooded Coat, Full Zip Winter Parka, Relaxed Fit");
    assert.ok(job.tokens_used >= 900);
    assert.equal(job.credits, 8);
    assert.ok(job.quote?.price > 0);
    assert.equal(job.images.ran, true);
    assert.equal(job.stage_usage.images.credits, 8);
    assert.equal(job.generated_images.length, 2);
  } finally {
    global.fetch = original;
    db.close();
    if (previousData == null) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = previousData;
  }
});

test('queue skip, delete, spy stores, and run-images are bot routes', async () => {
  const previous = process.env.BOT_API_KEY;
  process.env.BOT_API_KEY = 'pipeline-key';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-pipe-http-'));
  const db = openDatabase({ dataDir: dir });
  const enqueued = enqueueIntake(db, {
    url: 'https://detail.1688.com/offer/9123000002.html',
    store_slug: 'adler-bay',
    source: 'bot',
    scraped: { title: 'Linen dress', price: 30, currency: 'CNY', images: ['https://cdn.test/dress.jpg'] },
  }, { kind: 'bot', id: 'bot' }, { process: false });
  await runIntakeJob(db, enqueued.jobs[0].id, {
    forceStub: true,
    kie: null,
    client: null,
  });
  const app = createApp(db);
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: 'Bearer pipeline-key' };
  try {
    const one = await fetch(`${base}/bot/v1/queue/${enqueued.jobs[0].id}`, { headers });
    const job = await one.json();
    assert.equal(one.status, 200);
    assert.equal(job.job.stage, 'failed');
    assert.match(job.job.error, /Copy failed/);
    assert.ok(job.job.copy.fallback_reason);
    const stores = await fetch(`${base}/bot/v1/spy/stores`, { headers });
    const listed = await stores.json();
    assert.equal(stores.status, 200);
    assert.ok(listed.stores.some((store) => store.domain && 'product_count' in store && 'new_this_week' in store && 'folder_path' in store && 'crawl_status' in store));
    const skipped = await fetch(`${base}/bot/v1/queue/${enqueued.jobs[0].id}/skip`, { method: 'POST', headers });
    assert.equal((await skipped.json()).job.stage, 'skipped');
    const removed = await fetch(`${base}/bot/v1/queue/${enqueued.jobs[0].id}`, { method: 'DELETE', headers });
    assert.equal((await removed.json()).deleted, true);
    const settings = await fetch(`${base}/bot/v1/stores/adler-house/settings`, {
      method: 'PATCH',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ auto_approve: true, generate_images: true, background_key: 'Studio' }),
    });
    const saved = await settings.json();
    assert.equal(saved.settings.auto_approve, true);
    assert.equal(saved.settings.generate_images, true);
    assert.equal(saved.settings.background_key, 'Studio');
    const finds = await fetch(`${base}/bot/v1/spy/finds`, { headers });
    assert.equal(finds.status, 200);
    assert.ok(Array.isArray((await finds.json()).finds));
  } finally {
    server.close();
    db.close();
    if (previous == null) delete process.env.BOT_API_KEY;
    else process.env.BOT_API_KEY = previous;
  }
});

test('listing parser accepts alternate keys, fences, and a truncated object', () => {
  const fenced = '```json\n{"title":"Wool Coat","description":"A warm wool coat."}\n```';
  const parsed = listingToCopy(extractJson(fenced), { category: 'Apparel', brandName: '' });
  assert.equal(parsed.chosen_title, 'Wool Coat');
  assert.match(parsed.description_html, /warm wool coat/i);
  const truncated = extractJson('{"product_titles":["Trailblazer Parka"],"descriptions":[{"description":"Warm shell."');
  assert.equal(truncated.product_titles[0], 'Trailblazer Parka');
  assert.equal(shapeProductTitle('LAca LAca Expedition Parka', 'LAca'), 'LAca Expedition Parka');
  assert.equal(shapeProductTitle('Expedition Hooded Parka', ''), 'Expedition Hooded Parka');
});

test('a text overlay is kept as the generation reference and left out of the listing set', () => {
  const only = {
    id: 'overlay',
    sha256: 'overlay',
    sharpness: 0.8,
    resolution_ok: true,
    text_overlay: true,
    watermark: false,
    collage: false,
    size_chart: false,
    banner: false,
    presentation: 'on-model',
    background: 'clean',
    angle: 'front',
    variant: 'Black',
  };
  const set = selectListingSet([only], { cap: 7 });
  assert.equal(set.kept.length, 0);
  assert.equal(set.reference_id, 'overlay');
  assert.match(set.reference.reasons.join(' '), /generation reference/i);
});

test('queue image update uses SQL string quotes', () => {
  const source = fs.readFileSync(new URL('../server/app.js', import.meta.url), 'utf8');
  assert.equal(source.includes('!= ""'), false);
  assert.match(source, /!= ''/);
});
