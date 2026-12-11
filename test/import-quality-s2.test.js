/**
 * Import Quality S2 tests (round 2 — updated for spec-accurate shoe chart).
 * §8  — YunExpress freight, landedFromSupplier, quoteFromCogsV2
 * §4a — Shoe size expansion: 2 half-sizes per EU, 48-variant loafer, UK/US
 * §4b — Clothing size chart HTML, shiftSizeDown (DOWN not up), applyShiftDown
 * §5  — Collection matching: possessive strip, synonyms, GMC always-on
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';

import { yunexpressCny, landedFromSupplier, detectShippingRoute, FX_DEFAULT, PLATFORM_RMB, VALUE_ADDED_RMB } from '../server/charmPricing.js';
import { quoteFromCogsV2 } from '../server/pricing.js';
import {
  SHOE_SIZE_CHART_WOMEN,
  SHOE_SIZE_CHART_MEN,
  detectShoeListing,
  parseCnSize,
  expandShoeVariants,
  expandShoeVariantsToUs,
  tryExpandShoeVariants,
} from '../server/importv2/shoeSizes.js';
import {
  WOMEN_SHOE_SIZE_CHART_HTML,
  MEN_SHOE_SIZE_CHART_HTML,
} from '../server/importv2/shoeSizeChartHtml.js';
import {
  isClothingProduct,
  shiftSizeDown,
  shiftSizeUp,
  applyShiftDown,
  sizeChartToHtml,
  sanitizeSizeChartHtml,
  GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT,
} from '../server/importv2/sizeChart.js';
import {
  addProductToCollections,
  clearCollectionCache,
} from '../server/importv2/shopifyCollections.js';

// ── §8 Freight & pricing ───────────────────────────────────────────────────────

describe('§8 yunexpressCny', () => {
  test('1200g US air_cargo = 154.90 CNY', () => {
    const freight = yunexpressCny(1200, 'US', 'air_cargo', {});
    assert.ok(Math.abs(freight - 154.90) < 0.01, `got ${freight}`);
  });

  test('400g US air_cargo = 75.59', () => {
    const f = yunexpressCny(400, 'US', 'air_cargo', {});
    assert.ok(Math.abs(f - 75.59) < 0.01, `got ${f}`);
  });

  test('400g US clothing = 62.15', () => {
    // 73.5 * 0.4 + 32.75 = 29.4 + 32.75 = 62.15
    const f = yunexpressCny(400, 'US', 'clothing', {});
    assert.ok(Math.abs(f - 62.15) < 0.01, `got ${f}`);
  });

  test('500g UK air_cargo ≤1000g tier', () => {
    const f = yunexpressCny(500, 'UK', 'air_cargo', {});
    assert.ok(Math.abs(f - 48.325) < 0.01, `got ${f}`);
  });

  test('200g UK clothing ≤300g tier', () => {
    const f = yunexpressCny(200, 'UK', 'clothing', {});
    assert.ok(Math.abs(f - 34.78) < 0.01, `got ${f}`);
  });

  test('400g DE clothing >300g tier', () => {
    const f = yunexpressCny(400, 'DE', 'clothing', {});
    assert.ok(Math.abs(f - 52.42) < 0.01, `got ${f}`);
  });
});

describe('UK (GB) YunExpress weight quotes', () => {
  // ¥ quotes, tolerance 0.05. clothing / air_cargo. No volume assertions.
  const cases = [
    [200, 34.78, 34.99],
    [400, 43.60, 44.02],
    [600, 52.00, 52.63],
    [800, 60.40, 61.24],
    [1000, 68.80, 69.85],
    [1500, 92.95, 94.53],
    [2000, 115.00, 117.10],
  ];
  for (const [grams, clothing, airCargo] of cases) {
    test(`${grams}g clothing = ${clothing}`, () => {
      const f = yunexpressCny(grams, 'UK', 'clothing', {});
      assert.ok(Math.abs(f - clothing) < 0.05, `got ${f}`);
    });
    test(`${grams}g air_cargo = ${airCargo}`, () => {
      const f = yunexpressCny(grams, 'UK', 'air_cargo', {});
      assert.ok(Math.abs(f - airCargo) < 0.05, `got ${f}`);
    });
  }
});

describe('§8 landedFromSupplier (loafer fixture)', () => {
  const store = { market: 'US' };
  const extras = { weightG: 1200, isFreeShipping: true, route: 'air_cargo' };

  test('totalRMB = 276.90', () => {
    const freight = yunexpressCny(1200, 'US', 'air_cargo', {});
    const totalRmb = 115 + 0 + freight + PLATFORM_RMB + VALUE_ADDED_RMB;
    assert.ok(Math.abs(totalRmb - 276.90) < 0.01, `got ${totalRmb}`);
  });

  test('landed USD = $42.61', () => {
    const landed = landedFromSupplier(115, store, extras);
    assert.ok(Math.abs(landed - 42.61) < 0.01, `got ${landed}`);
  });

  test('always uses FX_DEFAULT=6.858, not store.cny_per_currency', () => {
    const storeWithFx = { market: 'US', cny_per_currency: 7.5 };
    assert.equal(landedFromSupplier(115, store, extras), landedFromSupplier(115, storeWithFx, extras));
  });
});

describe('§8 quoteFromCogsV2', () => {
  const store = { market: 'US' };

  test('$41.89 landed → price near 34% COGS, ends in .99', () => {
    const q = quoteFromCogsV2(41.89, store);
    // 41.89 / 0.34 = 123.2 → charmPrice → 123.99
    assert.equal(q.price, 123.99);
    assert.ok(q.actual_cogs_pct > 33 && q.actual_cogs_pct < 35, `cogs_pct=${q.actual_cogs_pct}`);
  });

  test('floor: landed < $12 → $29.99', () => {
    assert.equal(quoteFromCogsV2(10, store).price, 29.99);
  });

  test('respects explicit store cogs_target_pct', () => {
    const q = quoteFromCogsV2(41.89, { market: 'US', cogs_target_pct: 50 });
    // 41.89 / 0.5 = 83.78 → charmPrice → 83.99
    assert.equal(q.price, 83.99);
  });

  test('defaults to 34% not derived marginPct (45%)', () => {
    const q = quoteFromCogsV2(34, store);
    // 34 / 0.34 = 100 → charmPrice → 100.99
    assert.equal(q.price, 100.99);
  });
});

describe('§8 detectShippingRoute', () => {
  test('CLOTHING tag → clothing', () => assert.equal(detectShippingRoute(['WOMEN', 'CLOTHING']), 'clothing'));
  test('SHOES tag → air_cargo', () => assert.equal(detectShippingRoute(['WOMEN', 'SHOES']), 'air_cargo'));
  test('no tags → air_cargo', () => assert.equal(detectShippingRoute([]), 'air_cargo'));
});

// ── §4a Shoe sizes (spec-accurate: 2 half-sizes per EU) ───────────────────────

describe('§4a SHOE_SIZE_CHART constants', () => {
  test('Women EU35 → [4, 4.5]', () => assert.deepEqual(SHOE_SIZE_CHART_WOMEN[35], [4, 4.5]));
  test('Women EU40 → [9, 9.5]', () => assert.deepEqual(SHOE_SIZE_CHART_WOMEN[40], [9, 9.5]));
  test('Women EU43 → [12, 12.5]', () => assert.deepEqual(SHOE_SIZE_CHART_WOMEN[43], [12, 12.5]));
  test('Men EU40 → [6, 6.5]', () => assert.deepEqual(SHOE_SIZE_CHART_MEN[40], [6, 6.5]));
  test('Men EU48 → [14] (single)', () => assert.deepEqual(SHOE_SIZE_CHART_MEN[48], [14]));
});

describe('§4a detectShoeListing', () => {
  test('SHOES tag', () => assert.equal(detectShoeListing(['WOMEN', 'SHOES']), true));
  test('LOAFERS tag', () => assert.equal(detectShoeListing(['LOAFERS']), true));
  test('CLOTHING is not shoes', () => assert.equal(detectShoeListing(['CLOTHING', 'TOPS']), false));
  test('empty → false', () => assert.equal(detectShoeListing([]), false));
});

describe('§4a parseCnSize', () => {
  test('"36" → 36', () => assert.equal(parseCnSize('36'), 36));
  test('"EU37" → 37', () => assert.equal(parseCnSize('EU37'), 37));
  test('"38码" → 38', () => assert.equal(parseCnSize('38码'), 38));
  test('"38.5" → 38.5', () => assert.equal(parseCnSize('38.5'), 38.5));
  test('"CN39" → 39', () => assert.equal(parseCnSize('CN39'), 39));
  test('"35 yards" → 35 (1688 machine translation)', () => assert.equal(parseCnSize('35 yards'), 35));
  test('"XL" → null', () => assert.equal(parseCnSize('XL'), null));
  test('"15" → null (out of range)', () => assert.equal(parseCnSize('15'), null));
});

describe('§4a expandShoeVariants — loafer adler-house (US, 48 variants)', () => {
  // 4 colours × 6 EU sizes × 2 half-sizes = 48
  const colours = ['Glossy Black', 'Matte Black', 'Glossy Black Fleece-Lined', 'Matte Black Fleece-Lined'];
  const euSizes = ['35', '36', '37', '38', '39', '40'];
  const variants = [];
  for (const color of colours) {
    for (const size of euSizes) {
      variants.push({ color, size, sku_id: `sku-${color.replace(/\s/g,'-')}-${size}`, costCny: 115, weightG: 1200, imageUrl: '' });
    }
  }

  test('US market: 48 variants', () => {
    const result = expandShoeVariants(variants, 'US', 'women', 'offer123');
    assert.equal(result.length, 48, `got ${result.length}`);
  });

  test('US sizes range 4–9.5', () => {
    const result = expandShoeVariants(variants, 'US', 'women', 'offer123');
    const sizes = [...new Set(result.map((v) => v.size))].map(Number).sort((a, b) => a - b);
    assert.equal(sizes[0], 4);
    assert.equal(sizes[sizes.length - 1], 9.5);
    assert.equal(sizes.length, 12); // 4,4.5,5,5.5,6,6.5,7,7.5,8,8.5,9,9.5
  });

  test('UK (adler-bay): sizes 2–7.5', () => {
    const result = expandShoeVariants(variants, 'UK', 'women', 'offer123');
    assert.equal(result.length, 48);
    const sizes = [...new Set(result.map((v) => v.size))].map(Number).sort((a, b) => a - b);
    assert.equal(sizes[0], 2);
    assert.equal(sizes[sizes.length - 1], 7.5);
  });

  test('plain labels — no "US" or "UK" suffix in value', () => {
    const result = expandShoeVariants(variants, 'US', 'women', 'offer123');
    assert.ok(result.every((v) => !v.size.includes('US') && !v.size.includes('UK')));
  });

  test('SKU includes market+size suffix', () => {
    const result = expandShoeVariants(variants, 'US', 'women', 'offer123');
    assert.ok(result.every((v) => v.sku_id.includes('US')));
  });

  test('sorted: colour then numeric size', () => {
    const result = expandShoeVariants(variants, 'US', 'women', 'offer123');
    // All Glossy Black come before Matte Black
    const gb = result.filter((v) => v.color === 'Glossy Black');
    const mb = result.filter((v) => v.color === 'Matte Black');
    assert.ok(result.indexOf(gb[0]) < result.indexOf(mb[0]));
    // Within a colour, sizes are sorted
    const gbSizes = gb.map((v) => Number(v.size));
    assert.deepEqual(gbSizes, [...gbSizes].sort((a, b) => a - b));
  });

  test('no duplicates', () => {
    const result = expandShoeVariants(variants, 'US', 'women', 'offer123');
    const keys = result.map((v) => `${v.color}|${v.size}`);
    assert.equal(new Set(keys).size, keys.length);
  });
});

describe('§4a expandShoeVariantsToUs (compat wrapper — now 2 entries per EU)', () => {
  const rawSizes = ['35', '36', '37', '38', '39', '40'];

  test('US: EU35 first entry = "4 US", EU35 second = "4.5 US"', () => {
    const result = expandShoeVariantsToUs(rawSizes, 'US', 'women');
    const eu35 = result.filter((r) => r.eu === 35);
    assert.equal(eu35[0].label, '4 US');
    assert.equal(eu35[1].label, '4.5 US');
  });

  test('UK: EU35 → "2 UK" and "2.5 UK"', () => {
    // US4-2=UK2, US4.5-2=UK2.5
    const result = expandShoeVariantsToUs(rawSizes, 'UK', 'women');
    const eu35 = result.filter((r) => r.eu === 35);
    assert.equal(eu35[0].label, '2 UK');
    assert.equal(eu35[1].label, '2.5 UK');
  });

  test('DE: EU36 → "36 EU"', () => {
    const result = expandShoeVariantsToUs(rawSizes, 'DE', 'women');
    assert.ok(result.some((r) => r.label === '36 EU'));
  });

  test('returns 12 entries for 6 input EU sizes (6 × 2 half-sizes)', () => {
    const result = expandShoeVariantsToUs(rawSizes, 'US', 'women');
    assert.equal(result.length, 12);
  });
});

describe('§4a tryExpandShoeVariants', () => {
  const variants = ['35', '36', '37', '38', '39', '40'].map((s) => ({ size: s }));

  test('expands EU sizes (first entry EU35 → "4 US")', () => {
    const result = tryExpandShoeVariants(variants, 'US', 'women');
    assert.ok(result !== null);
    assert.equal(result[0].label, '4 US'); // first entry per EU size
  });

  test('returns null for clothing sizes', () => {
    const clothing = ['S', 'M', 'L', 'XL'].map((s) => ({ size: s }));
    assert.equal(tryExpandShoeVariants(clothing, 'US', 'women'), null);
  });

  test('UK: EU35 first → "2 UK"', () => {
    const result = tryExpandShoeVariants(variants, 'UK', 'women');
    assert.ok(result !== null);
    assert.equal(result[0].label, '2 UK');
  });
});

describe('§4a shoe chart HTML', () => {
  test('women chart has h3 heading and class', () => {
    assert.ok(WOMEN_SHOE_SIZE_CHART_HTML.includes("<h3>Women's Size Chart</h3>"), 'missing h3');
    assert.ok(WOMEN_SHOE_SIZE_CHART_HTML.includes('class="shoes-size-chart"'), 'missing table class');
  });

  test('women chart has EU 35 row', () => {
    assert.ok(WOMEN_SHOE_SIZE_CHART_HTML.includes('>35<'), 'missing EU35');
  });

  test('women chart has individual half-size rows (US 4 and US 4.5 on separate rows)', () => {
    assert.ok(WOMEN_SHOE_SIZE_CHART_HTML.includes('>4<'), 'missing US 4');
    assert.ok(WOMEN_SHOE_SIZE_CHART_HTML.includes('>4.5<'), 'missing US 4.5');
  });

  test('men chart has EU 44 row with US 10 and 10.5', () => {
    assert.ok(MEN_SHOE_SIZE_CHART_HTML.includes('>44<'), 'missing EU44');
    assert.ok(MEN_SHOE_SIZE_CHART_HTML.includes('>10<'), 'missing US 10');
    assert.ok(MEN_SHOE_SIZE_CHART_HTML.includes('>10.5<'), 'missing US 10.5');
  });

  test('charts have UK column', () => {
    assert.ok(WOMEN_SHOE_SIZE_CHART_HTML.includes('UK'), 'missing UK column');
    assert.ok(MEN_SHOE_SIZE_CHART_HTML.includes('UK'), 'missing UK column');
  });

  test('no inline styles', () => {
    assert.ok(!WOMEN_SHOE_SIZE_CHART_HTML.includes('style='), 'has inline style');
    assert.ok(!MEN_SHOE_SIZE_CHART_HTML.includes('style='), 'has inline style');
  });
});

// ── §4b Clothing size chart ────────────────────────────────────────────────────

describe('§4b isClothingProduct', () => {
  test('CLOTHING → true', () => assert.equal(isClothingProduct(['CLOTHING']), true));
  test('DRESSES → true', () => assert.equal(isClothingProduct(['WOMEN', 'DRESSES']), true));
  test('SHOES → false', () => assert.equal(isClothingProduct(['SHOES']), false));
  test('empty → false', () => assert.equal(isClothingProduct([]), false));
});

describe('§4b shiftSizeDown (CN runs large → shift label DOWN)', () => {
  test('M − 1 = S', () => assert.equal(shiftSizeDown('M', 1), 'S'));
  test('L − 1 = M', () => assert.equal(shiftSizeDown('L', 1), 'M'));
  test('XL − 2 = M', () => assert.equal(shiftSizeDown('XL', 2), 'M')); // XXS=0,XS=1,S=2,M=3,L=4,XL=5 → 5-2=3=M
  test('no match → original', () => assert.equal(shiftSizeDown('EU36', 1), 'EU36'));
  test('0 steps → original', () => assert.equal(shiftSizeDown('L', 0), 'L'));
  test('floor at XXS', () => assert.equal(shiftSizeDown('XXS', 2), 'XXS'));
});

describe('§4b shiftSizeUp alias (equals shiftSizeDown — direction is down)', () => {
  // shiftSizeUp is now an alias for shiftSizeDown (the name was misleading)
  test('S − 1 = XS', () => assert.equal(shiftSizeUp('S', 1), 'XS'));
  test('M − 1 = S', () => assert.equal(shiftSizeUp('M', 1), 'S'));
});

describe('§4b applyShiftDown shifts labels DOWN (CN runs large)', () => {
  const sizes = ['M', 'L', 'XL', 'XXL'];

  test('sizeShiftDown1=true: M→S, L→M, XL→L, XXL→XL', () => {
    assert.deepEqual(applyShiftDown(sizes, { sizeShiftDown1: true }), ['S', 'M', 'L', 'XL']);
  });

  test('sizeShiftDown2=true: M→XS, L→S, XL→M, XXL→L', () => {
    assert.deepEqual(applyShiftDown(sizes, { sizeShiftDown2: true }), ['XS', 'S', 'M', 'L']);
  });

  test('no flags → original', () => {
    assert.deepEqual(applyShiftDown(sizes, {}), sizes);
  });

  test('sizeShiftDown2 takes priority over sizeShiftDown1', () => {
    // shift=2: L→S, XL→M
    assert.deepEqual(applyShiftDown(['L', 'XL'], { sizeShiftDown1: true, sizeShiftDown2: true }), ['S', 'M']);
  });
});

describe('§4b sizeChartToHtml', () => {
  const chart = {
    headers: ['Size', 'Bust (cm)', 'Waist (cm)'],
    rows: [['S', '88', '72'], ['M', '92', '76'], ['L', '96', '80']],
  };

  test('generates table with headers', () => {
    const html = sizeChartToHtml(chart);
    assert.ok(html.includes('<table'));
    assert.ok(html.includes('BUST'), 'header is upper-case in the store format');
    assert.ok(html.includes('35 / 88'), 'cm-only values become "in / cm"');
  });

  test('null → empty string', () => assert.equal(sizeChartToHtml(null), ''));
  test('empty rows → empty string', () => assert.equal(sizeChartToHtml({ headers: ['Size'], rows: [] }), ''));
});

describe('§4b sanitizeSizeChartHtml', () => {
  test('strips script', () => {
    const out = sanitizeSizeChartHtml('<table><tr><td>S</td></tr></table><script>alert(1)</script>');
    assert.ok(!out.includes('<script'));
    assert.ok(out.includes('<table'));
  });

  test('strips onclick', () => {
    assert.ok(!sanitizeSizeChartHtml('<td onclick="x()">S</td>').includes('onclick'));
  });

  test('preserves style', () => {
    assert.ok(sanitizeSizeChartHtml('<td style="text-align:center">M</td>').includes('style='));
  });
});

describe('§4b GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT', () => {
  test('is a non-empty string', () => {
    assert.ok(typeof GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT === 'string');
    assert.ok(GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT.length > 20);
  });
});

// ── §5 Collections ─────────────────────────────────────────────────────────────

describe('§5 addProductToCollections', () => {
  function makeGql(collections) {
    return async (query, vars) => {
      if (query.includes('collections(')) {
        return {
          data: {
            collections: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: collections,
            },
          },
        };
      }
      if (query.includes('collectionAddProducts')) {
        return { data: { collectionAddProducts: { collection: { id: vars.id }, userErrors: [] } } };
      }
      return { data: {} };
    };
  }

  const collections = [
    { id: 'gid://shopify/Collection/1', title: "Women's Shoes", handle: 'womens-shoes' },
    { id: 'gid://shopify/Collection/2', title: "Women's Loafers", handle: 'womens-loafers' },
    { id: 'gid://shopify/Collection/3', title: "Men's Shoes", handle: 'mens-shoes' },
    { id: 'gid://shopify/Collection/4', title: 'GMC', handle: 'gmc' },
    { id: 'gid://shopify/Collection/5', title: 'Sale', handle: 'sale' },
  ];

  test('"Women\'s Shoes" matches tokens [women, shoes, loafers] after possessive strip', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://1', {
      categoryTokens: ['women', 'shoes', 'loafers'],
    });
    assert.ok(added.includes('gid://shopify/Collection/1'), "Women's Shoes not added");
  });

  test('"Women\'s Loafers" matches via synonym (loafers→shoes in product tokens)', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://1', {
      categoryTokens: ['women', 'loafers'],
    });
    // loafers token matches "Women's Loafers" directly
    assert.ok(added.includes('gid://shopify/Collection/2'), "Women's Loafers not added");
  });

  test('"Men\'s Shoes" does NOT match tokens [women, shoes]', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://1', {
      categoryTokens: ['women', 'shoes'],
    });
    assert.ok(!added.includes('gid://shopify/Collection/3'), "Men's Shoes wrongly added");
  });

  test('GMC added when autoGmcCollection="GMC" (no gmcEligible gate)', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://1', {
      categoryTokens: ['women', 'shoes'],
      autoGmcCollection: 'GMC',
    });
    assert.ok(added.includes('gid://shopify/Collection/4'), 'GMC not added');
  });

  test('GMC not added when autoGmcCollection is empty', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://1', {
      categoryTokens: ['women', 'shoes'],
      autoGmcCollection: '',
    });
    assert.ok(!added.includes('gid://shopify/Collection/4'), 'GMC wrongly added without setting');
  });

  test('"Sale" not added for shoe tokens', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://1', {
      categoryTokens: ['women', 'shoes', 'loafers'],
    });
    assert.ok(!added.includes('gid://shopify/Collection/5'), 'Sale wrongly added');
  });

  test('soft errors: fetch throws → returns empty added, errors array', async () => {
    clearCollectionCache();
    const result = await addProductToCollections(
      async () => { throw new Error('network error'); },
      'adler-house', 'gid://1', { categoryTokens: ['women'] },
    );
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
    assert.deepEqual(result.added, []);
  });
});

describe('S2r2 box fixes (Tony)', () => {
  let applyShiftDown, applySizeChartAdditionalInstructions, GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT;
  before(async () => ({ applyShiftDown, applySizeChartAdditionalInstructions, GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT } = await import('../server/importv2/sizeChart.js')));
  test('shift 1 down follows the original map incl. 2XL/XXXL aliases', () => {
    assert.deepEqual(applyShiftDown(['M', 'L', 'XL', 'XXL', '2XL', '3XL', 'XXXL', '4XL', '5XL'], { sizeShiftDown1: true }),
      ['S', 'M', 'L', 'XL', 'XL', 'XXL', 'XXL', '3XL', '4XL']);
    assert.deepEqual(applyShiftDown(['M', 'L', 'XL'], { sizeShiftDown2: true }), ['XS', 'S', 'M']);
  });
  test('size chart prompt is the original HTML-table prompt with ADDITIONAL_INSTRUCTIONS', () => {
    assert.match(GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT, /<table class="size-chart">/);
    const withShift = applySizeChartAdditionalInstructions(GEMINI_SIZE_CHART_FROM_IMAGE_PROMPT, { sizeShiftDown1: true });
    assert.ok(!withShift.includes('{{ADDITIONAL_INSTRUCTIONS}}'));
    assert.match(withShift, /shifted 1 size down/);
  });
});

// §14 S2 leftovers
describe('§14 S2 leftovers', () => {
  test('§14.2 English Title Case: "matte black" → "Matte Black"', async () => {
    const { translateVariant } = await import('../server/importv2/locale.js');
    assert.equal(translateVariant('matte black'), 'Matte Black');
    assert.equal(translateVariant('glossy black'), 'Glossy Black');
    assert.equal(translateVariant('dark navy blue'), 'Dark Navy Blue');
    // Already-cased or single-word unchanged
    assert.equal(translateVariant('Black'), 'Black');
    assert.equal(translateVariant('Matte Black'), 'Matte Black');
  });
});
