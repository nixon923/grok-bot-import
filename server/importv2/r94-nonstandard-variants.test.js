/**
 * R94 — non-standard variant options (Model, Style, Finish...) push to Shopify as shown.
 * Deterministic, no network.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { _test as pushTest } from './shopifyPush.js';
import { reconcileOptionsFromVariants, splitVariantLabel, inferOptionName } from './variantOptions.js';
import { addOptionValue, removeOptionValue, renameOptionValue, applyVariantDraft } from './variantEdit.js';
import { englishizeListing } from './listingText.js';
import { variantMapFromScraped } from '../intake/normalize.js';

const { buildProductSetInput, buildColourToMediaMap } = pushTest;
const STORE = { cny_per_currency: 7.1, market: 'US', currency: 'USD', shipping_local: 0, duty_pct: 0, vat_pct: 0, _lang: 'en' };
const COLOURS = ['Black', 'Khaki', 'Blue', 'Green', 'Brown'];
const MODELS = ['IPHONE 15 PRO MAX', 'IPHONE 15 PRO', 'IPHONE 16', 'IPHONE 15', 'IPHONE 18', 'IPHONE 17', 'Samsung a17 / A18'];

function build(payload) {
  return buildProductSetInput(payload, {}, { title: 'Case', price: 29.99 }, 'o1', 'Colour', 'Size', STORE);
}
function tuples(variantInputs) {
  return variantInputs.map((v) => v.optionValues.map((o) => o.name).join(' | '));
}
function phoneCase({ withModelOption = true, labelOnly = false } = {}) {
  const shopifyOptions = [{ name: 'Colour', values: COLOURS.map((c) => ({ name: c, value: c, imageUrl: `https://cdn.example/${c}.jpg` })) }];
  if (withModelOption) shopifyOptions.push({ name: 'Model', values: MODELS.map((m) => ({ name: m, value: m })) });
  const variantCombinations = [];
  let n = 0;
  for (const c of COLOURS) for (const m of MODELS) {
    n += 1;
    variantCombinations.push({ ...(labelOnly ? {} : { optionValues: [c, m] }), label: `${c} / ${m}`, skuId: `s${n}`, price: 10 });
  }
  return { tags: ['PHONE CASE'], shopifyOptions, variantCombinations };
}

describe('R94 phone case push', () => {
  it('Colour + Model: 35 unique variants, slash value intact', () => {
    const { input, variantInputs } = build(phoneCase());
    assert.deepEqual(input.productOptions.map((o) => o.name), ['Colour', 'Model']);
    assert.equal(variantInputs.length, 35);
    assert.equal(new Set(tuples(variantInputs)).size, 35);
    assert.ok(input.productOptions[1].values.some((v) => v.name === 'Samsung a17 / A18'));
    assert.equal(input.productOptions[1].values.length, 7);
  });

  it('retry of a broken job rebuilds the Model option', () => {
    const p = {
      tags: [],
      shopifyOptions: [{ name: 'Colour', values: [{ name: 'Black' }, { name: 'Blue' }] }, { name: 'Option 2', values: [] }],
      variantCombinations: [
        { optionValues: ['Black', 'IPHONE 15 PRO MAX'], label: 'Black / IPHONE 15 PRO MAX', skuId: '1' },
        { optionValues: ['Black', 'IPHONE 16'], label: 'Black / IPHONE 16', skuId: '2' },
        { optionValues: ['Blue', 'Samsung a17 / A18'], label: 'Blue / Samsung a17 / A18', skuId: '3' },
        { optionValues: ['Blue'], label: 'Blue / IPHONE 16', skuId: '4' },
      ],
    };
    const { input, variantInputs } = build(p);
    assert.deepEqual(input.productOptions.map((o) => o.name), ['Colour', 'Model']);
    assert.equal(variantInputs.length, 4);
    assert.equal(new Set(tuples(variantInputs)).size, 4);
    assert.ok(tuples(variantInputs).includes('Blue | Samsung a17 / A18'));
  });

  it('retry with Model option missing entirely and label-only combos', () => {
    const { input, variantInputs } = build(phoneCase({ withModelOption: false, labelOnly: true }));
    assert.deepEqual(input.productOptions.map((o) => o.name), ['Colour', 'Model']);
    assert.equal(variantInputs.length, 35);
    assert.equal(new Set(tuples(variantInputs)).size, 35);
  });
});

describe('R94 label splitting', () => {
  it('keeps slash inside the second value', () => {
    assert.deepEqual(splitVariantLabel('Blue / Samsung a17 / A18', { knownFirstValues: ['Blue', 'Black'] }), ['Blue', 'Samsung a17 / A18']);
    assert.deepEqual(splitVariantLabel('Blue / Samsung a17 / A18', { expectedCount: 2 }), ['Blue', 'Samsung a17 / A18']);
    assert.deepEqual(splitVariantLabel('Black / iPhone 15 / 15 Pro', { expectedCount: 2 }), ['Black', 'iPhone 15 / 15 Pro']);
  });
  it('reconcile never makes a 3rd option from it', () => {
    const { options, rows } = reconcileOptionsFromVariants({
      shopifyOptions: [{ name: 'Colour', values: [{ name: 'Blue' }] }],
      variantCombinations: [{ label: 'Blue / Samsung a17 / A18' }],
    });
    assert.equal(options.length, 2);
    assert.deepEqual(rows[0].optionValues, ['Blue', 'Samsung a17 / A18']);
    assert.equal(options[1].name, 'Model');
  });
  it('intake keeps the slash', () => {
    const map = variantMapFromScraped({ variants: [{ name: 'Blue / Samsung a17 / A18' }] });
    assert.deepEqual(map.Size, ['Samsung a17 / A18']);
  });
  it('infers names', () => {
    assert.equal(inferOptionName(['IPHONE 16'], 1), 'Model');
    assert.equal(inferOptionName(['S', 'M'], 1), 'Size');
    assert.equal(inferOptionName(['x'], 1), 'Option 2');
    assert.equal(inferOptionName(['x'], 1, '型号'), 'Model');
  });
});

describe('R94 three non-standard options', () => {
  it('Color + Model + Finish', () => {
    const combos = [];
    for (const c of ['Black', 'Blue']) for (const m of ['IPHONE 15', 'IPHONE 16']) for (const f of ['Matte', 'Gloss']) {
      combos.push({ optionValues: [c, m, f], label: `${c} / ${m} / ${f}`, skuId: `${c}${m}${f}` });
    }
    combos.push({ ...combos[0], skuId: 'dupe' });
    const p = {
      tags: [],
      shopifyOptions: [
        { name: 'Color', values: [{ name: 'Black' }, { name: 'Blue' }] },
        { name: 'Model', values: [{ name: 'IPHONE 15' }, { name: 'IPHONE 16' }] },
        { name: 'Finish', values: [{ name: 'Matte' }, { name: 'Gloss' }] },
      ],
      variantCombinations: combos,
    };
    const { input, variantInputs } = build(p);
    assert.deepEqual(input.productOptions.map((o) => o.name), ['Colour', 'Model', 'Finish']);
    assert.equal(variantInputs.length, 8);
    assert.ok(variantInputs.every((v) => v.optionValues.length === 3));
  });
});

describe('R94 guards', () => {
  it('no clothing shift-down on a Model option', () => {
    const p = { ...phoneCase(), tags: ['CLOTHING', 'DRESS'], sizeShiftDown1: true };
    const { input } = build(p);
    const models = input.productOptions.find((o) => o.name === 'Model').values.map((v) => v.name);
    assert.deepEqual(models.sort(), [...MODELS].sort());
  });
});

describe('R94 variantEdit on Model', () => {
  it('repairs a payload missing Model, then add / rename / remove', () => {
    const p = phoneCase({ withModelOption: false });
    assert.equal(removeOptionValue(p, { option: 'Model', value: 'IPHONE 18' }).ok, true);
    assert.equal(p.shopifyOptions.length, 2);
    assert.equal(p.shopifyOptions[1].values.length, 6);
    assert.equal(p.variantCombinations.length, 30);
    assert.equal(renameOptionValue(p, { option: 'Model', from: 'IPHONE 16', to: 'IPHONE 16 PLUS' }).ok, true);
    assert.ok(p.variantCombinations.some((c) => c.label === 'Black / IPHONE 16 PLUS'));
    const added = addOptionValue(p, { option: 'Model', name: 'Pixel 9' });
    assert.equal(added.ok, true);
    assert.equal(added.added, 5);
    assert.ok(p.variants.every((v) => v.optionValues.length === 2));
    assert.ok(p.variants.some((v) => v.optionValues[1] === 'Pixel 9'));
    assert.equal(applyVariantDraft(p, {}).ok, true);
    assert.ok(p.variants.every((v) => v.optionValues.length === 2));
  });
});

describe('R94 colour image linking', () => {
  it('colour map still keys every colour when axis 2 is Model', () => {
    const p = phoneCase();
    const map = buildColourToMediaMap([{ colour: 'Black', mediaId: 'm1' }, { colour: 'Blue', mediaId: 'm2' }], {}, p, 'en');
    assert.equal(map.black, 'm1');
    assert.equal(map.blue, 'm2');
    const { variantInputs } = build(p);
    assert.equal(variantInputs.filter((v) => v.optionValues[0].name === 'Black').length, 7);
  });
});

describe('R94 CJK option names', () => {
  it('translates 型号 and keeps Latin model values', () => {
    const p = {
      shopifyOptions: [
        { name: '颜色', values: [{ name: 'Black' }] },
        { name: '型号', values: [{ name: 'IPHONE 15 PRO MAX' }] },
      ],
      variantCombinations: [{ optionValues: ['Black', 'IPHONE 15 PRO MAX'], label: 'Black / IPHONE 15 PRO MAX' }],
    };
    englishizeListing(p, 'en');
    assert.deepEqual(p.shopifyOptions.map((o) => o.name), ['Color', 'Model']);
    assert.equal(p.variantCombinations.length, 1);
  });
});
