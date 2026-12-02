/**
 * import-quality S1 tests.
 * Covers: §0 payload fields, §1 gendered brands, §2 original listing prompts,
 * §6 SEO title validator, §7 fixed categories and GIDs.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// §7 categories
import { CATEGORIES, FIXED_CATEGORIES, deriveProductType, suggestedTaxonomyGid, findCategory } from '../server/importv2/categories.js';

// §1 brands
import { generateBrandName, isValidBrand, isDeniedBrand, BRAND_DENYLIST_SET } from '../server/importv2/brandName.js';

// §2 copy
import { buildV2ListingPrompt, parseListingResult, buildDescriptionBodyHtml, validateSeoTitle } from '../server/importv2/copyV2.js';

// §6 keywords
import { translateKeywords, CN_KEYWORD_MAP } from '../server/importv2/locale.js';

// Push
import { _test as pushTest } from '../server/importv2/shopifyPush.js';
const { buildProductSetInput } = pushTest;

// Pricing
import { quoteFromCogs } from '../server/pricing.js';
import { landedFromSupplier } from '../server/charmPricing.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const loaferFixture = JSON.parse(readFileSync(join(__dirname, 'fixtures/offer-733419122555.scraped.json'), 'utf8'));
const clothingFixture = JSON.parse(readFileSync(join(__dirname, 'fixtures/clothing-women-jacket.json'), 'utf8'));

const usStore = { name: 'Adler House', market: 'US', currency: 'USD', cny_per_currency: 7.2, _lang: 'en' };

// ── §7 Fixed categories ─────────────────────────────────────────────────────

describe('§7 Fixed categories', () => {
  it('FIXED_CATEGORIES matches the expected list', () => {
    assert.ok(FIXED_CATEGORIES.includes('WOMEN>SHOES'));
    assert.ok(FIXED_CATEGORIES.includes('WOMEN>CLOTHING'));
    assert.ok(FIXED_CATEGORIES.includes('WOMEN>BOTTOMS'));
    assert.ok(FIXED_CATEGORIES.includes('MEN>SHOES'));
    assert.ok(FIXED_CATEGORIES.includes('HOME'));
    assert.ok(FIXED_CATEGORIES.includes('MISC'));
    assert.equal(FIXED_CATEGORIES.length, 12);
  });

  it('deriveProductType: loafer tags → WOMEN>SHOES', () => {
    assert.equal(deriveProductType(['WOMEN', 'SHOES'], null), 'WOMEN>SHOES');
  });

  it('deriveProductType: clothing tags → WOMEN>CLOTHING', () => {
    assert.equal(deriveProductType(['WOMEN', 'CLOTHING'], null), 'WOMEN>CLOTHING');
  });

  it('deriveProductType: falls back to stage1 category', () => {
    assert.equal(deriveProductType([], 'women-loafers'), 'WOMEN>SHOES');
    assert.equal(deriveProductType([], 'men-tops'), 'MEN>CLOTHING');
  });

  it('deriveProductType: bottoms tags → WOMEN>BOTTOMS', () => {
    assert.equal(deriveProductType(['WOMEN', 'BOTTOMS'], null), 'WOMEN>BOTTOMS');
    assert.equal(deriveProductType(['WOMEN', 'PANTS'], null), 'WOMEN>BOTTOMS');
    assert.equal(deriveProductType(['WOMEN', 'SKIRTS'], null), 'WOMEN>BOTTOMS');
  });

  it('deriveProductType: unknown → MISC', () => {
    assert.equal(deriveProductType([], null), 'MISC');
  });

  it('productSet has no category and no tags', () => {
    const copy = { title: 'Test', brand_name: 'Elara', product_type: 'WOMEN>SHOES' };
    const { input } = buildProductSetInput(loaferFixture, {}, copy, '733419122555', 'Color', 'Size', usStore);
    assert.ok(!('category' in input), 'no category in input');
    assert.ok(!('tags' in input), 'no tags in input');
    assert.ok(!('productType' in input), 'internal product type must not be sent to Shopify');
  });

  it('every GID matches the Shopify pattern and no shoe uses aa-4', () => {
    const gidPattern = /^gid:\/\/shopify\/TaxonomyCategory\/[a-z]+-?[a-z]*(-\d+)+$/;
    for (const cat of CATEGORIES) {
      // null GID is intentional for categories with no confident single leaf
      if (cat.shopify_taxonomy_gid === null) continue;
      assert.match(cat.shopify_taxonomy_gid, gidPattern, `${cat.id} has invalid GID: ${cat.shopify_taxonomy_gid}`);
      if (cat.department === 'shoes') {
        assert.ok(!cat.shopify_taxonomy_gid.includes('/aa-4'), `${cat.id} still uses aa-4: ${cat.shopify_taxonomy_gid}`);
      }
    }
  });

  it('loafers map to aa-8-9 (Flats)', () => {
    const cat = findCategory('women-loafers');
    assert.equal(cat.shopify_taxonomy_gid, 'gid://shopify/TaxonomyCategory/aa-8-9');
  });

  it('women-bottoms has WOMEN>BOTTOMS path', () => {
    const cat = findCategory('women-bottoms');
    assert.equal(cat.image_prompt_path, 'WOMEN>BOTTOMS');
    assert.equal(cat.department, 'bottoms');
  });

  it('suggestedTaxonomyGid returns GID for known category', () => {
    assert.equal(suggestedTaxonomyGid('women-heels'), 'gid://shopify/TaxonomyCategory/aa-8-10');
    assert.equal(suggestedTaxonomyGid('nonexistent'), null);
  });
});

// ── §1 Gendered brands ──────────────────────────────────────────────────────

describe('§1 Fresh one-word brand names', () => {
  it('generateBrandName returns a valid one-word name', () => {
    for (let i = 0; i < 20; i++) {
      const name = generateBrandName({ gender: 'women' });
      assert.ok(isValidBrand(name), `invalid brand name: ${name}`);
      assert.ok(!name.includes(' '), `brand name has space: ${name}`);
      assert.ok(name.length >= 3 && name.length <= 9, `brand name length out of range: ${name}`);
    }
  });

  it('50 picks differ (no single name dominates)', () => {
    const names = new Set();
    for (let i = 0; i < 50; i++) {
      names.add(generateBrandName({ gender: 'women' }));
    }
    assert.ok(names.size >= 10, `only ${names.size} unique names in 50 picks`);
  });

  it('avoid list is respected', () => {
    const avoid = [];
    for (let i = 0; i < 20; i++) {
      const name = generateBrandName({ gender: 'women', avoid });
      assert.ok(!avoid.includes(name), `returned avoided name: ${name}`);
      avoid.push(name);
    }
  });

  it('men picks come from men pool', () => {
    for (let i = 0; i < 20; i++) {
      const name = generateBrandName({ gender: 'men' });
      assert.ok(isValidBrand(name), `invalid men brand: ${name}`);
    }
  });

  it('BRAND_DENYLIST rejects real fashion brands', () => {
    assert.ok(isDeniedBrand('Chanel'));
    assert.ok(isDeniedBrand('Zara'));
    assert.ok(isDeniedBrand('Prada'));
    assert.ok(isDeniedBrand('gucci'));
    assert.ok(isDeniedBrand('Nike'));
    // Generated names pass
    for (let i = 0; i < 10; i++) {
      const name = generateBrandName({ gender: 'women' });
      assert.ok(!isDeniedBrand(name), `generated name is denied: ${name}`);
    }
  });

  it('denylist has ≥ 100 entries', () => {
    assert.ok(BRAND_DENYLIST_SET.size >= 100, `only ${BRAND_DENYLIST_SET.size} entries`);
  });
});

// ── §2 Copy with original prompts ───────────────────────────────────────────

describe('§2 Listing prompt and parse', () => {
  it('buildV2ListingPrompt renders the original prompt with all placeholders', () => {
    const stage1 = {
      keyword_phrase: 'Women Platform Loafers',
      category: 'women-loafers',
      gender: 'women',
      features: [{ name: 'platform sole', evidence: 'image' }],
      variants: [
        { color: 'Glossy Black', size: '35' },
        { color: 'Matte Black', size: '36' },
      ],
    };
    const { system, user } = buildV2ListingPrompt({
      product: stage1,
      payload: loaferFixture,
      store: usStore,
      storeRules: { language: 'en' },
      brandName: 'Élise Marlowe',
      productType: 'WOMEN>SHOES',
    });
    // System prompt should contain the brand examples for women, not men
    assert.ok(system.includes('Women:'), 'has women brand examples');
    assert.ok(!system.includes('  - Men:'), 'no men brand line');
    // User prompt should have the brand name
    assert.ok(user.includes('Élise Marlowe'));
    // Should have WOMEN>SHOES category
    assert.ok(user.includes('WOMEN>SHOES'));
    // Should have variant summary
    assert.ok(user.includes('Glossy Black'));
  });

  it('parseListingResult extracts 6 titles and 6 descriptions', () => {
    const mockJson = JSON.stringify({
      brand_suggestions: ['Élise Marlowe', 'Sloane Avery', 'Maren Ashby', 'Isla Whitmore', 'Léa Fontaine', 'Odessa Lane'],
      product_titles: [
        'Élise Marlowe The Regent Platform Loafer',
        'Élise Marlowe Glossy Patent Platform Slip-On',
        'Élise Marlowe Patent Chunky Lug Sole Loafer',
        'Élise Marlowe Weekend Platform Cushioned Loafer',
        'Élise Marlowe The Cushioned Platform Step Shoe',
        'Élise Marlowe Modern Chunky Lug Sole Loafer',
      ],
      descriptions: [
        { label: 'Witty', description: 'Your feet called. They want these.\n\nA chunky platform loafer that pairs with everything from jeans to midi skirts. Genuine leather upper meets a grippy lug sole for all-day comfort without the break-in period.', bullets: ['Genuine leather upper', 'Cushioned insole', 'Lug sole grip', 'Platform lift'] },
        { label: 'Luxury', description: 'Step into elevated craft.\n\nBuilt on a statement lug sole with a glossy patent leather upper, this [BRAND] loafer commands attention. The cushioned footbed makes all-day wear effortless.', bullets: ['Patent leather finish', 'Chunky lug sole', 'Padded collar', 'Stacked platform'] },
        { label: 'Persuasive', description: 'The loafer that does it all.\n\nFrom office to errands, this platform slip-on keeps up. Genuine leather, a grippy sole and a lifted silhouette that adds height without the wobble.', bullets: ['Genuine leather build', 'Slip-on ease', 'Lug sole traction', 'Added height'] },
        { label: 'Emotional', description: 'That feeling when your shoes just work.\n\nSlip into a loafer that fits your life. The cushioned platform absorbs every step while the leather upper softens with wear.', bullets: ['Soft leather', 'Cushioned platform', 'Easy slip-on', 'All-day comfort'] },
        { label: 'Craftsmanship', description: 'Built to last, designed to impress.\n\nEvery stitch on this loafer earns its place. Genuine leather upper, reinforced heel counter and a dense lug sole that grips wet pavement.', bullets: ['Reinforced heel', 'Dense lug outsole', 'Genuine leather', 'Quality stitching'] },
        { label: 'Comfort', description: 'Walk more, think less.\n\nA loafer built around a memory-foam footbed and a shock-absorbing platform. The leather upper stretches gently over time for a custom fit.', bullets: ['Memory-foam footbed', 'Shock-absorbing sole', 'Leather stretches to fit', 'Lightweight platform'] },
      ],
      seo_titles: [
        "Women's Genuine Leather Platform Loafers, Chunky Lug Sole Slip-On Shoes, Cushioned Insole Casual Dress",
        "Women's Patent Leather Chunky Platform Loafers, Lug Sole Round Toe Slip-On, Comfort Casual Work Shoes",
        "Women's Chunky Sole Platform Loafers, Genuine Leather Slip-On Shoes, Round Toe Lug Sole Casual Office",
        "Women's Leather Lug Sole Loafers, Platform Chunky Slip-On Shoes, Cushioned Comfort Everyday Walk",
        "Women's Round Toe Platform Loafers, Genuine Leather Lug Sole Slip-On, Comfort Dress Casual",
        "Women's Slip-On Platform Loafers, Chunky Lug Sole Genuine Leather, Round Toe Comfort Office Shoes",
      ],
      seo_best_index: 0,
      seo_best_score: 82,
    });

    const result = parseListingResult(mockJson, 'Élise Marlowe', { Persuasive: 5, Witty: 3 });

    // Title starts with brand
    assert.ok(result.title.startsWith('Élise Marlowe'), `title starts with brand: ${result.title}`);
    assert.ok(result.title.length >= 35 && result.title.length <= 65, `title length: ${result.title.length}`);

    // 6 titles stored
    assert.equal(result.title_options.length, 6);

    // 6 descriptions stored
    assert.equal(result.description_options.length, 6);

    // Preferred tone is Persuasive (highest in toneStats)
    assert.equal(result.description_tone, 'Persuasive');

    // Description HTML has paragraphs and bullets
    assert.ok(result.description_html.includes('<p>'), 'has <p>');
    assert.ok(result.description_html.includes('<li>'), 'has <li>');

    // No trailing periods on bullets
    const bulletMatches = result.description_html.match(/<li>[^<]+<\/li>/g) || [];
    for (const b of bulletMatches) {
      assert.ok(!b.endsWith('.</li>'), `bullet has trailing period: ${b}`);
    }

    // [BRAND] is replaced
    assert.ok(!result.description_html.includes('[BRAND]'), 'no [BRAND] token');

    // SEO title
    assert.ok(result.seo_title.length > 0);
    assert.equal(result.seo_titles.length, 6);
  });

  it('parseListingResult S14 single description + gmc', () => {
    const json = {
      product_titles: ['Brand Warm Puffer', 'B', 'C', 'D', 'E', 'F'],
      description: 'Cold days, zero bulk.\n\nLightweight fill and a clean zip front.',
      bullets: ['Lightweight fill', 'Zip front', 'Hooded collar', 'Side pockets'],
      description_angle: 'Comfort',
      gmc_description: "Women's lightweight hooded puffer jacket with zip front and side pockets. Insulated for fall and winter wear. Regular fit for layering. Suitable for casual outdoor use.",
      seo_titles: ['SEO'],
      seo_best_index: 0,
    };
    const result = parseListingResult(JSON.stringify(json), 'Brand', {});
    assert.equal(result.description_angle, 'Comfort');
    assert.equal(result.description_options.length, 0);
    assert.ok(result.gmc_description.includes('puffer'));
  });

  it('buildDescriptionBodyHtml: correct format with no trailing periods', () => {
    const html = buildDescriptionBodyHtml(
      'Your feet called.\n\nA chunky platform [BRAND] loafer.',
      ['Genuine leather upper.', 'Cushioned insole', 'Lug sole grip.', 'Platform lift'],
      'TestBrand',
    );
    // Paragraphs
    assert.ok(html.includes('<p>Your feet called.</p>'));
    assert.ok(html.includes('<p>A chunky platform TestBrand loafer.</p>'));
    // Bullets without trailing periods
    assert.ok(html.includes('<li>Genuine leather upper</li>'));
    assert.ok(html.includes('<li>Cushioned insole</li>'));
    assert.ok(html.includes('<li>Lug sole grip</li>'));
    // Styled ul container
    assert.ok(html.includes('style="text-align: left;"'));
  });

  it('no banned words in description', () => {
    const banned = /\b(Elevate|Timeless|Chic|Stylish|Versatile|Elegant|Luxury|Premium|Sophisticated|Exquisite|Unparalleled|Silhouette)\b/i;
    const html = buildDescriptionBodyHtml(
      'Walk more, think less.\n\nA loafer built around comfort.',
      ['Genuine leather', 'Cushioned sole', 'Easy fit', 'Lightweight'],
      'TestBrand',
    );
    assert.ok(!banned.test(html), 'no banned words');
  });
});

// ── §6 SEO title validator ──────────────────────────────────────────────────

describe('§6 SEO title validator', () => {
  it('valid SEO title passes', () => {
    const result = validateSeoTitle(
      "Women's Genuine Leather Platform Loafers, Chunky Lug Sole Slip-On Shoes, Cushioned Insole Casual Dress",
      { gender: 'women', brandName: 'Élise Marlowe', variantColours: ['Glossy Black', 'Matte Black'], variantSizes: ['35', '36', '37'] },
    );
    assert.ok(result.valid, `should be valid: ${result.reason}`);
  });

  it('rejects too-short title', () => {
    const result = validateSeoTitle(
      "Women's Black Patent Leather Platform Slip-On Shoes",
      { gender: 'women', brandName: 'Élise Marlowe', variantColours: ['Black'] },
    );
    assert.ok(!result.valid);
    assert.ok(result.reason.includes('too_short') || result.reason.includes('contains_colour'));
  });

  it('rejects title with colour', () => {
    const result = validateSeoTitle(
      "Women's Black Patent Leather Platform Loafers, Chunky Sole Slip-On Shoes, Cushioned Insole Casual Dress Formal Office",
      { gender: 'women', variantColours: ['Black', 'Brown'] },
    );
    assert.ok(!result.valid);
    assert.ok(result.reason.includes('colour'));
  });

  it('rejects title without gender prefix', () => {
    const result = validateSeoTitle(
      'Genuine Leather Platform Loafers, Chunky Lug Sole Slip-On Shoes, Cushioned Insole Casual Dress, Comfort Walk',
      { gender: 'women' },
    );
    assert.ok(!result.valid);
    assert.equal(result.reason, 'missing_gender_prefix');
  });

  it('rejects title with brand name', () => {
    const result = validateSeoTitle(
      "Women's Élise Marlowe Genuine Leather Platform Loafers, Chunky Lug Sole Slip-On, Cushioned Insole Casual Dress",
      { gender: 'women', brandName: 'Élise Marlowe' },
    );
    assert.ok(!result.valid);
    assert.ok(result.reason.includes('contains_brand'));
  });

  it('rejects title with polyester', () => {
    const result = validateSeoTitle(
      "Women's Polyester Blend Platform Loafers, Chunky Sole Slip-On Shoes, Cushioned Insole Casual Dress, Walking Comfort",
      { gender: 'women' },
    );
    assert.ok(!result.valid);
    assert.ok(result.reason.includes('polyester'));
  });

  it('CN→EN keyword translation', () => {
    const result = translateKeywords(['真皮', '厚底', '乐福鞋', '套脚']);
    assert.deepEqual(result, ['Genuine Leather', 'Platform', 'Loafers', 'Slip-On']);
  });

  it('translateKeywords dedupes', () => {
    const result = translateKeywords(['厚底', '松糕']); // both → Platform
    assert.deepEqual(result, ['Platform']);
  });
});
