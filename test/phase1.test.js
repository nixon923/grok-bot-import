import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ADLER_CONTEXTS } from '../server/brandProfiles.js';
import { openDatabase, removeExamples } from '../server/db.js';
import { IMAGE_LIBRARY_SEED } from '../server/imageLibrarySeed.js';
import { pickRandomName, poolForPath } from '../server/names.js';
import { beroasFor } from '../server/pricing.js';
import { pickOverride, resolveForCandidate, resolveFromParts, savePromptOverride } from '../server/promptLibrary.js';
import {
  ALL_OOS_MESSAGE,
  buildProductPayload,
  planVariants,
} from '../server/shopify.js';
import { validateCandidateInput } from '../server/validate.js';
import { parseServiceAccount, signServiceAccountJwt } from '../server/vertexAuth.js';

const brand = { names: [], contexts: ADLER_CONTEXTS };
const store = {
  slug: 'adler-house',
  name: 'Adler House',
  currency: 'USD',
  currency_symbol: '$',
  cny_per_currency: 7.2,
  duty_pct: 0,
  vat_pct: 0,
  shipping_local: 0,
  payment_fee_pct: 2.9,
  payment_fee_fixed: 0.3,
  platform_fee_pct: 0,
};

test('BEROAS is price divided by price minus COGS minus fees', () => {
  const priced = beroasFor({ price: 100, cogs: 40, store });
  assert.equal(priced.fees, 3.2);
  assert.equal(priced.contribution, 56.8);
  assert.equal(priced.beroas, 1.76);
  assert.equal(priced.formula, 'price / (price - COGS - fees)');
  assert.equal(priced.assumptions.payment_fee_pct, 2.9);
  assert.equal(priced.assumptions.payment_fee_fixed, 0.3);

  const tight = beroasFor({ price: 10, cogs: 9.5, store });
  assert.equal(tight.beroas, null);

  const custom = beroasFor({
    price: 50,
    cogs: 20,
    store: { payment_fee_pct: 0, payment_fee_fixed: 0, platform_fee_pct: 10 },
  });
  assert.equal(custom.fees, 5);
  assert.equal(custom.beroas, 2);
});

