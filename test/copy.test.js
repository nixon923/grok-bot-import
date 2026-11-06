import assert from 'node:assert/strict';
import test from 'node:test';
import { ADLER_CONTEXTS } from '../server/brandProfiles.js';
import { applyMarketLanguage, buildCopyPrompt, listingToCopy, pickBrandName, seoSimpleTitle, stubCopy } from '../server/copy.js';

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

test('jobs fill the owner listing and SEO prompts', () => {
  const bundle = buildCopyPrompt({
    candidate: {
      keyword_title: "Women's Wool Blend Crewneck Sweater",
      variant_map: { Size: ['S', 'M'] },
      notes: 'soft knit',
      category: '',
    },
    brand: {
      names: ['LAca'],
      contexts: ADLER_CONTEXTS,
      category: 'Apparel',
      description_tone: '',
      seo_pattern: '{title} | {brand}',
    },
    store: house,
    pricing: { currency: 'USD', retail: 48, landed: 22 },
  });
  assert.match(bundle.listing.system, /You write complete product listings/);
  assert.match(bundle.listing.system, /shoppers 55\+ in US/);
  assert.doesNotMatch(bundle.listing.system, /\{\{TARGET_MARKET\}\}/);
  assert.doesNotMatch(bundle.listing.user, /\{\{BRAND_NAME\}\}/);
  assert.match(bundle.listing.user, /Penelope/);
  assert.match(bundle.listing.user, /Wool Blend Crewneck Sweater/);
  assert.match(bundle.seo.system, /ONLY job is seo_title/);
  assert.match(bundle.seo.user, /Adler House/);
  assert.equal(bundle.contextKey, 'women:tops:All:All');
  assert.ok(['LAca', 'Penelope', 'AvAcra', 'Luciel', 'Rosella', 'Odessa'].includes(bundle.brandName));
});

test('category context picks shoes and mens names', () => {
  const shoes = stubCopy({
    candidate: { keyword_title: "Women's Leather Loafers", variant_map: {}, category: '' },
    brand: { ...brand, contexts: ADLER_CONTEXTS },
    store: house,
  });
  assert.equal(shoes.brand_name, 'A%lise');
  assert.equal(shoes.brand_context, 'women:shoes:All:All');
  const shirt = stubCopy({
    candidate: { keyword_title: "Men's Cotton Oxford Shirt", variant_map: {}, category: '' },
    brand: { ...brand, contexts: ADLER_CONTEXTS },
    store: house,
  });
  assert.equal(shirt.brand_name, 'Blake Holloway');
  assert.equal(shirt.brand_context, 'men:tops:All:All');
});

test('listing JSON and simple SEO JSON become one copy payload', () => {
  const copy = listingToCopy({
    product_titles: ['Penelope Soft Crew Knit'],
    descriptions: [{ label: 'Witty', description: 'Warmth that still turns heads.\n\nSoft knit for [BRAND].', bullets: ['Soft crew knit', 'All day wear'] }],
    seo_titles: ['Women\'s Soft Crew Knit Sweater, Relaxed Fit, Cozy Layer'],
    seo_best_index: 0,
  }, { category: 'Apparel', brandName: 'Penelope' });
  assert.equal(copy.chosen_title, 'Penelope Soft Crew Knit');
  assert.match(copy.description_html, /Penelope/);
  assert.match(copy.description_html, /<li>Soft crew knit<\/li>/);
  assert.match(copy.seo_title, /Crew Knit/);
  const seo = seoSimpleTitle({
    recommended_candidate_id: 'b',
    candidates: [
      { id: 'a', seo_title: 'Short title' },
      { id: 'b', seo_title: "Women's Wool Blend Crewneck Sweater, Soft Knit, Everyday Layer" },
    ],
  });
  assert.match(seo, /Everyday Layer/);
});

test('UK vocabulary replacement is stable on a second pass', () => {
  const once = applyMarketLanguage("Women's Wool Blend Crewneck Sweater", 'UK');
  const twice = applyMarketLanguage(once, 'UK');
  assert.equal(twice, once);
  assert.match(once, /jumper/i);
  assert.doesNotMatch(once, /sweater/i);
});
