/**
 * S14 — single listing description, gmc_description, legacy compat, Shopify metafield.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { initCrypto } from '../server/crypto.js';
import {
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT,
  LISTING_ALL_IN_ONE_USER_PROMPT,
} from '../server/pipelinePrompts.js';
import {
  LISTING_ALL_IN_ONE_SYSTEM_PROMPT_LEGACY,
  LISTING_ALL_IN_ONE_USER_PROMPT_LEGACY,
} from '../server/listingPromptLegacy.js';
import {
  parseListingResult,
  normalizeDescriptionAngle,
  DESCRIPTION_ANGLES,
} from '../server/importv2/copyV2.js';
import { _test } from '../server/importv2/shopifyPush.js';

const { buildProductSetInput, ensureGmcDescriptionMetafieldDefinition } = _test;
import { expandTone } from '../server/importv2/regen.js';

const NEW_LISTING_JSON = {
  brand_suggestions: ['A', 'B'],
  product_titles: ['Brand Silk Midi Dress', 'Brand A-Line Sundress', 'Brand', 'Brand', 'Brand', 'Brand'],
  description: 'Easy drape for warm days.\n\nA lightweight silk midi with a soft A-line shape. Works with sandals or flats for brunch or travel.',
  bullets: ['Silk blend fabric', 'Midi length', 'A-line shape', 'Side zip'],
  description_angle: 'Fashion',
  gmc_description: "Women's silk blend midi dress with A-line silhouette and side zip closure. Lightweight woven fabric suited to spring and summer wear. Midi length falls below the knee. Designed for casual day wear and travel. Available in the offered colour option.",
  seo_titles: [
    "Women's Silk Blend Midi Dress, A-Line Sundress, Lightweight Spring Summer",
    'Title 2', 'Title 3', 'Title 4', 'Title 5', 'Title 6',
  ],
  seo_best_index: 0,
  seo_best_score: 80,
};

const LEGACY_SNIPPET = {
  product_titles: ['Brand Loafers', 'B', 'C', 'D', 'E', 'F'],
  descriptions: [
    { label: 'Witty', description: 'Hook.\n\nBody.', bullets: ['a', 'b', 'c', 'd'] },
    { label: 'Luxury', description: 'Hook2.\n\nBody2.', bullets: ['a', 'b', 'c', 'd'] },
  ],
  seo_titles: ['SEO 1', 'SEO 2'],
  seo_best_index: 0,
};

describe('S14 parseListingResult', () => {
  it('parses single description, angle, and gmc', () => {
    const result = parseListingResult(JSON.stringify(NEW_LISTING_JSON), 'Brand', {});
    assert.equal(result.description_angle, 'Fashion');
    assert.equal(result.description_tone, 'Fashion');
    assert.equal(result.description_options.length, 0);
    assert.ok(result.description_html.includes('<p>'));
    assert.ok(result.gmc_description.length > 100);
    assert.ok(result.gmc_description.length <= 750);
    assert.equal(normalizeDescriptionAngle('FASHION'), 'Fashion');
    assert.equal(normalizeDescriptionAngle('Style'), 'Fashion');
  });

  it('legacy multi-description payloads still render', () => {
    const result = parseListingResult(JSON.stringify(LEGACY_SNIPPET), 'Brand', { Witty: 2 });
    assert.equal(result.description_options.length, 2);
    assert.equal(result.description_tone, 'Witty');
    assert.ok(result.description_html.includes('<li>'));
  });

  it('listing prompt mentions gmc and description_angle', () => {
    assert.match(LISTING_ALL_IN_ONE_SYSTEM_PROMPT, /GMC_DESCRIPTION/);
    assert.match(LISTING_ALL_IN_ONE_USER_PROMPT, /description_angle/);
    assert.match(LISTING_ALL_IN_ONE_SYSTEM_PROMPT, /Fashion/);
    for (const a of DESCRIPTION_ANGLES) {
      assert.match(LISTING_ALL_IN_ONE_USER_PROMPT, new RegExp(a));
    }
  });
});

describe('S14 copy_prompts listing migration', () => {
  let db, dir;

  before(() => {
    if (!process.env.APP_SECRET) process.env.APP_SECRET = 's14-migrate-test';
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-s14-'));
    initCrypto(dir);
    db = openDatabase({ dataDir: dir });
  });
  after(() => {
    try { db.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('upgrades unmodified legacy listing row', () => {
    db.prepare(`UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = datetime('now') WHERE id = 'listing'`)
      .run(LISTING_ALL_IN_ONE_SYSTEM_PROMPT_LEGACY, LISTING_ALL_IN_ONE_USER_PROMPT_LEGACY);
    db.prepare("DELETE FROM settings WHERE key = 'migration_listing_prompt_s14'").run();
    db.close();
    db = openDatabase({ dataDir: dir });
    const row = db.prepare("SELECT system_prompt, user_prompt FROM copy_prompts WHERE id = 'listing'").get();
    assert.equal(row.system_prompt, LISTING_ALL_IN_ONE_SYSTEM_PROMPT);
    assert.equal(row.user_prompt, LISTING_ALL_IN_ONE_USER_PROMPT);
  });

  it('appends S14 gmc rules to customized listing prompt', () => {
    const custom = 'CUSTOM LISTING';
    db.prepare(`UPDATE copy_prompts SET system_prompt = ?, user_prompt = ?, updated_at = datetime('now') WHERE id = 'listing'`)
      .run(custom, custom);
    db.prepare("DELETE FROM settings WHERE key = 'migration_listing_prompt_s14'").run();
    db.prepare("DELETE FROM settings WHERE key = 'migration_copy_prompt_append_s15'").run();
    db.close();
    db = openDatabase({ dataDir: dir });
    const row = db.prepare("SELECT system_prompt FROM copy_prompts WHERE id = 'listing'").get();
    assert.ok(row.system_prompt.startsWith(custom));
    assert.match(row.system_prompt, /GMC_DESCRIPTION/);
  });
});

describe('S14 Shopify gmc_description metafield', () => {
  it('buildProductSetInput adds custom.gmc_description when set', () => {
    const payload = { url: 'https://example.com/p', tags: ['WOMEN'] };
    const copy = {
      title: 'Brand Dress',
      description_html: '<p>Hi</p>',
      seo_title: 'SEO',
      gmc_description: NEW_LISTING_JSON.gmc_description,
    };
    const { input } = buildProductSetInput(payload, {}, copy, 'off', 'Color', 'Size', { market: 'US' });
    const gmc = input.metafields.find((m) => m.namespace === 'custom' && m.key === 'gmc_description');
    assert.ok(gmc);
    assert.equal(gmc.type, 'multi_line_text_field');
    assert.equal(gmc.value, NEW_LISTING_JSON.gmc_description);
  });

  it('exports ensureGmcDescriptionMetafieldDefinition for push', () => {
    assert.equal(typeof ensureGmcDescriptionMetafieldDefinition, 'function');
  });
});

describe('S14 angle-only regen', () => {
  it('expandTone rejects unknown angle', async () => {
    if (!process.env.APP_SECRET) process.env.APP_SECRET = 's14-regen-test';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-s14-regen-'));
    initCrypto(dir);
    const db = openDatabase({ dataDir: dir });
    const stamp = new Date().toISOString();
    db.prepare(`
      INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, lane, group_id, payload_json, title, created_at, updated_at)
      VALUES ('ij_s14', 'https://x', 'x', 'adler-house', 'plugin', 'processed', 'review', 'g1', ?, 'T', ?, ?)
    `).run(JSON.stringify({
      stage1: { keyword_phrase: 'Dress', features: [] },
      copy: { brand_name: 'Lorien', description_angle: 'Persuasive' },
    }), stamp, stamp);

    await assert.rejects(
      () => expandTone(db, 'ij_s14', 'NotAnAngle', '', { vertex: null, geminiPool: null }),
      /tone must be one of/,
    );
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});