test('prompt resolution prefers a brand override and fills size and background', () => {
  const clothing = IMAGE_LIBRARY_SEED.find((row) => row.path === 'WOMEN>CLOTHING');
  assert.match(clothing.base_prompt, /85–95%/);
  assert.match(clothing.base_prompt, /\[BACKGROUND\]/);
  assert.match(clothing.base_prompt, /\[SIZE\]/);
  assert.equal(clothing.backgrounds.map((row) => row.name).join(','), 'Fall Blur,Cafe,Indoor Shop,Harbor');
  assert.match(clothing.backgrounds[1].body, /neighborhood café/);
  for (const path of ['WOMEN>BAGS', 'WOMEN>SHOES', 'MEN>BAGS', 'MEN>SHOES']) {
    const row = IMAGE_LIBRARY_SEED.find((item) => item.path === path);
    assert.match(row.base_prompt, /\[PLACEHOLDER/);
    assert.match(row.base_prompt, /\[SIZE\]/);
    assert.match(row.base_prompt, /\[BACKGROUND\]/);
  }
  assert.match(IMAGE_LIBRARY_SEED.find((row) => row.path === 'MEN>CLOTHING').base_prompt, /use a  gray/);

  const shared = resolveFromParts({
    category: clothing,
    backgrounds: clothing.backgrounds,
    backgroundName: 'Cafe',
    aspectRatio: '4:5',
  });
  assert.equal(shared.source, 'shared');
  assert.match(shared.prompt, /4:5 portrait/);
  assert.match(shared.prompt, /neighborhood café/);
  assert.doesNotMatch(shared.prompt, /\[BACKGROUND\]|\[SIZE\]/);
  assert.equal(shared.background, 'Cafe');

  const backgrounds = resolveFromParts({
    category: clothing,
    backgrounds: clothing.backgrounds,
    override: {
      mode: 'backgrounds',
      backgrounds: [{ name: 'Studio', body: 'Background: a private studio for this brand only.' }],
    },
    backgroundName: 'Studio',
    aspectRatio: '1:1',
  });
  assert.equal(backgrounds.source, 'brand');
  assert.match(backgrounds.prompt, /private studio for this brand only/);
  assert.doesNotMatch(backgrounds.prompt, /neighborhood café/);

  const full = resolveFromParts({
    category: clothing,
    backgrounds: clothing.backgrounds,
    override: { mode: 'full', full_prompt: 'Brand only [SIZE] frame. No shared scene.' },
    backgroundName: 'Cafe',
    aspectRatio: '9:16',
  });
  assert.equal(full.source, 'brand');
  assert.equal(full.mode, 'full');
  assert.match(full.prompt, /9:16 vertical/);
  assert.doesNotMatch(full.prompt, /café|Fall Blur|\[BACKGROUND\]/);

  const named = pickOverride([
    { brand_name: '', mode: 'full', full_prompt: 'shop' },
    { brand_name: 'LAca', mode: 'full', full_prompt: 'laca' },
  ], 'LAca');
  assert.equal(named.full_prompt, 'laca');
  assert.equal(pickOverride([{ brand_name: '', full_prompt: 'shop' }], 'Penelope').full_prompt, 'shop');
});

test('out of stock variants are skipped and the rest are stocked at 300', () => {
  const candidate = {
    id: 'c_stock',
    variant_map: { Color: ['Black', 'Sand'], Size: ['S', 'M'] },
    variant_stock: [
      { options: { Color: 'Black', Size: 'S' }, qty: 4, oos: false },
      { options: { Color: 'Black', Size: 'M' }, qty: 0, oos: false },
      { options: { Color: 'Sand', Size: 'S' }, qty: 3, oos: true },
      { options: { Color: 'Sand', Size: 'M' }, qty: 8, oos: false },
    ],
    supplier_url: 'https://example.com/item',
    supplier_image_url: '',
    size_chart_url: '',
  };
  const plan = planVariants(candidate, { variant_sort: '' }, store);
  assert.equal(plan.skipped, 2);
  assert.equal(plan.allOos, false);
  assert.equal(plan.inventoryQty, 300);
  assert.deepEqual(plan.variants, [['Black', 'S'], ['Sand', 'M']]);

  const payload = buildProductPayload({
    candidate,
    store,
    brand: { names: ['Adler House'], category: 'Apparel', variant_sort: '' },
    copy: {
      chosen_title: 'Coat',
      description_html: '<p>Coat.</p>',
      seo_title: 'Coat',
      seo_description: '',
      tags: [],
      brand_name: 'Adler House',
      category: 'Apparel',
    },
    pricing: { retail: 40 },
  });
  assert.equal(payload.product.variants.length, 2);
  assert.equal(payload.product.variants[0].inventory_quantity, 300);
  assert.equal(payload.product.variants[0].inventory_management, 'shopify');
  assert.equal(payload.product.variants[1].inventory_quantity, 300);
  assert.equal(payload.skippedOos, 2);

  const custom = buildProductPayload({
    candidate: { ...candidate, variant_stock: [] },
    store: { ...store, inventory_qty: 80 },
    brand: { names: ['Adler House'], category: 'Apparel', variant_sort: '' },
    copy: {
      chosen_title: 'Coat',
      description_html: '<p>Coat.</p>',
      tags: [],
      brand_name: 'Adler House',
      category: 'Apparel',
    },
    pricing: { retail: 40 },
  });
  assert.equal(custom.product.variants.length, 4);
  assert.ok(custom.product.variants.every((variant) => variant.inventory_quantity === 80));

  const blocked = planVariants({
    variant_map: { Color: ['Black'] },
    variant_stock: [{ options: { Color: 'Black' }, qty: 0, oos: false }],
  }, {}, store);
  assert.equal(blocked.allOos, true);
  assert.throws(
    () => buildProductPayload({
      candidate: {
        id: 'c_oos',
        variant_map: { Color: ['Black'] },
        variant_stock: [{ options: { Color: 'Black' }, qty: 0, oos: false }],
        supplier_image_url: '',
        supplier_url: 'https://example.com/oos',
        size_chart_url: '',
      },
      store,
      brand: { names: ['Adler House'], variant_sort: '' },
      copy: { chosen_title: 'Coat', description_html: '', tags: [], brand_name: 'Adler House', category: 'Apparel' },
      pricing: { retail: 10 },
    }),
    (error) => {
      assert.equal(error.code, 'ALL_OOS');
      assert.equal(error.message, ALL_OOS_MESSAGE);
      return true;
    },
  );
});

test('names come from the gender pool and do not repeat back to back', () => {
  const women = poolForPath(brand, 'WOMEN>CLOTHING');
  assert.deepEqual(women.names, ['LAca', 'Penelope', 'AvAcra', 'Luciel', 'Rosella', 'Odessa']);
  assert.equal(poolForPath(brand, 'WOMEN>SHOES').names.join(','), 'A%lise');
  assert.equal(poolForPath(brand, 'MEN>BOTTOM').names.join(','), 'Blake Holloway');
  assert.equal(poolForPath(brand, 'MEN>SHOES').names.join(','), 'Blake Holloway');

  const sequence = [0, 0, 0.99];
  let i = 0;
  const random = () => sequence[i++];
  assert.equal(pickRandomName(women.names, { lastName: 'LAca', random }), 'Penelope');
  assert.equal(pickRandomName(women.names, { lastName: 'Odessa', random }), 'LAca');
  assert.equal(pickRandomName(['A%lise'], { lastName: 'A%lise', random }), 'A%lise');
});

test('bot payload accepts the new optional fields', () => {
  const value = validateCandidateInput({
    store: 'adler-bay',
    supplier_url: 'https://detail.1688.com/offer/1.html',
    keyword_title: 'Wool coat',
    competitor_url: 'https://example.com/coat',
    competitor_price: 120.5,
    category_path: 'women>clothing',
    week: '2026-W45',
    generate_images: true,
    background: 'Cafe',
    variant_stock: [{ options: { Color: 'Black', Size: 'S' }, qty: 2 }],
  });
  assert.equal(value.category_path, 'WOMEN>CLOTHING');
  assert.equal(value.week_tag, '2026-W45');
  assert.equal(value.generate_images, true);
  assert.equal(value.background_key, 'Cafe');
  assert.equal(value.competitor_price, 120.5);
  assert.equal(value.variant_stock[0].qty, 2);
  assert.equal(value.margin_pct, 55);
});

test('migration keeps old rows, seeds prompts, and example picks can be removed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moar-phase1-'));
  const file = path.join(dir, 'moar.sqlite');
  const raw = new DatabaseSync(file);
  raw.exec(`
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
    CREATE TABLE candidates (
      id TEXT PRIMARY KEY,
      store_slug TEXT NOT NULL,
      supplier_url TEXT NOT NULL,
      supplier_image_url TEXT NOT NULL DEFAULT '',
      cost_cny REAL NOT NULL DEFAULT 0,
      cost_currency TEXT NOT NULL DEFAULT 'CNY',
      keyword_title TEXT NOT NULL,
      variant_map_json TEXT NOT NULL DEFAULT '{}',
      size_chart_url TEXT NOT NULL DEFAULT '',
      aspect_ratio TEXT NOT NULL DEFAULT '',
      margin_pct REAL NOT NULL DEFAULT 55,
      keyword_volume INTEGER,
      trend_score REAL,
      notes TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO stores (
      slug, name, niche, market, language, currency, currency_symbol,
      shipping_local, duty_pct, vat_pct, cny_per_currency, created_at, updated_at
    ) VALUES (
      'adler-house', 'Adler House', 'Fashion', 'US', 'en', 'USD', '$',
      8.5, 12, 0, 7.2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    );
    INSERT INTO candidates (
      id, store_slug, supplier_url, keyword_title, status, created_at, updated_at
    ) VALUES (
      'c_keep', 'adler-house', 'https://detail.1688.com/offer/keep.html', 'Keep me',
      'candidate', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
    );
  `);
  raw.close();

  const db = openDatabase({ dataDir: dir });
  const kept = db.prepare('SELECT * FROM candidates WHERE id = ?').get('c_keep');
  assert.equal(kept.keyword_title, 'Keep me');
  assert.equal(kept.supplier_url, 'https://detail.1688.com/offer/keep.html');
  assert.equal(kept.competitor_url, '');
  assert.equal(kept.week_tag, '');
  assert.equal(kept.generate_images, 0);
  assert.equal(kept.example, 0);
  const shop = db.prepare('SELECT inventory_qty, payment_fee_pct, payment_fee_fixed FROM stores WHERE slug = ?').get('adler-house');
  assert.equal(shop.inventory_qty, 300);
  assert.equal(shop.payment_fee_pct, 2.9);
  assert.equal(shop.payment_fee_fixed, 0.3);
  const paths = db.prepare('SELECT path FROM image_categories ORDER BY sort_order').all().map((row) => row.path);
  assert.deepEqual(paths, IMAGE_LIBRARY_SEED.map((row) => row.path));
  const examples = db.prepare('SELECT COUNT(*) AS n FROM candidates WHERE example = 1').get().n;
  assert.ok(examples >= 8);

  const resolved = resolveForCandidate(db, {
    storeSlug: 'adler-house',
    brandName: 'LAca',
    categoryPath: 'WOMEN>CLOTHING',
    backgroundName: 'Harbor',
    aspectRatio: '16:9',
  });
  assert.equal(resolved.source, 'shared');
  assert.match(resolved.prompt, /16:9 landscape/);
  assert.match(resolved.prompt, /yacht harbor/);

  savePromptOverride(db, 'adler-house', {
    brand_name: 'LAca',
    category_path: 'WOMEN>CLOTHING',
    mode: 'full',
    full_prompt: 'Only LAca, [SIZE], no shared harbor.',
  });
  const overridden = resolveForCandidate(db, {
    storeSlug: 'adler-house',
    brandName: 'LAca',
    categoryPath: 'WOMEN>CLOTHING',
    backgroundName: 'Harbor',
    aspectRatio: '1:1',
  });
  assert.equal(overridden.source, 'brand');
  assert.match(overridden.prompt, /square 1:1/);
  assert.doesNotMatch(overridden.prompt, /yacht harbor/);

  const removed = removeExamples(db);
  assert.equal(removed, examples);
  db.close();
  const again = openDatabase({ dataDir: dir });
  assert.equal(again.prepare('SELECT COUNT(*) AS n FROM candidates WHERE example = 1').get().n, 0);
  assert.equal(again.prepare('SELECT keyword_title FROM candidates WHERE id = ?').get('c_keep').keyword_title, 'Keep me');
  again.close();
});

test('service account JSON is checked before it is stored', () => {
  assert.throws(() => parseServiceAccount('not json'), /could not be parsed/);
  assert.throws(() => parseServiceAccount({ type: 'user' }), /service_account/);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const parsed = parseServiceAccount({
    type: 'service_account',
    client_email: 'desk@example.iam.gserviceaccount.com',
    private_key: pem,
    project_id: 'moar-vertex',
  });
  const signed = signServiceAccountJwt(parsed, Date.parse('2026-11-06T00:00:00Z'));
  assert.equal(signed.jwt.split('.').length, 3);
});
