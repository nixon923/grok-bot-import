import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, readCopyPrompts, restoreCopyPrompt, updateCopyPrompts } from '../server/db.js';

const STAMP = '2020-01-01T00:00:00.000Z';
const CATALOG_BODY = 'Write the product description in the shop language. Two short paragraphs and a list of three concrete details drawn only from the keyword, variants, and notes. Do not invent waterproofing, materials, or origins that are not in the source. No emojis. No prices. No welcome-to-our-store lines.';

function seedLegacy(dir, brands) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'moar.sqlite'));
  db.exec(`
    CREATE TABLE stores (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      niche TEXT NOT NULL DEFAULT '',
      market TEXT NOT NULL,
      language TEXT NOT NULL,
      currency TEXT NOT NULL,
      currency_symbol TEXT NOT NULL,
      shopify_domain TEXT NOT NULL DEFAULT '',
      access_token_enc TEXT NOT NULL DEFAULT '',
      shipping_local REAL NOT NULL DEFAULT 0,
      duty_pct REAL NOT NULL DEFAULT 0,
      vat_pct REAL NOT NULL DEFAULT 0,
      cny_per_currency REAL NOT NULL DEFAULT 7.2,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE brands (
      store_slug TEXT PRIMARY KEY,
      names_json TEXT NOT NULL,
      title_rules TEXT NOT NULL,
      description_tone TEXT NOT NULL,
      seo_pattern TEXT NOT NULL,
      category TEXT NOT NULL,
      aspect_ratio TEXT NOT NULL,
      variant_sort TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE prompts (
      id TEXT PRIMARY KEY,
      store_slug TEXT,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      body TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const insertStore = db.prepare(`INSERT INTO stores (
    slug, name, niche, market, language, currency, currency_symbol, created_at, updated_at
  ) VALUES (?, ?, '', ?, 'en', 'USD', '$', ?, ?)`);
  const insertBrand = db.prepare(`INSERT INTO brands (
    store_slug, names_json, title_rules, description_tone, seo_pattern, category, aspect_ratio, variant_sort, updated_at
  ) VALUES (?, ?, ?, '', '{title} | {brand}', 'Apparel', '1:1', '', ?)`);
  for (const brand of brands) {
    insertStore.run(brand.slug, brand.slug, brand.market, STAMP, STAMP);
    insertBrand.run(brand.slug, JSON.stringify(brand.names), brand.title_rules, STAMP);
  }
  db.prepare(`INSERT INTO prompts (
    id, store_slug, kind, name, tags_json, body, active, created_at, updated_at
  ) VALUES ('p_catalog_description', NULL, 'copy', 'Catalog description', '[]', ?, 1, ?, ?)`).run(CATALOG_BODY, STAMP, STAMP);
  db.prepare(`INSERT INTO prompts (
    id, store_slug, kind, name, tags_json, body, active, created_at, updated_at
  ) VALUES ('p_custom_copy', NULL, 'copy', 'Custom copy', '[]', 'Keep this edited copy prompt.', 1, ?, ?)`).run(STAMP, STAMP);
  db.close();
}

test('legacy Adler names upgrade, custom names stay, copy prompts seed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-brand-'));
  seedLegacy(dir, [
    { slug: 'adler-house', market: 'US', names: ['Adler House', 'House of Adler'], title_rules: 'KEEP HOUSE RULES' },
    { slug: 'adler-bay', market: 'UK', names: ['Kept Bay', 'Bay Atelier'], title_rules: 'KEEP BAY RULES' },
  ]);
  const db = openDatabase({ dataDir: dir });
  const house = db.prepare('SELECT names_json, contexts_json, title_rules FROM brands WHERE store_slug = ?').get('adler-house');
  const names = JSON.parse(house.names_json);
  const contexts = JSON.parse(house.contexts_json);
  assert.ok(names.includes('Penelope'));
  assert.ok(names.includes('A%lise'));
  assert.ok(names.includes('Blake Holloway'));
  assert.equal(contexts.find((ctx) => ctx.contextKey === 'women:tops:All:All').brandNames.length, 6);
  assert.equal(house.title_rules, 'KEEP HOUSE RULES');

  const bay = db.prepare('SELECT names_json, contexts_json, title_rules FROM brands WHERE store_slug = ?').get('adler-bay');
  assert.deepEqual(JSON.parse(bay.names_json), ['Kept Bay', 'Bay Atelier']);
  assert.equal(JSON.parse(bay.contexts_json)[0].contextKey, '');
  assert.equal(bay.title_rules, 'KEEP BAY RULES');

  const retired = db.prepare('SELECT kind, active FROM prompts WHERE id = ?').get('p_catalog_description');
  assert.equal(retired.kind, 'retired');
  assert.equal(retired.active, 0);
  const custom = db.prepare('SELECT kind, active, body FROM prompts WHERE id = ?').get('p_custom_copy');
  assert.equal(custom.kind, 'copy');
  assert.equal(custom.active, 1);
  assert.match(custom.body, /Keep this edited/);

  const seeded = readCopyPrompts(db);
  assert.match(seeded.listing.system_prompt, /You write complete product listings/);
  assert.match(seeded.seo.user_prompt, /\{\{PRODUCT_TITLE\}\}/);
  const edited = updateCopyPrompts(db, {
    seo: { ...seeded.seo, system_prompt: `${seeded.seo.system_prompt}\nSEO MARKER` },
  });
  assert.match(edited.seo.system_prompt, /SEO MARKER/);
  assert.match(edited.listing.system_prompt, /You write complete product listings/);
  const restored = restoreCopyPrompt(db, 'seo');
  assert.doesNotMatch(restored.seo.system_prompt, /SEO MARKER/);
  assert.match(restored.seo.system_prompt, /ONLY job is seo_title/);

  db.close();
  const again = openDatabase({ dataDir: dir });
  const kept = again.prepare('SELECT names_json FROM brands WHERE store_slug = ?').get('adler-bay');
  assert.deepEqual(JSON.parse(kept.names_json), ['Kept Bay', 'Bay Atelier']);
  const still = readCopyPrompts(again);
  assert.doesNotMatch(still.seo.system_prompt, /SEO MARKER/);
  again.close();
});
