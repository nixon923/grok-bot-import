/**
 * R87: pushes always reach a final state, description length guard, retry reuses AI images,
 * transient Stage 1/2 errors are retried. Mocks only: no Shopify, Kie, Vertex or Gemini calls.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { openDatabase } from '../server/db.js';
import {
  pushV2Job, enqueueShopifyPush, recoverStuckPushes, resetStoreQueues, PUSH_INTERRUPTED_MESSAGE,
} from '../server/importv2/shopifyPush.js';
import { createImportV2Router } from '../server/importv2/routes.js';
import { processV2Job } from '../server/importv2/pipeline.js';
import {
  runWrite, descriptionPlainText, buildV2ListingPrompt, withStageRetry, lengthCorrectionText,
} from '../server/importv2/copyV2.js';
import { R77_DESCRIPTION_SPEC } from '../server/copyPromptUpgrades.js';
import { LISTING_ALL_IN_ONE_SYSTEM_PROMPT } from '../server/pipelinePrompts.js';
import {
  cleanup, createShopifyMock, freshDb, galleryFile, insertJob, storeRow,
} from './helpers/shopifyPushHarness.js';

const COPY = { title: 'Dress', description_html: '<p>Silk.</p>', price: '44.99', compare_tier: 'none', seo_title: 'Dress SEO' };
const url = (name) => `https://cbu01.alicdn.com/${name}.jpg`;

function pushPayload(dir, jobId, copy = COPY) {
  const a = galleryFile(dir, jobId, 'a.jpg');
  return {
    offer_id: `off_${jobId}`,
    shopifyOptions: [
      { name: 'Color', values: [{ name: 'Red', value: 'Red', imageUrl: url('a') }] },
      { name: 'Size', values: [{ name: 'S', value: 'S' }] },
    ],
    variantCombinations: [{ optionValues: ['Red', 'S'], skuId: '1', price: 50 }],
    images: [{ url: a.url }],
    copy,
    stage1: {},
    image_pipeline: { shape: '1:1', gallery: [a], image_order: [a.id] },
  };
}

function jobRow(db, id) {
  return db.prepare('SELECT * FROM intake_jobs WHERE id=?').get(id);
}

describe('R87 push always reaches a final state', () => {
  let db; let dir;
  before(() => { ({ db, dir } = freshDb('moar-r87-')); });
  after(() => { cleanup(db, dir); resetStoreQueues(); });

  it('a hung Shopify call after productSet ends failed with the product id kept', async () => {
    const prevTimeout = process.env.SHOPIFY_HTTP_TIMEOUT_MS;
    process.env.SHOPIFY_HTTP_TIMEOUT_MS = '40';
    insertJob(db, { id: 'ij_hang', payload: pushPayload(dir, 'ij_hang') });
    db.prepare("UPDATE intake_jobs SET lane='pushing' WHERE id='ij_hang'").run();
    const mock = createShopifyMock();
    const hanging = async (u, init) => {
      const body = typeof init?.body === 'string' ? init.body : '';
      if (body.includes('stagedUploadsCreate')) return new Promise(() => {}); // never answers
      return mock.fetchImpl(u, init);
    };
    try {
      await assert.rejects(
        () => pushV2Job(db, 'ij_hang', storeRow(), { mock: false, fetchImpl: hanging, dataDir: dir, deadlineMs: 400 }),
        /timed out/i,
      );
    } finally {
      if (prevTimeout == null) delete process.env.SHOPIFY_HTTP_TIMEOUT_MS; else process.env.SHOPIFY_HTTP_TIMEOUT_MS = prevTimeout;
    }
    const row = jobRow(db, 'ij_hang');
    assert.equal(row.lane, 'failed');
    assert.match(row.shopify_push_error, /Push timed out at uploading images/);
    assert.equal(row.shopify_product_id, 'gid://shopify/Product/555', 'product id saved right after productSet');
  });

  it('startup recovery finalises a pushing job that has a product id, without a second create', async () => {
    insertJob(db, { id: 'ij_rec', payload: pushPayload(dir, 'ij_rec') });
    db.prepare("UPDATE intake_jobs SET lane='pushing', shopify_product_id='gid://shopify/Product/555', updated_at=datetime('now','-1 hour') WHERE id='ij_rec'").run();
    const mock = createShopifyMock();
    // the mock needs variants from an earlier productSet to read them back
    mock.state.variants = [{ id: 'gid://shopify/ProductVariant/1', sku: 'off_ij_rec-1', selectedOptions: [{ name: 'Color', value: 'Red' }, { name: 'Size', value: 'S' }] }];
    let pushed;
    const enqueue = (...args) => { pushed = enqueueShopifyPush(...args); return pushed; };
    const out = await recoverStuckPushes(db, { staleMs: 0, fetchImpl: mock.fetchImpl, dataDir: dir, enqueue });
    assert.deepEqual(out.requeued, ['ij_rec']);
    await pushed.catch(() => {});
    const creates = mock.state.calls.filter((c) => c.name === 'productSet' && !c.vars?.input?.id);
    assert.equal(creates.length, 0, 'no productSet create without an id');
    const row = jobRow(db, 'ij_rec');
    assert.ok(!row || row.lane === 'done' || row.lane === 'failed', 'job reached a final state');
    assert.ok(!row || row.lane !== 'pushing');
  });

  it('a pushing job with no product becomes failed and retryable', async () => {
    insertJob(db, { id: 'ij_none', payload: pushPayload(dir, 'ij_none') });
    db.prepare("UPDATE intake_jobs SET lane='pushing', updated_at=datetime('now','-1 hour') WHERE id='ij_none'").run();
    const mock = createShopifyMock();
    const out = await recoverStuckPushes(db, { staleMs: 0, fetchImpl: mock.fetchImpl, dataDir: dir, enqueue: () => Promise.resolve() });
    assert.deepEqual(out.failed, ['ij_none']);
    const row = jobRow(db, 'ij_none');
    assert.equal(row.lane, 'failed');
    assert.equal(row.shopify_push_error, PUSH_INTERRUPTED_MESSAGE);
  });

  it('watchdog leaves fresh pushing jobs alone', async () => {
    insertJob(db, { id: 'ij_fresh', payload: pushPayload(dir, 'ij_fresh') });
    db.prepare("UPDATE intake_jobs SET lane='pushing', updated_at=? WHERE id='ij_fresh'").run(new Date().toISOString());
    const out = await recoverStuckPushes(db, { staleMs: 8 * 60_000, fetchImpl: createShopifyMock().fetchImpl, dataDir: dir, enqueue: () => Promise.resolve() });
    assert.deepEqual([...out.requeued, ...out.failed], []);
    assert.equal(jobRow(db, 'ij_fresh').lane, 'pushing');
  });

  it('a 1011-character description does not block the push', async () => {
    const long = `<p>${'a'.repeat(1011)}</p>`;
    assert.equal(descriptionPlainText(long).length, 1011);
    insertJob(db, { id: 'ij_long', payload: pushPayload(dir, 'ij_long', { ...COPY, description_html: long, description_chars: 1011 }) });
    const mock = createShopifyMock();
    const result = await pushV2Job(db, 'ij_long', storeRow(), { mock: false, fetchImpl: mock.fetchImpl, dataDir: dir });
    assert.equal(result.verified, true, result.errors.join('; '));
    const row = jobRow(db, 'ij_long');
    assert.ok(!row || row.lane === 'done', 'finalised');
  });
});

describe('R87 description length', () => {
  const origFetch = globalThis.fetch;
  const vertex = { project: 'p', apiKey: 'k', location: 'us-central1' };

  function listing(descWords) {
    return {
      product_titles: ['Elara Quilted Jacket', 'b', 'c', 'd', 'e', 'f'],
      seo_titles: ["Women's Quilted Jacket", 'b', 'c', 'd', 'e', 'f'],
      seo_best_index: 0,
      seo_best_score: 80,
      description_angle: 'Persuasive',
      description: `Hook line here.\n\n${descWords}`,
      bullets: ['Soft lining', 'Warm fill', 'Hood included', 'Zip closure'],
    };
  }
  function body(chars) { return ('word '.repeat(Math.ceil(chars / 5))).trim().slice(0, chars); }

  it('table size chart is not counted', () => {
    assert.equal(descriptionPlainText('<p>abc</p><table><tr><td>XXXXXXXXXX</td></tr></table>'), 'abc');
  });

  it('1011 chars gets one correction call; the 850-char correction is kept', async () => {
    const calls = [];
    const first = listing(body(940)); // plus hook + bullets lands above 950
    const second = listing(body(760));
    const answers = [first, second];
    globalThis.fetch = async (_u, init) => {
      calls.push(JSON.parse(init.body));
      const next = answers[Math.min(calls.length - 1, 1)];
      return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(next) }] } }] }) };
    };
    try {
      const result = await runWrite({
        stage1: { category: 'women-outerwear', gender: 'women', keyword_phrase: "Women's Jacket", features: [], variants: [] },
        store: { name: 'Adler House', market: 'US' },
        storeRules: { language: 'en' },
        brandName: 'Elara',
        vertex,
      });
      assert.equal(calls.length, 2, 'one write + exactly one correction');
      const firstChars = descriptionPlainText(buildFromRaw(first)).length;
      assert.ok(firstChars > 950, `first result is over 950 (${firstChars})`);
      assert.ok(result.description_chars >= 650 && result.description_chars <= 950, `kept ${result.description_chars}`);
      const correctionText = calls[1].contents[0].parts[0].text;
      assert.match(correctionText, /750-900/);
      assert.match(correctionText, /Current description/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  function buildFromRaw(raw) {
    return `<p>${raw.description}</p><ul>${raw.bullets.map((b) => `<li>${b}</li>`).join('')}</ul>`;
  }

  it('correction text asks to shorten body and bullets when over 950', () => {
    assert.match(lengthCorrectionText('x', 1011), /Shorten the body and bullets only/);
    assert.match(lengthCorrectionText('x', 500), /750-900/);
  });

  it('runtime prompt carries the 750-900 aim and self-check, even with a DB-saved prompt', () => {
    const built = buildV2ListingPrompt({
      product: { keyword_phrase: 'Jacket', category: 'women-outerwear', features: [] },
      payload: {},
      store: { name: 'Adler House', market: 'US' },
      storeRules: { language: 'en' },
      brandName: 'Elara',
      productType: 'WOMEN>CLOTHING',
      copyPrompts: { listing: { system_prompt: 'You write listings. Return JSON.', user_prompt: 'Brand: {{BRAND_NAME}}' } },
    });
    assert.match(built.system, /AIM FOR 750–900/);
    assert.match(built.system, /SELF-CHECK/);
    assert.match(built.system, /HARD LIMIT/);
    assert.match(R77_DESCRIPTION_SPEC, /AIM FOR 750–900/);
    assert.match(LISTING_ALL_IN_ONE_SYSTEM_PROMPT, /AIM FOR 750–900/);
  });
});

describe('R87 retry of transient model errors', () => {
  it('withStageRetry retries transient errors, then succeeds', async () => {
    let n = 0;
    const out = await withStageRetry(async () => {
      n += 1;
      if (n < 3) { const e = new Error('Vertex 503'); e.status = 503; throw e; }
      return 'ok';
    }, { label: 'Stage 2 (copy)', delaysMs: [1, 1, 1] });
    assert.equal(out, 'ok');
    assert.equal(n, 3);
  });

  it('gives a clear step name after the tries are used', async () => {
    await assert.rejects(
      () => withStageRetry(async () => { const e = new Error('Gemini 503'); e.status = 503; throw e; }, { label: 'Stage 2 (copy)', delaysMs: [1, 1, 1] }),
      /Stage 2 \(copy\) failed: Gemini 503 after 4 tries/,
    );
  });

  it('retries malformed JSON once, not more', async () => {
    let n = 0;
    await assert.rejects(() => withStageRetry(async () => { n += 1; throw new Error('No JSON found in listing response'); }, { label: 'X', delaysMs: [1] }));
    assert.equal(n, 2);
  });

  it('does not retry a plain failure', async () => {
    let n = 0;
    await assert.rejects(() => withStageRetry(async () => { n += 1; throw new Error('bad input'); }, { label: 'X', delaysMs: [1] }));
    assert.equal(n, 1);
  });

  describe('processV2Job', () => {
    const origFetch = globalThis.fetch;
    let db; let dir; let prevFinish;
    before(() => {
      prevFinish = process.env.AUTO_FINISH;
      process.env.AUTO_FINISH = '0';
      ({ db, dir } = freshDb('moar-r87-pipe-'));
    });
    after(() => {
      globalThis.fetch = origFetch;
      if (prevFinish == null) delete process.env.AUTO_FINISH; else process.env.AUTO_FINISH = prevFinish;
      cleanup(db, dir);
    });

    const stage1 = { category: 'women-outerwear', gender: 'women', department: 'clothing', keyword_phrase: "Women's Jacket", features: [], variants: [], confidence: 0.9, doubts: [] };
    const vertex = { project: 'p', apiKey: 'k', location: 'us-central1' };
    const goodListing = {
      product_titles: ['Elara Quilted Jacket', 'b', 'c', 'd', 'e', 'f'],
      seo_titles: ["Women's Quilted Hooded Jacket, Warm Winter Coat", 'b', 'c', 'd', 'e', 'f'],
      seo_best_index: 0,
      seo_best_score: 80,
      description_angle: 'Persuasive',
      description: `Hook line here.\n\n${('word '.repeat(150)).trim()}`,
      bullets: ['Soft lining', 'Warm fill', 'Hood included', 'Zip closure'],
    };

    function addJob(id, payload = {}) {
      const stamp = new Date().toISOString();
      db.prepare(`
        INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
        VALUES (?, 'https://detail.1688.com/offer/9.html', ?, 'adler-house', 'plugin', 'queued', '', '', ?, ?, ?)
      `).run(id, `k-${id}`, JSON.stringify({ title: 'Jacket', cost_cny: 80, tags: ['WOMEN', 'CLOTHING'], ...payload }), stamp, stamp);
    }
    const imageResult = { gallery: [], flags: [], reused: true };

    it('Stage 2: 503 twice then success does not fail the job', async () => {
      addJob('ij_503');
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        if (calls <= 4) return { ok: false, status: 503, text: async () => 'unavailable' }; // 2 runWrite tries (2 models each)
        return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(goodListing) }] } }] }) };
      };
      const result = await processV2Job(db, 'ij_503', { vertex, stage1, imageResult, retryDelaysMs: [1, 1, 1] });
      assert.notEqual(result.lane, 'failed');
      assert.ok(result.copy?.title);
    });

    it('Stage 2: failure names the step and the tries', async () => {
      addJob('ij_dead');
      globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => 'unavailable' });
      const result = await processV2Job(db, 'ij_dead', { vertex, stage1, imageResult, retryDelaysMs: [1, 1, 1] });
      assert.equal(result.lane, 'failed');
      assert.match(result.flags[0].message, /Stage 2 \(copy\) failed: .*after 4 tries/);
    });

    const gen = (colour) => ({ url: `/m/gen_${colour}`, type: 'generated', colour, cropped: true });
    const colourPayload = (names, generated) => ({
      settings: { generate: true },
      shopifyOptions: [{ name: 'Color', values: names.map((n) => ({ name: n, value: n })) }],
      variantCombinations: names.map((n, i) => ({ optionValues: [n], skuId: String(i), price: 50 })),
      generated_images: generated,
    });

    it('reprocess keeps the job\'s AI images and never calls Kie when every colour has one', async () => {
      const existing = [gen('Red'), gen('Blue')];
      addJob('ij_keep', colourPayload(['Red', 'Blue'], existing));
      let kieCalls = 0;
      const kiePool = { call: async () => { kieCalls += 1; throw new Error('kie must not be called'); } };
      globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(goodListing) }] } }] }) });
      await processV2Job(db, 'ij_keep', { vertex, kiePool, stage1, imageResult, retryDelaysMs: [1] });
      assert.equal(kieCalls, 0);
      const saved = JSON.parse(jobRow(db, 'ij_keep').payload_json).generated_images;
      assert.deepEqual(saved, existing);
    });

    it('only the missing colour is generated, and existing images stay', async () => {
      const existing = [gen('Red')];
      addJob('ij_miss', colourPayload(['Red', 'Blue'], existing));
      let kieCalls = 0;
      const kiePool = { call: async () => { kieCalls += 1; throw new Error('kie down'); } };
      globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(goodListing) }] } }] }) });
      const result = await processV2Job(db, 'ij_miss', { vertex, kiePool, stage1, imageResult, retryDelaysMs: [1] });
      assert.equal(kieCalls, 2, 'Blue only: 2 attempts, nothing for Red');
      const saved = JSON.parse(jobRow(db, 'ij_miss').payload_json).generated_images;
      assert.deepEqual(saved, existing, 'existing AI image never dropped');
      assert.ok(result.flags.some((f) => f.code === 'ai_images_partial'));
    });
  });
});

describe('R87 card retry matches the panel', () => {
  let db; let dir; let server; let base; let prevMock;
  before(async () => {
    prevMock = process.env.IMPORT_V2_MOCK;
    process.env.IMPORT_V2_MOCK = '1';
    ({ db, dir } = freshDb('moar-r87-route-'));
    const app = express();
    app.use(express.json());
    app.use('/api', createImportV2Router(db, { dataDir: dir }));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    if (prevMock == null) delete process.env.IMPORT_V2_MOCK; else process.env.IMPORT_V2_MOCK = prevMock;
    await new Promise((resolve) => server.close(resolve));
    cleanup(db, dir);
    resetStoreQueues();
  });

  const post = async (p) => (await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();

  it('a push failure retries only the push', async () => {
    insertJob(db, { id: 'ij_pf', payload: {} });
    db.prepare("UPDATE intake_jobs SET lane='failed', shopify_push_error='verify: image_order_mismatch' WHERE id='ij_pf'").run();
    const out = await post('/api/v2/imports/ij_pf/retry');
    assert.equal(out.retrying, true);
    assert.equal(out.reprocessing, undefined);
  });

  it('a failed job with a product id retries only the push', async () => {
    insertJob(db, { id: 'ij_pid', payload: {} });
    db.prepare("UPDATE intake_jobs SET lane='failed', shopify_product_id='gid://shopify/Product/9' WHERE id='ij_pid'").run();
    const out = await post('/api/v2/imports/ij_pid/retry');
    assert.equal(out.retrying, true);
  });

  it('a pipeline failure still reprocesses', async () => {
    insertJob(db, { id: 'ij_pl', payload: {} });
    db.prepare("UPDATE intake_jobs SET lane='failed', stage='failed' WHERE id='ij_pl'").run();
    const out = await post('/api/v2/imports/ij_pl/retry');
    assert.equal(out.reprocessing, true);
  });

  it('a push stuck on pushing past the deadline can be retried', async () => {
    insertJob(db, { id: 'ij_stuck', payload: {} });
    db.prepare("UPDATE intake_jobs SET lane='pushing', updated_at=datetime('now','-1 hour') WHERE id='ij_stuck'").run();
    const out = await post('/api/v2/imports/ij_stuck/retry');
    assert.equal(out.retrying, true);
  });
});
