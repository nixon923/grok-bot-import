import assert from 'node:assert/strict';
import test from 'node:test';
import { applyMarketLanguage, pickBrandName, stubCopy } from '../server/copy.js';

const bay = {
  slug: 'adler-bay',
  name: 'Adler Bay',
  market: 'UK',
  language: 'en-GB',
  currency: 'GBP',
  niche: 'Fashion, with some home',
};

const house = {
  slug: 'adler-house',
  name: 'Adler House',
  market: 'US',
  language: 'en',
  currency: 'USD',
  niche: 'Fashion, with some home',
};

const brand = {
  names: ['Adler Bay', 'Adler Bay Studio'],
  title_rules: 'Lead with the product.',
  description_tone: 'Calm and specific.',
  seo_pattern: '{title} | {brand}',
  category: 'Apparel',
  aspect_ratio: '1:1',
  variant_sort: '',
};

test('UK template says jumper and colour, not sweater', () => {
  const copy = stubCopy({
    candidate: {
      keyword_title: "Women's Wool Blend Crewneck Sweater",
      variant_map: { Color: ['Black', 'Gray'], Size: ['XS', 'S', 'M'] },
      size_chart_url: '',
      category: '',
    },
    brand,
    store: bay,
  });
  assert.equal(copy.chosen_title, "Women's Wool Blend Crewneck Jumper");
  assert.doesNotMatch(copy.chosen_title, /sweater/i);
  assert.match(copy.description_html, /Colour: Black, Grey/);
  assert.match(copy.description_html, /Size: XS, S, M/);
  const name = pickBrandName(brand.names, "Women's Wool Blend Crewneck Sweater");
  assert.equal(copy.seo_title, `Women's Wool Blend Crewneck Jumper | ${name}`);
  assert.equal(copy.source, 'stub');
});

test('US template keeps sweater language', () => {
  const copy = stubCopy({
    candidate: {
      keyword_title: "Women's Fleeced Hooded Cinched Waterproof Winter Jacket",
      variant_map: { Color: ['Black', 'Gray'] },
      category: '',
    },
    brand: { ...brand, names: ['Adler House', 'House of Adler'], description_tone: 'Warm and precise.' },
    store: house,
  });
  assert.match(copy.chosen_title, /Winter Jacket/);
  assert.doesNotMatch(copy.chosen_title, /jumper/i);
  assert.match(copy.description_html, /Color: Black, Gray/);
});

test('German template uses the long phrase', () => {
  const copy = stubCopy({
    candidate: {
      keyword_title: "Women's Wool Blend Crewneck Sweater",
      variant_map: {},
      category: '',
    },
    brand: { ...brand, names: ['Adler Nord'], description_tone: 'Ruhig.' },
    store: { ...bay, market: 'DE', language: 'de', name: 'Adler Nord' },
  });
  assert.equal(copy.chosen_title, 'Damen-Pullover aus Wollmix mit Rundhals');
  assert.match(copy.description_html, /Ruhig/);
});

test('UK vocabulary replacement is stable on a second pass', () => {
  const once = applyMarketLanguage("Women's Wool Blend Crewneck Sweater", 'UK');
  const twice = applyMarketLanguage(once, 'UK');
  assert.equal(twice, once);
  assert.match(once, /jumper/i);
  assert.doesNotMatch(once, /sweater/i);
});
