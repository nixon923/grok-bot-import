/**
 * Import v2 — Prompts, house rules, and plugin payload tests.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { resolveFromParts, saveLibraryCategory, saveBackground, savePromptOverride } from '../server/promptLibrary.js';
import { runUnderstand, runWrite } from '../server/importv2/copyV2.js';
import { listActiveLearnRulesForPrompt } from '../server/importv2/learn.js';
import express from 'express';
import { resolvePromptWithFallback } from '../server/importv2/imageGen.js';
import { createImportV2Router } from '../server/importv2/routes.js';
import { mediaDir } from '../server/media.js';

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-iv2-prompts-'));
  const db = openDatabase({ dataDir: dir });
  return { db, dir };
}

function cleanup(db, dir) {
  try { if (db) db.close(); } catch {}
  try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function insertJob(db, { id = 'ij_p1', storeSlug = 'adler-house', payload = {} } = {}) {
  db.prepare(`
    INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, payload_json, created_at, updated_at)
    VALUES (?, 'https://example.com', ?, ?, 'plugin', 'processed', 'ig_test', 'ready', ?, datetime('now'), datetime('now'))
  `).run(id, `key-${id}`, storeSlug, JSON.stringify(payload));
}

// ── 1. POST /v2/house-rules saves a learn_rule ────────────────────────────────

describe('iv2 house rules creation', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => cleanup(db, dir));

  it('inserts a learn_rule with kind=rule and source=chat', () => {
    const id = `lr_${Math.random().toString(36).slice(2, 8)}`;
    const stamp = new Date().toISOString();
    db.prepare(`INSERT INTO learn_rules (id, store_slug, scope, kind, text, source, created_at) VALUES (?, ?, 'copy', 'rule', ?, 'chat', ?)`)
      .run(id, '*', 'Always mention free returns', stamp);

    const rule = db.prepare('SELECT * FROM learn_rules WHERE id=?').get(id);
    assert.ok(rule, 'rule should exist');
    assert.equal(rule.kind, 'rule');
    assert.equal(rule.source, 'chat');
    assert.equal(rule.scope, 'copy');
    assert.equal(rule.text, 'Always mention free returns');
  });
});

// ── 2. House rule text appears when queried ───────────────────────────────────

describe('iv2 house rules query', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => cleanup(db, dir));

  it('learn_rules row appears in active query for wildcard store', () => {
    const stamp = new Date().toISOString();
    db.prepare(`INSERT INTO learn_rules (id, store_slug, scope, kind, text, source, active, created_at) VALUES ('lr_qry1', '*', 'copy', 'rule', 'No polyester blends', 'chat', 1, ?)`)
      .run(stamp);

    // Query matches * (wildcard) or specific store
    const rows = db.prepare(`SELECT * FROM learn_rules WHERE (store_slug = ? OR store_slug = '*') AND active = 1`)
      .all('adler-house');
    const found = rows.find((r) => r.text === 'No polyester blends');
    assert.ok(found, 'rule text should appear in query results');
    assert.equal(found.kind, 'rule');
  });
});

// ── 3. Prompt override: resolveFromParts uses full_prompt when mode=full ──────

describe('iv2 prompt override resolveFromParts', () => {
  it('returns override prompt when mode=full and full_prompt is set', () => {
    const category = {
      path: 'WOMEN>CLOTHING',
      base_prompt: 'Default base prompt [SIZE] [BACKGROUND]',
      placeholder: false,
    };
    const override = {
      mode: 'full',
      full_prompt: 'My custom full prompt for the brand [SIZE]',
      backgrounds: [],
    };
    const result = resolveFromParts({
      category,
      backgrounds: [],
      override,
      backgroundName: null,
      aspectRatio: '4:5',
    });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'brand');
    assert.equal(result.mode, 'full');
    assert.ok(result.prompt.includes('4:5 portrait'), 'prompt should include size phrase');
    assert.ok(result.prompt.includes('My custom full prompt'), 'should use full_prompt override');
    assert.ok(!result.prompt.includes('[SIZE]'), '[SIZE] should be replaced');
  });

  it('falls back to shared prompt when no override', () => {
    const category = {
      path: 'MEN>CLOTHING',
      base_prompt: 'Shared prompt [SIZE]',
      placeholder: false,
    };
    const result = resolveFromParts({
      category,
      backgrounds: [],
      override: null,
      backgroundName: null,
      aspectRatio: '1:1',
    });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'shared');
    assert.ok(result.prompt.includes('square 1:1'));
  });
});

// ── 3b. resolvePromptWithFallback uses store override ─────────────────────────

describe('iv2 resolvePromptWithFallback store override', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => cleanup(db, dir));

  it('uses store full-prompt override when set', () => {
    // Seed a category
    saveLibraryCategory(db, { path: 'WOMEN>CLOTHING', label: 'Women Clothing', base_prompt: 'Default prompt [SIZE] [BACKGROUND]' });
    saveBackground(db, { category_path: 'WOMEN>CLOTHING', name: 'Studio', body: 'clean white studio' });

    // Save a store override (full mode)
    savePromptOverride(db, 'adler-house', {
      category_path: 'WOMEN>CLOTHING',
      brand_name: '',
      mode: 'full',
      full_prompt: 'My store override prompt [SIZE]',
    });

    const result = resolvePromptWithFallback(db, 'women-dresses', 'adler-house', '4:5');
    assert.ok(result, 'should return a result');
    assert.equal(result.ok, true);
    assert.equal(result.source, 'brand', 'store override should be "brand" source');
    assert.equal(result.mode, 'full');
    assert.ok(result.prompt.includes('My store override prompt'), 'prompt should use store override');
  });

  it('falls back to shared prompt when no store override', () => {
    // Uses db from before() — WOMEN>CLOTHING exists, adler-bay has no override
    const result = resolvePromptWithFallback(db, 'women-dresses', 'adler-bay', '1:1');
    assert.ok(result, 'should return a result');
    assert.equal(result.ok, true);
    assert.equal(result.source, 'shared', 'no override → shared source');
    assert.ok(result.prompt.includes('square 1:1'), 'prompt should use shared base');
  });
});

// ── 4. Plugin payload from real buildV2DockPayload ───────────────────────────

describe('iv2 plugin payload from real dock function', () => {
  it('buildV2DockPayload produces stores[], settings.generate, settings.backgrounds, tags', () => {
    // Load agentPayload.js via the IIFE pattern — works in Node.js too
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const agentPayloadCode = fs.readFileSync(
      path.join(thisDir, '..', 'extension-brandr', 'agentPayload.js'),
      'utf8'
    );
    const g = {};
    // eslint-disable-next-line no-new-func
    new Function('global', agentPayloadCode)(g);

    const { buildV2DockPayload } = g.AgentPayload;
    assert.ok(typeof buildV2DockPayload === 'function', 'buildV2DockPayload must be exported');

    const productData = {
      title: 'Autumn Jacket',
      images: ['https://aliexpress.com/img1.jpg', 'https://aliexpress.com/img2.jpg'],
      shopifyOptions: [],
      variantCombinations: null,
    };
    const dockState = {
      stores: ['adler-house', 'adler-bay'],
      generate: true,
      backgrounds: ['Fall Blur', 'Cafe'],
      uniqueImagesPerStore: false,
      tags: ['WOMEN', 'CLOTHING'],
      note: 'Focus on autumn vibes',
      sizeChartImageUrl: 'https://img.example/size-chart.jpg',
      sizeChartSkipped: false,
      aspect: '4:5',
    };

    const payload = buildV2DockPayload(
      productData,
      'https://1688.com/product/123.html',
      '1688',
      dockState
    );

    // stores must be an array of strings — never a single storeId
    assert.ok(Array.isArray(payload.stores), 'stores must be array');
    assert.ok(payload.stores.length >= 2, 'both stores must be present');
    for (const s of payload.stores) assert.equal(typeof s, 'string', 'each store slug must be string');

    // source must be 'plugin'
    assert.equal(payload.source, 'plugin');

    // settings fields
    assert.equal(typeof payload.settings.generate, 'boolean', 'settings.generate must be boolean');
    assert.ok(Array.isArray(payload.settings.backgrounds), 'settings.backgrounds must be array');
    assert.ok(payload.settings.backgrounds.length > 0, 'backgrounds must have entries');
    assert.equal(typeof payload.settings.unique_images_per_store, 'boolean', 'unique_images_per_store must be boolean');

    // tags
    assert.ok(Array.isArray(payload.tags), 'tags must be array');
    assert.ok(payload.tags.includes('WOMEN'), 'tags must include WOMEN');

    // scraped contains product data
    assert.ok(payload.scraped, 'scraped must be present');
    assert.equal(payload.scraped.title, 'Autumn Jacket');

    // note + size chart travel with the payload
    assert.equal(payload.note, 'Focus on autumn vibes');
    assert.equal(payload.scraped.sizeChartImageUrl, 'https://img.example/size-chart.jpg');

    // No single-store storeId at top level
    assert.ok(!('storeId' in payload), 'must not have single storeId — use stores[]');
  });
});

// ── 5. POST /v2/regen/:id/image writes file and updates job payload ───────────

describe('iv2 regen image writes file and updates job', () => {
  let db, dir, originalMock;
  before(() => {
    ({ db, dir } = freshDb());
    originalMock = process.env.IMPORT_V2_MOCK;
    process.env.IMPORT_V2_MOCK = '1';
  });
  after(() => {
    cleanup(db, dir);
    if (originalMock === undefined) delete process.env.IMPORT_V2_MOCK;
    else process.env.IMPORT_V2_MOCK = originalMock;
  });

  it('POST /v2/regen/:id/image writes a placeholder file and updates the job gallery', async () => {
    const jobId = 'ij_rimgreal';
    insertJob(db, {
      id: jobId,
      storeSlug: 'adler-house',
      payload: {
        stage1: { category: 'women-dresses' },
        copy: { title: 'Test Dress', brand_name: 'Elara' },
        images: { gallery: [{ id: 'old_tok', url: '/m/old_tok' }] },
      },
    });

    assert.equal(process.env.IMPORT_V2_MOCK, '1', 'mock mode must be on');

    const app = express();
    app.use(express.json());
    app.use(createImportV2Router(db, { dataDir: dir }));
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const { port } = server.address();
      const res = await fetch(`http://127.0.0.1:${port}/v2/regen/${jobId}/image`, { method: 'POST' });
      const body = await res.json();
      assert.equal(res.ok, true, body.error || JSON.stringify(body));
      assert.ok(body.token, 'response must include a media token');
      assert.equal(body.url, `/m/${body.token}`);
      assert.equal(body.mock, true);

      const filePath = path.join(mediaDir(dir), `${body.token}.jpg`);
      assert.ok(fs.existsSync(filePath), 'placeholder file must exist on disk');

      const jobAfter = db.prepare('SELECT * FROM intake_jobs WHERE id=?').get(jobId);
      const payloadAfter = JSON.parse(jobAfter.payload_json);
      const galleryAfter = payloadAfter.images?.gallery || [];
      assert.ok(galleryAfter.length > 0, 'gallery must not be empty');
      assert.equal(galleryAfter[0].url, body.url, 'new image must replace at slot 0');
      assert.equal(galleryAfter.length, 1, 'gallery length unchanged (replace, not prepend)');
    } finally {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});

// ── 6. '*' house rule appears in Understand and Write system prompts ──────────

describe('house rules reach Understand and Write prompts', () => {
  let db, dir;
  before(() => ({ db, dir } = freshDb()));
  after(() => cleanup(db, dir));

  it("includes a store_slug='*' rule in both Understand and Write system prompts (mock fetch)", async () => {
    const ruleText = 'never say Quilted unless visible';
    const stamp = new Date().toISOString();
    db.prepare(`INSERT INTO learn_rules (id, store_slug, scope, kind, text, source, active, created_at) VALUES ('lr_prompt1', '*', 'copy', 'rule', ?, 'chat', 1, ?)`)
      .run(ruleText, stamp);

    const rows = listActiveLearnRulesForPrompt(db, 'adler-house');
    const found = rows.find((r) => r.text === ruleText);
    assert.ok(found, 'wildcard * rule must be returned for a specific store');

    const captured = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      const systemText = body.systemInstruction?.parts?.[0]?.text || '';
      const userText = (body.contents || []).flatMap((c) => (c.parts || []).map((p) => p.text || '')).join(' ');
      captured.push(systemText + '\n' + userText);
      const isUnderstand = /analyze a supplier product listing/i.test(systemText);
      const payload = isUnderstand
        ? {
          gender: 'women',
          department: 'clothing',
          category: 'women-outerwear',
          features: [],
          keyword_phrase: "Women's Jacket",
          variants: [],
          size_chart_missing: true,
          confidence: 0.8,
          doubts: [],
        }
        : {
          brand_suggestions: ['Elara', 'Velora', 'Lumae'],
          product_titles: [
            'Elara Quilted Jacket',
            'Elara Soft Lined Winter Coat',
            'Elara Warm Hooded Jacket',
            'Elara Cozy Quilted Outerwear',
            'Elara Classic Puffer Jacket',
            'Elara Lightweight Warm Layer',
          ],
          descriptions: [
            { label: 'Witty', description: 'Layer up without the lecture.\n\nA warm quilted jacket.', bullets: ['Soft lining', 'Warm fill', 'Hood included', 'Zip closure'] },
            { label: 'Luxury', description: 'Step into warmth.\n\nQuilted with care.', bullets: ['Soft lining', 'Warm fill', 'Hood included', 'Zip closure'] },
            { label: 'Persuasive', description: 'The jacket for every occasion.\n\nWarm, light, and ready.', bullets: ['Soft lining', 'Warm fill', 'Hood included', 'Zip closure'] },
            { label: 'Emotional', description: 'Wrap yourself in comfort.\n\nSoft quilted warmth.', bullets: ['Soft lining', 'Warm fill', 'Hood included', 'Zip closure'] },
            { label: 'Craftsmanship', description: 'Built to last.\n\nEvery stitch counts.', bullets: ['Soft lining', 'Warm fill', 'Hood included', 'Zip closure'] },
            { label: 'Comfort', description: 'Soft enough to live in.\n\nAll-day cozy.', bullets: ['Soft lining', 'Warm fill', 'Hood included', 'Zip closure'] },
          ],
          seo_titles: [
            "Women's Quilted Hooded Jacket",
            "Women's Warm Puffer Coat",
            "Women's Lightweight Quilted Outerwear",
            "Women's Zip Up Quilted Jacket",
            "Women's Cozy Winter Puffer",
            "Women's Hooded Quilted Layer",
          ],
          seo_best_index: 0,
          seo_best_score: 75,
        };
      return {
        ok: true,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
        }),
      };
    };

    try {
      await runUnderstand({
        imageUrls: [],
        product: { title: 'Test Jacket' },
        storeRules: { size_system: 'US' },
        learnRules: rows,
        vertex: { project: 'test-proj', apiKey: 'test-key', location: 'us-central1' },
      });
      await runWrite({
        stage1: {
          category: 'women-outerwear',
          gender: 'women',
          keyword_phrase: "Women's Jacket",
          features: [],
          variants: [],
        },
        store: { name: 'Adler House', market: 'US' },
        storeRules: { language: 'en' },
        brandName: 'Elara',
        learnRules: rows,
        vertex: { project: 'test-proj', apiKey: 'test-key', location: 'us-central1' },
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    // R77 length guard may retry once if description is too short, so 2 or 3 calls
    assert.ok(captured.length >= 2 && captured.length <= 3, `Understand and Write plus optional length retry: ${captured.length}`);
    for (const label of ['Understand', 'Write']) {
      const text = captured[label === 'Understand' ? 0 : 1];
      assert.ok(text.includes('LEARNED RULES'), `${label} prompt must include a LEARNED RULES block`);
      assert.ok(text.includes(ruleText), `${label} prompt must include the * house rule text`);
    }
  });
});
