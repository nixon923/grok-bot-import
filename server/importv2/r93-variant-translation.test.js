/**
 * R93 — bidirectional variant option label + value translation.
 * Everything here is deterministic or mocked: no Shopify, Kie, Vertex or Gemini calls.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  normalizeLang, titleCaseUnicode, isColorOptionName, isSizeOptionName, isUniversalSizeToken,
  translateOptionLabel, translateVariant, canonicalEnVariant, translatePayloadOptions,
} from './locale.js';
import { _test as pushTest } from './shopifyPush.js';
import { swatchUrlForColour, planVariantMedia } from './colourMatch.js';
import { translateUnresolvedOptions } from './copyV2.js';
import { cleanColourName } from './variantCleanup.js';
import { openDatabase } from '../db.js';
import { ensureImportV2Schema } from './schema.js';
import { cloneFeedToStore } from './feedClone.js';

const { buildProductSetInput, buildColourToMediaMap, parseVariants } = pushTest;

const US_RULES = { language: 'en', color_option_label: 'Color', size_option_label: 'SIZE (US)' };
const UK_RULES = { language: 'en-GB', color_option_label: 'Colour', size_option_label: 'SIZE (UK)' };
const DE_RULES = { language: 'de', color_option_label: 'Farbe', size_option_label: 'Größe' };

describe('R93 helpers', () => {
  it('normalizeLang', () => {
    assert.equal(normalizeLang('en-GB'), 'en-GB');
    assert.equal(normalizeLang('en_gb'), 'en-GB');
    assert.equal(normalizeLang('en-US'), 'en');
    assert.equal(normalizeLang('de-DE'), 'de');
    assert.equal(normalizeLang('fr_FR'), 'fr');
    assert.equal(normalizeLang(''), 'en');
    assert.equal(normalizeLang(null), 'en');
  });

  it('titleCaseUnicode never mangles umlauts', () => {
    assert.equal(titleCaseUnicode('grün'), 'Grün');
    assert.equal(titleCaseUnicode('größe'), 'Größe');
    assert.equal(titleCaseUnicode('dunkelbraun'), 'Dunkelbraun');
    assert.equal(titleCaseUnicode('bleu marine'), 'Bleu Marine');
    assert.equal(titleCaseUnicode('fleece-lined'), 'Fleece-Lined');
    assert.equal(titleCaseUnicode('US 8'), 'US 8');
  });

  it('option-name detection covers every supported language', () => {
    for (const n of ['Color', 'Colour', 'Farbe', 'Couleur', 'Kleur', 'Colore', 'Cor', 'Färg', '颜色']) assert.ok(isColorOptionName(n), n);
    for (const n of ['Size', 'SIZE (US)', 'Größe', 'Groesse', 'Taille', 'Pointure', 'Talla', 'Taglia', 'Maat', '尺码']) assert.ok(isSizeOptionName(n), n);
    for (const n of ['Style', 'Length', 'Stone', 'Corner']) {
      assert.ok(!isColorOptionName(n), n);
      assert.ok(!isSizeOptionName(n), n);
    }
  });

  it('universal size tokens are recognised, localized words are not', () => {
    for (const t of ['XS', 'M', 'XL', '2XL', '8XL', 'S/M', '38', '38.5', 'EU 38', 'US 8.5', 'UK 6', 'W32 L30', '32/30', '36-38', '120cm', '2-3Y']) {
      assert.ok(isUniversalSizeToken(t), t);
    }
    for (const t of ['One Size', 'Einheitsgröße', 'Taille unique', 'Short', 'Kurz', 'Klein', 'Groß']) {
      assert.ok(!isUniversalSizeToken(t), t);
    }
  });
});

describe('R93 DE → EN', () => {
  it('labels (US and UK)', () => {
    assert.equal(translateOptionLabel('Farbe', 'en', US_RULES), 'Color');
    assert.equal(translateOptionLabel('Farbe', 'en-GB', UK_RULES), 'Colour');
    assert.equal(translateOptionLabel('Farbe', 'en-GB'), 'Colour');
    assert.equal(translateOptionLabel('Größe', 'en', US_RULES), 'SIZE (US)');
    assert.equal(translateOptionLabel('Größe', 'en-GB', UK_RULES), 'SIZE (UK)');
    assert.equal(translateOptionLabel('Länge', 'en'), 'Length');
  });

  it('values', () => {
    const cases = {
      Schwarz: 'Black', Dunkelbraun: 'Dark Brown', Weiß: 'White', Grün: 'Green', Anthrazit: 'Dark Grey',
      Einheitsgröße: 'One Size', Kurz: 'Short', Lang: 'Long', Hellblau: 'Sky Blue', Hellbraun: 'Light Brown',
    };
    for (const [de, en] of Object.entries(cases)) {
      assert.equal(translateVariant(de, 'en'), en, de);
      assert.equal(translateVariant(de, 'en-GB'), en, de);
    }
    assert.equal(translateVariant('Schwarz (Gefüttert)', 'en'), 'Black (Fleece-Lined)');
    assert.equal(translateVariant('Dunkelrot', 'en'), 'Burgundy');
    for (const code of ['S', 'M', 'L', 'XL', '2XL', '38']) assert.equal(translateVariant(code, 'en'), code);
  });
});

describe('R93 EN → DE', () => {
  it('labels', () => {
    assert.equal(translateOptionLabel('Color', 'de'), 'Farbe');
    assert.equal(translateOptionLabel('Size', 'de-DE'), 'Größe');
    assert.equal(translateOptionLabel('Length', 'de'), 'Länge');
    assert.equal(translateOptionLabel('Style', 'de'), 'Stil');
    assert.equal(translateOptionLabel('Color', 'de', DE_RULES), 'Farbe');
  });

  it('values', () => {
    const cases = {
      Black: 'Schwarz', 'Dark Brown': 'Dunkelbraun', White: 'Weiß', Green: 'Grün',
      'One Size': 'Einheitsgröße', Short: 'Kurz', Long: 'Lang',
    };
    for (const [en, de] of Object.entries(cases)) {
      assert.equal(translateVariant(en, 'de'), de, en);
      assert.equal(translateVariant(en, 'de-DE'), de, en);
    }
    assert.equal(translateVariant('Black (Fleece-Lined)', 'de'), 'Schwarz (Gefüttert)');
    for (const code of ['XS', 'M', 'XL', '40']) assert.equal(translateVariant(code, 'de'), code);
  });
});

describe('R93 FR / NL ↔ EN', () => {
  it('FR → EN and back', () => {
    assert.equal(translateOptionLabel('Couleur', 'en'), 'Color');
    assert.equal(translateOptionLabel('Taille', 'en'), 'Size');
    assert.equal(translateVariant('Noir', 'en'), 'Black');
    assert.equal(translateVariant('Bleu marine', 'en'), 'Navy');
    assert.equal(translateVariant('Taille unique', 'en'), 'One Size');
    assert.equal(translateOptionLabel('Color', 'fr'), 'Couleur');
    assert.equal(translateOptionLabel('Size', 'fr'), 'Taille');
    assert.equal(translateVariant('Black', 'fr'), 'Noir');
    assert.equal(translateVariant('Navy', 'fr'), 'Bleu marine');
    assert.equal(translateVariant('One Size', 'fr'), 'Taille unique');
  });

  it('NL → EN and back', () => {
    assert.equal(translateOptionLabel('Kleur', 'en'), 'Color');
    assert.equal(translateOptionLabel('Maat', 'en'), 'Size');
    assert.equal(translateVariant('Zwart', 'en'), 'Black');
    assert.equal(translateVariant('Donkerbruin', 'en'), 'Dark Brown');
    assert.equal(translateVariant('Één maat', 'en'), 'One Size');
    assert.equal(translateOptionLabel('Color', 'nl'), 'Kleur');
    assert.equal(translateOptionLabel('Size', 'nl'), 'Maat');
    assert.equal(translateVariant('Black', 'nl'), 'Zwart');
    assert.equal(translateVariant('Dark Brown', 'nl'), 'Donkerbruin');
    assert.equal(translateVariant('One Size', 'nl'), 'Één maat');
  });

  it('ES / IT defaults', () => {
    assert.equal(translateOptionLabel('Size', 'es'), 'Talla');
    assert.equal(translateOptionLabel('Color', 'it'), 'Colore');
    assert.equal(translateVariant('Negro', 'en'), 'Black');
    assert.equal(translateVariant('Taglia unica', 'en'), 'One Size');
  });
});

function dePayload() {
  return {
    tags: [],
    shopifyOptions: [
      { name: 'Farbe', values: [{ name: 'Schwarz', value: 'Schwarz', imageUrl: 'https://cdn.example/black.jpg' }] },
      { name: 'Größe', values: [{ name: 'M', value: 'M' }, { name: 'Einheitsgröße', value: 'Einheitsgröße' }] },
      { name: 'Länge', values: [{ name: 'Kurz', value: 'Kurz' }] },
    ],
    variantCombinations: [
      { optionValues: ['Schwarz', 'M', 'Kurz'], label: 'Schwarz / M / Kurz', skuId: '1' },
      { optionValues: ['Schwarz', 'Einheitsgröße', 'Kurz'], label: 'Schwarz / Einheitsgröße / Kurz', skuId: '2' },
    ],
  };
}

const PUSH_STORE = { cny_per_currency: 7.1, market: 'US', currency: 'USD', shipping_local: 0, duty_pct: 0, vat_pct: 0 };

describe('R93 push keeps a third option and translates it', () => {
  it('German product → US store', () => {
    const { input, variantInputs } = buildProductSetInput(
      dePayload(), {}, { title: 'T', price: 49.99 }, 'o1', 'Color', 'SIZE (US)', { ...PUSH_STORE, _lang: 'en' },
    );
    const names = input.productOptions.map((o) => o.name);
    assert.deepEqual(names, ['SIZE (US)', 'Length']); // single colour is not a choice → colour option dropped
    const sizes = input.productOptions.find((o) => o.name === 'SIZE (US)').values.map((v) => v.name);
    assert.ok(sizes.includes('M') && sizes.includes('One Size'));
    assert.deepEqual(input.productOptions.find((o) => o.name === 'Length').values.map((v) => v.name), ['Short']);
    assert.equal(variantInputs.length, 2);
  });

  it('two colours: Color + SIZE (US) + Length with English values', () => {
    const p = dePayload();
    p.shopifyOptions[0].values.push({ name: 'Braun', value: 'Braun' });
    p.variantCombinations.push({ optionValues: ['Braun', 'M', 'Kurz'], skuId: '3' });
    const { input, variantInputs } = buildProductSetInput(p, {}, { title: 'T', price: 49.99 }, 'o1', 'Color', 'SIZE (US)', { ...PUSH_STORE, _lang: 'en' });
    assert.deepEqual(input.productOptions.map((o) => o.name), ['Color', 'SIZE (US)', 'Length']);
    assert.deepEqual(input.productOptions[0].values.map((v) => v.name).sort(), ['Black', 'Brown']);
    assert.deepEqual(input.productOptions[2].values.map((v) => v.name), ['Short']);
    const first = variantInputs.find((v) => v.optionValues.some((o) => o.name === 'Black') && v.optionValues.some((o) => o.name === 'M'));
    assert.ok(first);
    assert.deepEqual(first.optionValues.map((o) => o.optionName), ['Color', 'SIZE (US)', 'Length']);
    assert.deepEqual(first.optionValues.map((o) => o.name), ['Black', 'M', 'Short']);
  });

  it('English product → DE store', () => {
    const p = {
      tags: [],
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Black', value: 'Black' }, { name: 'Brown', value: 'Brown' }] },
        { name: 'Size', values: [{ name: 'M', value: 'M' }] },
        { name: 'Length', values: [{ name: 'Short', value: 'Short' }] },
      ],
      variantCombinations: [
        { optionValues: ['Black', 'M', 'Short'], skuId: '1' },
        { optionValues: ['Brown', 'M', 'Short'], skuId: '2' },
      ],
    };
    const { input, variantInputs } = buildProductSetInput(p, {}, { title: 'T', price: 49.99 }, 'o1', 'Farbe', 'Größe', { ...PUSH_STORE, market: 'DE', _lang: 'de' });
    assert.deepEqual(input.productOptions.map((o) => o.name), ['Farbe', 'Größe', 'Länge']);
    assert.deepEqual(input.productOptions[0].values.map((v) => v.name).sort(), ['Braun', 'Schwarz']);
    assert.deepEqual(input.productOptions[2].values.map((v) => v.name), ['Kurz']);
    assert.deepEqual(variantInputs[0].optionValues.map((o) => o.name), ['Braun', 'M', 'Kurz']);
  });

  it('extra options keep otherwise-identical variants apart', () => {
    const p = {
      tags: [],
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Black' }, { name: 'Red' }] },
        { name: 'Size', values: [{ name: 'M' }] },
        { name: 'Style', values: [{ name: 'Slim' }, { name: 'Wide' }] },
      ],
      variantCombinations: [
        { optionValues: ['Black', 'M', 'Slim'], skuId: '1' },
        { optionValues: ['Black', 'M', 'Wide'], skuId: '2' },
        { optionValues: ['Red', 'M', 'Slim'], skuId: '3' },
      ],
    };
    const { variantInputs } = buildProductSetInput(p, {}, { title: 'T', price: 49.99 }, 'o1', 'Color', 'Size', { ...PUSH_STORE, _lang: 'en' });
    assert.equal(variantInputs.length, 3);
  });

  it('parseVariants translates size words, leaves codes alone', () => {
    const v = parseVariants(dePayload(), {}, 'en');
    assert.deepEqual(v.map((x) => x.size), ['M', 'One Size']);
    const back = parseVariants({
      shopifyOptions: [{ name: 'Color', values: [{ name: 'Black' }] }, { name: 'Size', values: [{ name: 'One Size' }, { name: '38' }] }],
      variantCombinations: [{ optionValues: ['Black', 'One Size'] }, { optionValues: ['Black', '38'] }],
    }, {}, 'de');
    assert.deepEqual(back.map((x) => x.size), ['Einheitsgröße', '38']);
  });
});

describe('R93 shoe size label on non-English stores', () => {
  const shoe = () => ({
    tags: ['WOMEN', 'SHOES'],
    _shoe_market: 'DE',
    shopifyOptions: [
      { name: 'Farbe', values: [{ name: 'Schwarz' }, { name: 'Braun' }] },
      { name: 'Größe', values: [{ name: '38' }, { name: '39' }] },
    ],
    variantCombinations: [
      { optionValues: ['Schwarz', '38'] }, { optionValues: ['Schwarz', '39'] },
      { optionValues: ['Braun', '38'] }, { optionValues: ['Braun', '39'] },
    ],
  });

  it('German store keeps Größe', () => {
    const { input } = buildProductSetInput(shoe(), {}, { title: 'T', price: 59.99 }, 'o1', 'Farbe', 'Größe', { ...PUSH_STORE, market: 'DE', _lang: 'de' });
    assert.deepEqual(input.productOptions.map((o) => o.name), ['Farbe', 'Größe']);
  });

  it('English store still gets Size (US)', () => {
    const { input } = buildProductSetInput(shoe(), {}, { title: 'T', price: 59.99 }, 'o1', 'Color', 'Size', { ...PUSH_STORE, _lang: 'en' });
    assert.ok(input.productOptions.some((o) => o.name === 'Size (US)'));
  });
});

describe('R93 push loads store_rules.language', () => {
  it('shopifyPush selects language from store_rules for both push paths', () => {
    const src = fs.readFileSync(new URL('./shopifyPush.js', import.meta.url), 'utf8');
    const selects = (src.match(/SELECT [^`']*FROM store_rules WHERE store_slug=\?/g) || []).filter((q) => q.includes('color_option_label'));
    assert.ok(selects.length >= 2);
    for (const s of selects) assert.match(s, /\blanguage\b/);
    assert.doesNotMatch(src, /_lang: storeRules\.language \|\| 'en'/);
  });
});

describe('R93 colour ↔ image linking across languages', () => {
  it('image tagged Black links to DE variant Schwarz, and vice versa', () => {
    const dePayloadWithTag = {
      shopifyOptions: [{ name: 'Farbe', values: [{ name: 'Schwarz' }] }],
      image_pipeline: { gallery: [{ id: 'img_1', url: 'https://cdn/x.jpg', colour: 'Black' }] },
    };
    assert.ok(swatchUrlForColour('Schwarz', dePayloadWithTag, 'j1'));
    const usPayloadWithTag = {
      shopifyOptions: [{ name: 'Color', values: [{ name: 'Black' }] }],
      image_pipeline: { gallery: [{ id: 'img_1', url: 'https://cdn/x.jpg', colour: 'Schwarz' }] },
    };
    assert.ok(swatchUrlForColour('Black', usPayloadWithTag, 'j1'));
  });

  it('planVariantMedia matches an uploaded Schwarz tag to Black', () => {
    const payload = {
      shopifyOptions: [{ name: 'Color', values: [{ name: 'Black', imageUrl: 'https://cdn.example/O1CNblack.jpg' }] }],
    };
    const plan = planVariantMedia(payload, [{ colour: 'Schwarz', mediaId: 'gid://shopify/MediaImage/1' }]);
    assert.equal(plan[0].mediaId, 'gid://shopify/MediaImage/1');
  });

  it('buildColourToMediaMap keys the translated name and the canonical one', () => {
    const payload = { shopifyOptions: [{ name: 'Color', values: [{ name: 'Black' }] }] };
    const map = buildColourToMediaMap([{ colour: 'Schwarz', mediaId: 'm1' }], {}, payload, 'en');
    assert.equal(map.black, 'm1');
    const map2 = buildColourToMediaMap([{ colour: 'Black', mediaId: 'm2' }], {}, { shopifyOptions: [{ name: 'Farbe', values: [{ name: 'Schwarz' }] }] }, 'de');
    assert.equal(map2.black, 'm2');
  });

  it('translatePayloadOptions records renames so thumbnails stay linked', () => {
    const p = dePayload();
    p.image_pipeline = { variantImages: { Schwarz: 'https://cdn.example/black.jpg' } };
    const r = translatePayloadOptions(p, { lang: 'en', storeRules: US_RULES });
    assert.equal(r.changed, true);
    assert.equal(p._colourRenames.Schwarz, 'Black');
    assert.ok(swatchUrlForColour('Black', p, 'j1'));
    assert.deepEqual(p.shopifyOptions.map((o) => o.name), ['Color', 'SIZE (US)', 'Length']);
    assert.equal(p.variantCombinations[0].label, 'Black / M / Short');
  });

  it('keeps existing renames and cleaned colours in step', () => {
    const p = { shopifyOptions: [{ name: 'Farbe', values: [{ name: 'Schwarz' }] }], _colourRenames: { Foo: 'Bar' }, _cleanedColours: ['Schwarz'] };
    translatePayloadOptions(p, { lang: 'en' });
    assert.equal(p._colourRenames.Foo, 'Bar');
    assert.deepEqual(p._cleanedColours, ['Black']);
  });
});

describe('R93 colour cleanup in the store language', () => {
  it('translates German colours and keeps umlauts intact', () => {
    assert.equal(cleanColourName('Schwarz', { lang: 'en' }), 'Black');
    assert.equal(cleanColourName('grün', { lang: 'de' }), 'Grün');
    assert.equal(cleanColourName('红色', { lang: 'de' }), 'Rot');
    assert.equal(cleanColourName('Black', { lang: 'de' }), 'Schwarz');
  });
});

describe('R93 cross-store feedClone', () => {
  function freshDb() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r93-'));
    const db = openDatabase({ dataDir: dir });
    ensureImportV2Schema(db);
    const stamp = new Date().toISOString();
    for (const [slug, market, lang] of [['adler-house', 'US', 'en'], ['adler-bay', 'DE', 'de']]) {
      db.prepare(`INSERT OR IGNORE INTO stores (slug, name, niche, market, language, currency, currency_symbol, shipping_local, cny_per_currency, duty_pct, vat_pct, created_at, updated_at)
        VALUES (?, ?, '', ?, ?, 'USD', '$', 0, 6.858, 0, 0, ?, ?)`).run(slug, slug, market, lang, stamp, stamp);
      db.prepare('UPDATE stores SET market = ?, language = ? WHERE slug = ?').run(market, lang, slug);
    }
    db.prepare("UPDATE store_rules SET language='en', color_option_label='Color', size_option_label='SIZE (US)' WHERE store_slug='adler-house'").run();
    db.prepare("UPDATE store_rules SET language='de', color_option_label='Farbe', size_option_label='Größe' WHERE store_slug='adler-bay'").run();
    return { db, dir };
  }

  function insertSource(db, store, payload) {
    const stamp = new Date().toISOString();
    db.prepare(`INSERT INTO intake_jobs (id, url, url_key, store_slug, source, stage, group_id, lane, shopify_product_id, payload_json, title, created_at, updated_at)
      VALUES ('ij_src', 'https://shop.example/p', 'k', ?, 'plugin', 'done', 'ig1', 'done', 'sp_1', ?, 'Source', ?, ?)`)
      .run(store, JSON.stringify(payload), stamp, stamp);
  }

  const dePayloadFeed = () => ({
    url: 'https://shop.example/p',
    tags: ['WOMEN'],
    copy: { title: 'Jacke', price: 79.99 },
    shopifyOptions: [
      { name: 'Farbe', values: [{ name: 'Schwarz', value: 'Schwarz', imageUrl: 'https://cdn.example/black.jpg' }, { name: 'Braun', value: 'Braun' }] },
      { name: 'Größe', values: [{ name: 'Einheitsgröße', value: 'Einheitsgröße' }] },
    ],
    variantCombinations: [
      { optionValues: ['Schwarz', 'Einheitsgröße'], skuId: '1' },
      { optionValues: ['Braun', 'Einheitsgröße'], skuId: '2' },
    ],
  });

  it('DE job cloned to a US store gets English labels and values', () => {
    const { db, dir } = freshDb();
    // The source job lives in the German store; the destination is the US store.
    insertSource(db, 'adler-bay', dePayloadFeed());
    const clone = cloneFeedToStore(db, { source_store: 'adler-bay', source_product_id: 'ij_src', dest_store: 'adler-house' });
    const row = db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(clone.jobs[0].id);
    const payload = JSON.parse(row.payload_json);
    assert.deepEqual(payload.shopifyOptions.map((o) => o.name), ['Color', 'SIZE (US)']);
    assert.deepEqual(payload.shopifyOptions[0].values.map((v) => v.name), ['Black', 'Brown']);
    assert.equal(payload.shopifyOptions[0].values[0].imageUrl, 'https://cdn.example/black.jpg');
    assert.deepEqual(payload.shopifyOptions[1].values.map((v) => v.name), ['One Size']);
    assert.equal(payload._colourRenames.Schwarz, 'Black');
    // Source job is untouched.
    const src = JSON.parse(db.prepare("SELECT payload_json FROM intake_jobs WHERE id = 'ij_src'").get().payload_json);
    assert.equal(src.shopifyOptions[0].name, 'Farbe');
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
  });

  it('US job cloned to a DE store gets German labels and values', () => {
    const { db, dir } = freshDb();
    insertSource(db, 'adler-house', {
      url: 'https://shop.example/p',
      tags: ['WOMEN'],
      copy: { title: 'Jacket', price: 79.99 },
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Black', value: 'Black', imageUrl: 'https://cdn.example/black.jpg' }] },
        { name: 'Size', values: [{ name: 'One Size', value: 'One Size' }] },
      ],
      variantCombinations: [{ optionValues: ['Black', 'One Size'], skuId: '1' }],
    });
    const clone = cloneFeedToStore(db, { source_store: 'adler-house', source_product_id: 'ij_src', dest_store: 'adler-bay' });
    const payload = JSON.parse(db.prepare('SELECT payload_json FROM intake_jobs WHERE id = ?').get(clone.jobs[0].id).payload_json);
    assert.deepEqual(payload.shopifyOptions.map((o) => o.name), ['Farbe', 'Größe']);
    assert.equal(payload.shopifyOptions[0].values[0].name, 'Schwarz');
    assert.equal(payload.shopifyOptions[0].values[0].imageUrl, 'https://cdn.example/black.jpg');
    assert.equal(payload.shopifyOptions[1].values[0].name, 'Einheitsgröße');
    assert.equal(payload._colourRenames.Black, 'Schwarz');
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
  });
});

describe('R93 AI fallback (mocked model)', () => {
  const reply = (obj) => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });

  it('translates a non-dictionary value through the injected model', async () => {
    const p = { shopifyOptions: [{ name: 'Farbe', values: [{ name: 'Schieferblau' }] }], variantCombinations: [{ optionValues: ['Schieferblau'] }] };
    const first = translatePayloadOptions(p, { lang: 'en' });
    assert.deepEqual(first.unresolvedValues, ['Schieferblau']);
    let calls = 0;
    const ai = await translateUnresolvedOptions({
      values: first.unresolvedValues, targetLang: 'en',
      callModel: async ({ systemText }) => { calls += 1; assert.match(systemText, /English/); return reply({ labels: {}, values: { Schieferblau: 'Slate Blue' } }); },
    });
    assert.equal(calls, 1);
    translatePayloadOptions(p, { lang: 'en', aiTranslations: ai });
    assert.equal(p.shopifyOptions[0].values[0].name, 'Slate Blue');
    assert.equal(p.variantCombinations[0].optionValues[0], 'Slate Blue');
  });

  it('falls back cleanly when the model throws or answers garbage', async () => {
    assert.equal(await translateUnresolvedOptions({ values: ['Schieferblau'], callModel: async () => { throw new Error('boom'); } }), null);
    assert.equal(await translateUnresolvedOptions({ values: ['Schieferblau'], callModel: async () => ({ candidates: [{ content: { parts: [{ text: 'nope' }] } }] }) }), null);
    const p = { shopifyOptions: [{ name: 'Farbe', values: [{ name: 'Schieferblau' }] }] };
    translatePayloadOptions(p, { lang: 'en', aiTranslations: null });
    assert.equal(p.shopifyOptions[0].values[0].name, 'Schieferblau');
  });

  it('asks for nothing when there is nothing unresolved', async () => {
    let calls = 0;
    const out = await translateUnresolvedOptions({ callModel: async () => { calls += 1; return reply({}); } });
    assert.equal(out, null);
    assert.equal(calls, 0);
  });
});

describe('R93 canonicalEnVariant', () => {
  it('bridges languages', () => {
    assert.equal(canonicalEnVariant('Schwarz'), canonicalEnVariant('Black'));
    assert.equal(canonicalEnVariant('Dunkelgrün'), canonicalEnVariant('Dark Green'));
    assert.equal(canonicalEnVariant('Grau'), 'gray');
  });
});
