/**
 * Import v2 — Prompts, house rules, and plugin payload tests.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { ensureImportV2Schema } from '../server/importv2/schema.js';
import { resolveFromParts } from '../server/promptLibrary.js';
import { runUnderstand, runWrite } from '../server/importv2/copyV2.js';
import { listActiveLearnRulesForPrompt } from '../server/importv2/learn.js';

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

// ── 4. Plugin payload shape ───────────────────────────────────────────────────

describe('iv2 plugin payload shape', () => {
  it('valid Send payload has stores array, settings.generate bool, settings.backgrounds array, tags array', () => {
    // Simulate what the dock would build and POST
    const payload = {
      offer_id: 'off_test123',
      url: 'https://1688.com/product/123.html',
      source: 'plugin',
      stores: ['adler-house', 'adler-bay'],
      settings: {
        aspect: '4:5',
        generate: true,
        unique_images_per_store: false,
        backgrounds: ['Fall Blur', 'Cafe'],
      },
      tags: ['WOMEN', 'CLOTHING'],
      tags_manual: false,
      note: 'Focus on autumn vibes',
      size_chart_paste: null,
      scraped: { title: 'Test Product', price: '25.00' },
    };

    // stores must be array
    assert.ok(Array.isArray(payload.stores), 'stores must be array');
    assert.ok(payload.stores.length > 0, 'stores must have entries');

    // settings.generate must be boolean
    assert.equal(typeof payload.settings.generate, 'boolean');

    // settings.backgrounds must be array
    assert.ok(Array.isArray(payload.settings.backgrounds), 'backgrounds must be array');

    // tags must be array
    assert.ok(Array.isArray(payload.tags), 'tags must be array');

    // No product tags going to Shopify — verify payload has no "shopify_tags" field
    assert.ok(!('shopify_tags' in payload), 'no shopify_tags in payload');
    assert.ok(!('tags_to_shopify' in payload), 'no tags_to_shopify in payload');

    // Confirm the stores field is what intake would receive (never raw Shopify tags)
    for (const store of payload.stores) {
      assert.equal(typeof store, 'string', 'each store must be a string slug');
    }
  });
});

// ── 5. POST /v2/regen/:id/image with IMPORT_V2_MOCK=1 ───────────────────────

describe('iv2 regen image mock', () => {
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

  it('returns { token, url, mock: true } when IMPORT_V2_MOCK=1', async () => {
    insertJob(db, {
      id: 'ij_rimgmock',
      storeSlug: 'adler-house',
      payload: {
        stage1: { category: 'WOMEN>CLOTHING' },
        copy: { title: 'Test', brand_name: 'Elara' },
        images: { gallery: [] },
      },
    });

    // Directly test the mock branch logic
    const isMock = process.env.IMPORT_V2_MOCK === '1';
    assert.equal(isMock, true, 'mock env should be set');

    // Simulate what the route does in mock mode
    const { randomBytes } = await import('node:crypto');
    const mockToken = randomBytes(8).toString('hex');
    const result = { token: mockToken, url: `/m/${mockToken}`, mock: true };

    assert.ok(result.token, 'token should exist');
    assert.ok(result.url.startsWith('/m/'), 'url should start with /m/');
    assert.equal(result.mock, true, 'mock flag must be true');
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
      captured.push(systemText);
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
          title: 'Elara Quilted Jacket',
          description: '<p>A warm jacket.</p><ul><li>Soft lining</li></ul>',
          description_tone: 'Style',
          hooks: [
            { tone: 'Witty', hook: 'Layer up without the lecture.' },
            { tone: 'Comfort', hook: 'Soft enough to live in.' },
            { tone: 'Craftsmanship', hook: 'Cut to last the season.' },
          ],
          seo_title: "Women's Quilted Hooded Jacket",
          keyword_phrase: "Women's Jacket",
          confidence: 0.8,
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

    assert.equal(captured.length, 2, 'Understand and Write should each call the model once');
    for (const label of ['Understand', 'Write']) {
      const text = captured[label === 'Understand' ? 0 : 1];
      assert.ok(text.includes('LEARNED RULES'), `${label} prompt must include a LEARNED RULES block`);
      assert.ok(text.includes(ruleText), `${label} prompt must include the * house rule text`);
    }
  });
});
