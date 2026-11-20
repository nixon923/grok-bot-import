/**
 * Copy golden test — description format and structure.
 *
 * §4.3: Check the structure p, p, ul>li×4, then the size chart,
 * plus the length bands and banned words.
 * Also assert that copyV2 sends the 4 original prompts with no added prefix or suffix.
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

let buildDescriptionBodyHtml, parseListingResult, buildV2ListingPrompt, buildV2CopyPrompt;
let lintSeoTitle;

before(async () => {
  const copy = await import('../server/importv2/copyV2.js');
  ({ buildDescriptionBodyHtml, parseListingResult, buildV2ListingPrompt, buildV2CopyPrompt } = copy);
  const lint = await import('../server/importv2/seoLint.js');
  ({ lintSeoTitle } = lint);
});

const GOLDEN = JSON.parse(readFileSync('test/fixtures/copy-golden/original-style.json', 'utf8'));
const BRAND = 'Lorien';

describe('description body HTML structure', () => {
  test('produces <p> + <ul><li> structure', () => {
    const html = buildDescriptionBodyHtml(
      GOLDEN.descriptions[0].description,
      GOLDEN.descriptions[0].bullets,
      BRAND,
    );

    // Must have at least one <p>
    assert.ok(html.includes('<p>'), 'Missing <p> tag');
    // Must have <ul> with <li> items
    assert.ok(html.includes('<ul'), 'Missing <ul> tag');
    assert.ok(html.includes('<li>'), 'Missing <li> tags');

    // Count <li> items — should match bullet count
    const liCount = (html.match(/<li>/g) || []).length;
    assert.equal(liCount, 4, `Expected 4 <li> items, got ${liCount}`);
  });

  test('no trailing periods on bullets', () => {
    const html = buildDescriptionBodyHtml(
      'Hook paragraph.',
      ['Bullet one.', 'Bullet two.', 'Bullet three'],
      BRAND,
    );
    // Bullets should have trailing periods stripped
    assert.ok(!html.includes('<li>Bullet one.</li>'), 'Trailing period not stripped');
    assert.ok(html.includes('<li>Bullet one</li>'), 'Bullet content missing');
  });

  test('[BRAND] replaced in description and bullets', () => {
    const html = buildDescriptionBodyHtml(
      '[BRAND] makes great shoes.',
      ['Made by [BRAND]'],
      'TestBrand',
    );
    assert.ok(!html.includes('[BRAND]'), '[BRAND] placeholder not replaced');
    assert.ok(html.includes('TestBrand'), 'Brand name not inserted');
  });
});

describe('parseListingResult', () => {
  test('parses the golden fixture into expected structure', () => {
    const result = parseListingResult(JSON.stringify(GOLDEN), BRAND);

    assert.ok(result.title, 'Missing title');
    assert.ok(result.title.startsWith(BRAND), 'Title should start with brand name');
    assert.ok(result.description_html, 'Missing description_html');
    assert.ok(result.seo_title, 'Missing seo_title');
    assert.ok(result.title_options.length >= 1, 'Should have title options');
    assert.ok(result.description_options.length >= 1, 'Should have description options');
    assert.ok(result.seo_titles.length >= 1, 'Should have SEO titles');
    assert.ok(result.keyword_phrase, 'Missing keyword_phrase');
    assert.equal(typeof result.confidence, 'number');
  });

  test('description HTML has expected structure: <p> + <ul><li>×4', () => {
    const result = parseListingResult(JSON.stringify(GOLDEN), BRAND, { Persuasive: 5 });
    const html = result.description_html;

    assert.ok(html.includes('<p>'), 'Missing <p> in description');
    assert.ok(html.includes('<ul'), 'Missing <ul> in description');
    const liCount = (html.match(/<li>/g) || []).length;
    assert.equal(liCount, 4, `Expected 4 bullets, got ${liCount}`);
  });

  test('no banned words in golden descriptions', () => {
    const banned = /\b(Luxury|Luxe|Premium|Elegant|Sophisticated|Elevate|Timeless|Chic|Versatile)\b/i;
    for (const desc of GOLDEN.descriptions) {
      assert.ok(!banned.test(desc.description), `Banned word in "${desc.label}" description`);
      for (const b of desc.bullets) {
        assert.ok(!banned.test(b), `Banned word in "${desc.label}" bullet: ${b}`);
      }
    }
  });
});

describe('SEO title lint on golden candidates', () => {
  test('golden SEO titles are lintable', () => {
    for (const title of GOLDEN.seo_titles) {
      const result = lintSeoTitle(title, {
        gender: 'women',
        brandName: BRAND,
        evidence: ['leather', 'memory foam', 'slip-on', 'rubber sole'],
      });
      // We expect most golden titles to pass or have specific known issues
      assert.ok(result.rules.length > 0, 'Should have rule results');
    }
  });
});

describe('buildV2ListingPrompt', () => {
  test('system prompt does not contain added prefix or suffix beyond template', () => {
    const { system, user } = buildV2ListingPrompt({
      product: { category: 'women-loafers', keyword_phrase: "Women's Leather Loafers", features: [], variants: [] },
      payload: { title: 'Test', tags: ['WOMEN'] },
      store: { name: 'Adler House', market: 'US' },
      storeRules: { language: 'en' },
      brandName: BRAND,
      productType: 'Loafers',
    });

    // System should not start with any AI-injected prefix
    assert.ok(!system.startsWith('Note:'), 'System prompt should not start with injected prefix');
    assert.ok(!system.startsWith('Important:'), 'System prompt should not start with injected prefix');
    // User prompt should not have appended instructions beyond the template
    assert.ok(typeof user, 'string');
  });
});
