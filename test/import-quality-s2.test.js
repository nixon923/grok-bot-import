/**
 * Import Quality S2 tests.
 * §8  — YunExpress freight, landedFromSupplier, quoteFromCogsV2
 * §4a — Shoe size expansion (US + UK), detectShoeListing, parseCnSize
 * §4b — Clothing size chart HTML, shiftSizeUp, applyShiftDown
 * §5  — Collection matching, addProductToCollections (GMC + strict)
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { yunexpressCny, landedFromSupplier, detectShippingRoute, FX_DEFAULT, PLATFORM_RMB, VALUE_ADDED_RMB } from '../server/charmPricing.js';
import { quoteFromCogsV2 } from '../server/pricing.js';
import {
  detectShoeListing,
  parseCnSize,
  expandShoeVariantsToUs,
  tryExpandShoeVariants,
} from '../server/importv2/shoeSizes.js';
import {
  WOMEN_SHOE_SIZE_CHART_HTML,
  MEN_SHOE_SIZE_CHART_HTML,
} from '../server/importv2/shoeSizeChartHtml.js';
import {
  isClothingProduct,
  shiftSizeUp,
  applyShiftDown,
  sizeChartToHtml,
  sanitizeSizeChartHtml,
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

  test('400g US clothing = 62.14', () => {
    // 73.5 * 0.4 + 32.75 = 29.4 + 32.75 = 62.15 (rounding)
    const f = yunexpressCny(400, 'US', 'clothing', {});
    assert.ok(Math.abs(f - 62.15) < 0.01, `got ${f}`);
  });

  test('500g UK air_cargo ≤1000g tier', () => {
    // 43.05 * 0.5 + 26.8 = 21.525 + 26.8 = 48.325
    const f = yunexpressCny(500, 'UK', 'air_cargo', {});
    assert.ok(Math.abs(f - 48.325) < 0.01, `got ${f}`);
  });

  test('200g UK clothing ≤300g tier', () => {
    // 44.1 * 0.2 + 25.96 = 8.82 + 25.96 = 34.78
    const f = yunexpressCny(200, 'UK', 'clothing', {});
    assert.ok(Math.abs(f - 34.78) < 0.01, `got ${f}`);
  });

  test('400g DE clothing >300g tier', () => {
    // 48.3 * 0.4 + 33.1 = 19.32 + 33.1 = 52.42
    const f = yunexpressCny(400, 'DE', 'clothing', {});
    assert.ok(Math.abs(f - 52.42) < 0.01, `got ${f}`);
  });
});

describe('§8 landedFromSupplier (loafer fixture)', () => {
  // Spec fixture: 115 CNY product, free shipping, 1200g US air_cargo
  // freight = 154.90, totalRMB = 115 + 0 + 154.90 + 5.5 + 1.5 = 276.90
  const store = { market: 'US' };
  const extras = { weightG: 1200, isFreeShipping: true, route: 'air_cargo' };

  test('totalRMB = 276.90', () => {
    const freight = yunexpressCny(1200, 'US', 'air_cargo', {});
    const totalRmb = 115 + 0 + freight + PLATFORM_RMB + VALUE_ADDED_RMB;
    assert.ok(Math.abs(totalRmb - 276.90) < 0.01, `got ${totalRmb}`);
  });

  test('landed USD = $41.89', () => {
    const landed = landedFromSupplier(115, store, extras);
    assert.ok(Math.abs(landed - 41.89) < 0.01, `got ${landed}`);
  });

  test('always uses FX_DEFAULT=6.858, not store.cny_per_currency', () => {
    const storeWithFx = { market: 'US', cny_per_currency: 7.5 };
    const landedDefault = landedFromSupplier(115, store, extras);
    const landedIgnored = landedFromSupplier(115, storeWithFx, extras);
    assert.equal(landedDefault, landedIgnored, 'should ignore store FX rate');
  });
});

describe('§8 quoteFromCogsV2', () => {
  const store = { market: 'US' };

  test('$41.89 landed → $124.99 price, 33.5% COGS', () => {
    const q = quoteFromCogsV2(41.89, store);
    assert.equal(q.price, 124.99);
    assert.ok(Math.abs(q.actual_cogs_pct - 33.5) < 0.1, `cogs_pct=${q.actual_cogs_pct}`);
  });

  test('floor: landed < $12 → $29.99', () => {
    const q = quoteFromCogsV2(10, store);
    assert.equal(q.price, 29.99);
  });

  test('respects explicit store cogs_target_pct', () => {
    const s = { market: 'US', cogs_target_pct: 50 };
    const q = quoteFromCogsV2(41.89, s);
    // 41.89 / 0.50 = 83.78 → next charm ≥ 83.78 → 84.99
    assert.equal(q.price, 84.99);
  });

  test('defaulted to 34% not 45% (no store override)', () => {
    // Without a store override, should use 34%, not the derived marginPct value
    const q = quoteFromCogsV2(34, store);
    // 34/0.34 = 100 → next charm ≥ 100 = 104.99
    assert.equal(q.price, 104.99);
  });
});

describe('§8 detectShippingRoute', () => {
  test('CLOTHING tag → clothing route', () => {
    assert.equal(detectShippingRoute(['WOMEN', 'CLOTHING']), 'clothing');
  });

  test('SHOES tag → air_cargo route', () => {
    assert.equal(detectShippingRoute(['WOMEN', 'SHOES']), 'air_cargo');
  });

  test('no tags → air_cargo', () => {
    assert.equal(detectShippingRoute([]), 'air_cargo');
  });
});

// ── §4a Shoe sizes ─────────────────────────────────────────────────────────────

describe('§4a detectShoeListing', () => {
  test('SHOES tag detected', () => {
    assert.equal(detectShoeListing(['WOMEN', 'SHOES']), true);
  });

  test('LOAFERS tag detected', () => {
    assert.equal(detectShoeListing(['LOAFERS']), true);
  });

  test('CLOTHING is not shoes', () => {
    assert.equal(detectShoeListing(['CLOTHING', 'TOPS']), false);
  });

  test('empty array → false', () => {
    assert.equal(detectShoeListing([]), false);
  });
});

describe('§4a parseCnSize', () => {
  test('plain number "36" → 36', () => assert.equal(parseCnSize('36'), 36));
  test('"EU37" → 37', () => assert.equal(parseCnSize('EU37'), 37));
  test('"38码" → 38', () => assert.equal(parseCnSize('38码'), 38));
  test('"38.5" → 38.5', () => assert.equal(parseCnSize('38.5'), 38.5));
  test('"CN39" → 39', () => assert.equal(parseCnSize('CN39'), 39));
  test('"XL" → null', () => assert.equal(parseCnSize('XL'), null));
  test('out of range "15" → null', () => assert.equal(parseCnSize('15'), null));
});

describe('§4a expandShoeVariantsToUs (loafer: 4 colours × 6 EU sizes = 24 US variants)', () => {
  const rawSizes = ['35', '36', '37', '38', '39', '40'];

  test('US market women: EU 35→"5 US", EU 38→"8 US"', () => {
    const result = expandShoeVariantsToUs(rawSizes, 'US', 'women');
    assert.equal(result.find((r) => r.eu === 35)?.label, '5 US');
    assert.equal(result.find((r) => r.eu === 38)?.label, '8 US');
  });

  test('UK market women: EU 35→"3.5 UK", EU 38→"6.5 UK"', () => {
    // usToUkWomen(5) = Math.round((5-1.5)*2)/2 = 3.5; usToUkWomen(8) = 6.5
    const result = expandShoeVariantsToUs(rawSizes, 'UK', 'women');
    assert.equal(result.find((r) => r.eu === 35)?.label, '3.5 UK');
    assert.equal(result.find((r) => r.eu === 38)?.label, '6.5 UK');
  });

  test('DE market: EU 36→"36 EU"', () => {
    const result = expandShoeVariantsToUs(rawSizes, 'DE', 'women');
    assert.equal(result.find((r) => r.eu === 36)?.label, '36 EU');
  });

  test('returns 6 entries for 6 input sizes', () => {
    const result = expandShoeVariantsToUs(rawSizes, 'US', 'women');
    assert.equal(result.length, 6);
  });
});

describe('§4a tryExpandShoeVariants', () => {
  const variants = ['35', '36', '37', '38', '39', '40'].map((s) => ({ size: s }));

  test('expands EU sizes to US labels', () => {
    const result = tryExpandShoeVariants(variants, 'US', 'women');
    assert.ok(result !== null);
    assert.equal(result[0].label, '5 US');
    assert.equal(result.length, 6);
  });

  test('returns null for non-numeric sizes (clothing)', () => {
    const clothing = ['S', 'M', 'L', 'XL'].map((s) => ({ size: s }));
    const result = tryExpandShoeVariants(clothing, 'US', 'women');
    assert.equal(result, null);
  });

  test('UK market labels: EU35 → "3.5 UK"', () => {
    // usToUkWomen(5) = Math.round((5-1.5)*2)/2 = 3.5
    const result = tryExpandShoeVariants(variants, 'UK', 'women');
    assert.ok(result !== null);
    assert.equal(result[0].label, '3.5 UK');
  });
});

describe('§4a shoe chart HTML', () => {
  test('women chart contains EU 35 → US 5', () => {
    assert.ok(WOMEN_SHOE_SIZE_CHART_HTML.includes('35'), 'missing EU35');
    assert.ok(WOMEN_SHOE_SIZE_CHART_HTML.includes('>5<'), 'missing US5');
  });

  test('men chart contains EU 44 → US 11', () => {
    assert.ok(MEN_SHOE_SIZE_CHART_HTML.includes('44'), 'missing EU44');
    assert.ok(MEN_SHOE_SIZE_CHART_HTML.includes('>11<'), 'missing US11');
  });

  test('charts are non-empty strings', () => {
    assert.ok(WOMEN_SHOE_SIZE_CHART_HTML.length > 100);
    assert.ok(MEN_SHOE_SIZE_CHART_HTML.length > 100);
  });
});

// ── §4b Clothing size chart ────────────────────────────────────────────────────

describe('§4b isClothingProduct', () => {
  test('CLOTHING tag → true', () => assert.equal(isClothingProduct(['CLOTHING']), true));
  test('DRESSES → true', () => assert.equal(isClothingProduct(['WOMEN', 'DRESSES']), true));
  test('SHOES → false', () => assert.equal(isClothingProduct(['SHOES']), false));
  test('empty → false', () => assert.equal(isClothingProduct([]), false));
});

describe('§4b shiftSizeUp', () => {
  test('S + 1 = M', () => assert.equal(shiftSizeUp('S', 1), 'M'));
  test('M + 2 = XL', () => assert.equal(shiftSizeUp('M', 2), 'XL'));
  test('XS + 1 = S', () => assert.equal(shiftSizeUp('XS', 1), 'S'));
  test('no match returns original', () => assert.equal(shiftSizeUp('EU36', 1), 'EU36'));
  test('0 steps returns original', () => assert.equal(shiftSizeUp('L', 0), 'L'));
  test('cap at 5XL', () => assert.equal(shiftSizeUp('5XL', 2), '5XL'));
});

describe('§4b applyShiftDown (sizeShiftDown1)', () => {
  const sizes = ['XS', 'S', 'M', 'L'];

  test('sizeShiftDown1=true shifts all labels +1', () => {
    const result = applyShiftDown(sizes, { sizeShiftDown1: true });
    assert.deepEqual(result, ['S', 'M', 'L', 'XL']);
  });

  test('sizeShiftDown2=true shifts all labels +2', () => {
    const result = applyShiftDown(sizes, { sizeShiftDown2: true });
    assert.deepEqual(result, ['M', 'L', 'XL', 'XXL']);
  });

  test('no flags returns original', () => {
    const result = applyShiftDown(sizes, {});
    assert.deepEqual(result, sizes);
  });

  test('sizeShiftDown2 takes precedence over sizeShiftDown1', () => {
    // shift=2: S→L, M→XL
    const result = applyShiftDown(['S', 'M'], { sizeShiftDown1: true, sizeShiftDown2: true });
    assert.deepEqual(result, ['L', 'XL']);
  });
});

describe('§4b sizeChartToHtml', () => {
  const chart = {
    headers: ['Size', 'Bust (cm)', 'Waist (cm)'],
    rows: [['S', '88', '72'], ['M', '92', '76'], ['L', '96', '80']],
  };

  test('generates a table with headers', () => {
    const html = sizeChartToHtml(chart);
    assert.ok(html.includes('<table'), 'missing table tag');
    assert.ok(html.includes('Bust (cm)'), 'missing header');
    assert.ok(html.includes('88'), 'missing data');
  });

  test('returns empty string for null chart', () => {
    assert.equal(sizeChartToHtml(null), '');
  });

  test('returns empty string for empty rows', () => {
    assert.equal(sizeChartToHtml({ headers: ['Size'], rows: [] }), '');
  });
});

describe('§4b sanitizeSizeChartHtml', () => {
  test('strips script tags', () => {
    const html = '<table><tr><td>S</td></tr></table><script>alert(1)</script>';
    const out = sanitizeSizeChartHtml(html);
    assert.ok(!out.includes('<script'), 'script not stripped');
    assert.ok(out.includes('<table'), 'table removed');
  });

  test('strips onclick handlers', () => {
    const html = '<td onclick="evil()">S</td>';
    const out = sanitizeSizeChartHtml(html);
    assert.ok(!out.includes('onclick'), 'onclick not stripped');
  });

  test('preserves style attributes', () => {
    const html = '<td style="text-align:center">M</td>';
    const out = sanitizeSizeChartHtml(html);
    assert.ok(out.includes('style='), 'style attribute stripped');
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
    { id: 'gid://shopify/Collection/1', title: 'Women Shoes', handle: 'women-shoes' },
    { id: 'gid://shopify/Collection/2', title: 'Women Loafers', handle: 'women-loafers' },
    { id: 'gid://shopify/Collection/3', title: 'Men Shoes', handle: 'men-shoes' },
    { id: 'gid://shopify/Collection/4', title: 'Google Shopping', handle: 'google-shopping' },
    { id: 'gid://shopify/Collection/5', title: 'Sale', handle: 'sale' },
  ];

  test('strict match: "Women Shoes" matches tokens [women, shoes, loafers]', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://shopify/Product/1', {
      categoryTokens: ['women', 'shoes', 'loafers'],
      autoGmcCollection: '',
      gmcEligible: false,
    });
    assert.ok(added.includes('gid://shopify/Collection/1'), 'Women Shoes not added');
  });

  test('strict match: "Women Loafers" matches tokens [women, shoes, loafers]', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://shopify/Product/1', {
      categoryTokens: ['women', 'shoes', 'loafers'],
      autoGmcCollection: '',
      gmcEligible: false,
    });
    assert.ok(added.includes('gid://shopify/Collection/2'), 'Women Loafers not added');
  });

  test('strict match: "Men Shoes" does NOT match tokens [women, shoes]', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://shopify/Product/1', {
      categoryTokens: ['women', 'shoes'],
      autoGmcCollection: '',
      gmcEligible: false,
    });
    assert.ok(!added.includes('gid://shopify/Collection/3'), 'Men Shoes wrongly added');
  });

  test('GMC collection added when gmcEligible=true', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://shopify/Product/1', {
      categoryTokens: ['women', 'shoes'],
      autoGmcCollection: 'Google Shopping',
      gmcEligible: true,
    });
    assert.ok(added.includes('gid://shopify/Collection/4'), 'GMC collection not added');
  });

  test('GMC collection NOT added when gmcEligible=false', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://shopify/Product/1', {
      categoryTokens: ['women', 'shoes'],
      autoGmcCollection: 'Google Shopping',
      gmcEligible: false,
    });
    assert.ok(!added.includes('gid://shopify/Collection/4'), 'GMC collection wrongly added');
  });

  test('"Sale" collection not added when tokens do not include "sale"', async () => {
    clearCollectionCache();
    const { added } = await addProductToCollections(makeGql(collections), 'adler-house', 'gid://shopify/Product/1', {
      categoryTokens: ['women', 'shoes', 'loafers'],
      autoGmcCollection: '',
      gmcEligible: false,
    });
    assert.ok(!added.includes('gid://shopify/Collection/5'), 'Sale wrongly added');
  });

  test('soft errors returned, not thrown', async () => {
    clearCollectionCache();
    const errorGql = async () => { throw new Error('network error'); };
    const result = await addProductToCollections(errorGql, 'adler-house', 'gid://shopify/Product/1', {
      categoryTokens: ['women'],
      autoGmcCollection: '',
      gmcEligible: false,
    });
    assert.ok(Array.isArray(result.errors));
    assert.ok(result.errors.length > 0);
    assert.deepEqual(result.added, []);
  });
});
