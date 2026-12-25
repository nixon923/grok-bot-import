/**
 * Colour naming rules (charcoal → Dark Grey, camel → Khaki, military green → Green)
 * and two supplier colours that translate to one name staying two colours.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { translateVariant, disambiguateColourValues, translatePayloadOptions } from '../server/importv2/locale.js';
import { englishizeListing } from '../server/importv2/listingText.js';
import { cleanColourOptions } from '../server/importv2/variantCleanup.js';
import { removeOptionValue } from '../server/importv2/variantEdit.js';
import { collectCandidates, deriveColourOptions } from '../server/importv2/imagePipeline2.js';

function payloadFor(colours, sizes = ['S', 'M']) {
  return {
    shopifyOptions: [
      { name: '颜色', values: colours.map((c, i) => ({ name: c, value: c, imageUrl: `https://img.example/${i}.jpg` })) },
      { name: '尺码', values: sizes.map((s) => ({ name: s, value: s })) },
    ],
    variantCombinations: colours.flatMap((c, i) => sizes.map((s, j) => ({
      optionValues: [c, s], label: `${c} / ${s}`, skuId: `sku-${i}-${j}`, price: 50,
    }))),
  };
}

describe('colour naming rules', () => {
  it('charcoal → Dark Grey, camel → Khaki, military green → Green (English stores)', () => {
    for (const lang of ['en', 'en-GB']) {
      assert.equal(translateVariant('Charcoal', lang), 'Dark Grey');
      assert.equal(translateVariant('charcoal grey', lang), 'Dark Grey');
      assert.equal(translateVariant('Dark Gray', lang), 'Dark Grey');
      assert.equal(translateVariant('深灰', lang), 'Dark Grey');
      assert.equal(translateVariant('Camel', lang), 'Khaki');
      assert.equal(translateVariant('驼色', lang), 'Khaki');
      assert.equal(translateVariant('Military Green', lang), 'Green');
      assert.equal(translateVariant('Army Green', lang), 'Green');
      assert.equal(translateVariant('军绿', lang), 'Green');
    }
  });

  it('other store languages follow the same rule', () => {
    assert.equal(translateVariant('深灰', 'de'), 'Dunkelgrau');
    assert.equal(translateVariant('Camel', 'de'), 'Khaki');
    assert.equal(translateVariant('军绿', 'de'), 'Grün');
  });

  it('cleanup renames Camel alone, but keeps Camel next to an existing Khaki', () => {
    assert.deepEqual(cleanColourOptions(['Camel', 'Black']).cleaned, ['Khaki', 'Black']);
    assert.deepEqual(cleanColourOptions(['Charcoal']).cleaned, ['Dark Grey']);
    assert.deepEqual(cleanColourOptions(['Military Green']).cleaned, ['Green']);
    const both = cleanColourOptions(['Camel', 'Khaki']);
    assert.deepEqual(both.cleaned, ['Camel', 'Khaki']);
  });
});

describe('two supplier colours with one translated name', () => {
  it('the second becomes "<name> 2" in values and in its own rows only', () => {
    const p = payloadFor(['军绿', '绿色', '黑色']);
    const renames = disambiguateColourValues(p, 'en');
    assert.deepEqual(renames, [{ from: '绿色', to: 'Green 2' }]);
    englishizeListing(p, 'en');
    assert.deepEqual(p.shopifyOptions[0].values.map((v) => v.name), ['Green', 'Green 2', 'Black']);
    assert.deepEqual(p.variantCombinations.map((c) => c.label), [
      'Green / S', 'Green / M', 'Green 2 / S', 'Green 2 / M', 'Black / S', 'Black / M',
    ]);
    // SKU ids and the supplier photo stay with the right colour
    assert.equal(p.variantCombinations[2].skuId, 'sku-1-0');
    assert.equal(p.shopifyOptions[0].values[1].imageUrl, 'https://img.example/1.jpg');
  });

  it('a value that already is its own name keeps it; the translated one moves', () => {
    const p = payloadFor(['绿色', 'Green']);
    englishizeListing(p, 'en');
    assert.deepEqual(p.shopifyOptions[0].values.map((v) => v.name), ['Green 2', 'Green']);
  });

  it('is stable when the payload is translated again (retry, other store)', () => {
    const p = payloadFor(['军绿', '绿色']);
    englishizeListing(p, 'en');
    englishizeListing(p, 'en');
    translatePayloadOptions(p, { lang: 'en' });
    assert.deepEqual(p.shopifyOptions[0].values.map((v) => v.name), ['Green', 'Green 2']);
  });

  it('German store gets Grün and Grün 2', () => {
    const p = payloadFor(['军绿', '绿色']);
    englishizeListing(p, 'de');
    translatePayloadOptions(p, { lang: 'de' });
    assert.deepEqual(p.shopifyOptions[0].values.map((v) => v.name), ['Grün', 'Grün 2']);
  });

  it('deleting one colour in review keeps the other', () => {
    const p = payloadFor(['军绿', '绿色', '黑色']);
    englishizeListing(p, 'en');
    const r = removeOptionValue(p, { option: 'colour', value: 'Green 2' });
    assert.equal(r.removed, 2);
    assert.deepEqual(p.variantCombinations.map((c) => c.label), ['Green / S', 'Green / M', 'Black / S', 'Black / M']);
  });

  it('each colour keeps its own supplier thumbnail for the image step', () => {
    const p = payloadFor(['军绿', '绿色']);
    englishizeListing(p, 'en');
    const sku = collectCandidates(p).filter((c) => c.source === 'sku');
    assert.deepEqual(sku.map((c) => c.colourKey), ['Green', 'Green 2']);
    assert.deepEqual(deriveColourOptions(p), ['Green', 'Green 2']);
  });

  it('leaves identical supplier names and unmatched rows alone', () => {
    const same = payloadFor(['Green', 'Green']);
    assert.deepEqual(disambiguateColourValues(same, 'en'), []);
    const p = payloadFor(['军绿', '绿色']);
    p.variantCombinations = p.variantCombinations.map((c) => ({ ...c, optionValues: ['x', c.optionValues[1]] }));
    assert.deepEqual(disambiguateColourValues(p, 'en'), []);
  });

  it('different colours are untouched', () => {
    const p = payloadFor(['黑色', '白色', '深灰']);
    assert.deepEqual(disambiguateColourValues(p, 'en'), []);
  });
});
