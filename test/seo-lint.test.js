/**
 * SEO title lint tests (§12.3).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { lintSeoTitle } from '../server/importv2/seoLint.js';

// Evidence for the passing loafer title
const LOAFER_EVIDENCE = [
  'loafer', 'mary jane', 'height-boosting', 'fleece-lined', 'fleece',
  'patent', 'leather', 'platform', 'chunky', 'slip-on', 'winter', 'warm',
  'strap', 'sole',
];

describe('§12.3 lintSeoTitle', () => {
  test('passing loafer title', () => {
    const title = "Women's Patent Leather Platform Loafers, Mary Jane Strap, Height-Boosting Chunky Sole, Fleece-Lined Winter Slip-On Shoes";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    // May warn on length (118 chars) but should not fail
    const hard = result.rules.filter((r) => !r.pass && !r.warn);
    assert.equal(hard.length, 0, `Unexpected failures: ${hard.map((r) => r.rule + ': ' + r.detail).join('; ')}`);
  });

  test('repeats: "Women\'s Loafers Loafer Shoes" fails', () => {
    const title = "Women's Loafers Loafer Shoes with Comfortable Sole and Premium Stitching for Everyday Office Casual Wear Walking Style";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: ['loafer', 'comfortable'],
    });
    assert.equal(result.valid, false);
    const repeatRule = result.rules.find((r) => r.rule === 'repeats');
    assert.ok(repeatRule && !repeatRule.pass, 'Expected repeats rule to fail');
  });

  test('colour leakage: "Black Loafers" fails', () => {
    const title = "Women's Patent Leather Black Loafers with Chunky Sole, Mary Jane Strap, Platform Height-Boosting Comfortable Slip-On";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    assert.equal(result.valid, false);
    const leakage = result.rules.find((r) => r.rule === 'variant_leakage');
    assert.ok(leakage && !leakage.pass, 'Expected variant_leakage rule to fail');
  });

  test('size leakage: "Size 7" fails', () => {
    const title = "Women's Patent Leather Platform Loafers Size 7, Mary Jane Strap, Height-Boosting Chunky Sole Comfortable Slip-On";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    assert.equal(result.valid, false);
    const leakage = result.rules.find((r) => r.rule === 'variant_leakage');
    assert.ok(leakage && !leakage.pass, 'Expected variant_leakage rule to fail');
  });

  test('unsupported claim: "Waterproof" with no evidence fails', () => {
    const title = "Women's Patent Leather Platform Loafers, Mary Jane Strap, Waterproof Height-Boosting Chunky Sole Slip-On Winter Shoes";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: ['loafer', 'mary jane', 'height-boosting', 'patent', 'leather', 'platform', 'chunky', 'slip-on', 'winter'],
    });
    assert.equal(result.valid, false);
    const claim = result.rules.find((r) => r.rule === 'unsupported_claim');
    assert.ok(claim && !claim.pass, 'Expected unsupported_claim rule to fail');
  });

  test('brand denylist: "Gucci Style" fails', () => {
    const title = "Women's Patent Leather Platform Loafers, Gucci Style Mary Jane Strap, Height-Boosting Chunky Sole Comfortable Shoes";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    assert.equal(result.valid, false);
    const brand = result.rules.find((r) => r.rule === 'brands');
    assert.ok(brand && !brand.pass, 'Expected brands rule to fail');
  });

  test('length: 80-character title fails (too short)', () => {
    const title = "Women's Patent Leather Platform Loafers, Mary Jane Strap, Chunky Sole Slip-Ons";
    assert.ok(title.length < 90, `Test title is ${title.length} chars, expected < 90`);
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    assert.equal(result.valid, false);
    const len = result.rules.find((r) => r.rule === 'length');
    assert.ok(len && !len.pass, 'Expected length rule to fail');
  });

  test('length: 112-character title warns but does not fail', () => {
    const title = "Women's Patent Leather Platform Loafers, Mary Jane Strap, Height-Boosting Chunky Sole, Fleece-Lined Winter Shoes";
    assert.ok(title.length >= 111 && title.length <= 120, `Test title is ${title.length} chars`);
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    // Should pass (valid=true) but with a warning
    const len = result.rules.find((r) => r.rule === 'length');
    assert.ok(len?.pass, 'Expected length rule to pass');
    assert.ok(len?.warn, 'Expected length rule to warn');
  });

  test('promo word "sale" fails', () => {
    const title = "Women's Patent Leather Platform Loafers Sale, Mary Jane Strap, Height-Boosting Chunky Sole Slip-On Winter Shoes";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    const promo = result.rules.find((r) => r.rule === 'promo_format');
    assert.ok(promo && !promo.pass, 'Expected promo_format rule to fail');
  });

  test('ALL CAPS word "PREMIUM" fails', () => {
    const title = "Women's Patent Leather PREMIUM Platform Loafers, Mary Jane Strap, Height-Boosting Chunky Sole Slip-On Winter Shoes";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    const promo = result.rules.find((r) => r.rule === 'promo_format');
    assert.ok(promo && !promo.pass, 'Expected promo_format rule to fail');
  });

  test('CAPS exception "US" does not fail', () => {
    const title = "Women's Patent Leather Platform Loafers, Mary Jane Strap, Height-Boosting Chunky Sole, US Sizing Winter";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    const promo = result.rules.find((r) => r.rule === 'promo_format');
    assert.ok(promo?.pass, 'US should be a CAPS exception');
  });

  test('stuffing: >6 comma segments fails', () => {
    const title = "Women's Loafers, Platform, Mary Jane, Chunky, Fleece, Winter, Leather, Slip-On Comfortable Warm Shoes";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    const stuff = result.rules.find((r) => r.rule === 'stuffing');
    assert.ok(stuff && !stuff.pass, 'Expected stuffing rule to fail');
  });

  test('front-load: missing gender prefix fails for gendered products', () => {
    const title = "Patent Leather Platform Loafers, Mary Jane Strap, Height-Boosting Chunky Sole, Fleece-Lined Winter Slip-On";
    const result = lintSeoTitle(title, {
      gender: 'women',
      evidence: LOAFER_EVIDENCE,
    });
    const fl = result.rules.find((r) => r.rule === 'front_load');
    assert.ok(fl && !fl.pass, 'Expected front_load rule to fail');
  });

  test('no gender prefix needed for unisex', () => {
    const title = "Patent Leather Platform Loafers, Mary Jane Strap, Height-Boosting Chunky Sole, Fleece-Lined Winter Slip-On Shoes";
    const result = lintSeoTitle(title, {
      gender: 'unisex',
      evidence: LOAFER_EVIDENCE,
    });
    const fl = result.rules.find((r) => r.rule === 'front_load');
    assert.ok(fl?.pass, 'Unisex should not require gender prefix');
  });

  test('generated brand name in title fails', () => {
    const title = "Women's Aurelian Patent Leather Platform Loafers, Mary Jane Strap, Chunky Sole, Fleece-Lined Winter Shoes";
    const result = lintSeoTitle(title, {
      gender: 'women',
      brandName: 'Aurelian',
      evidence: LOAFER_EVIDENCE,
    });
    const brand = result.rules.find((r) => r.rule === 'brands');
    assert.ok(brand && !brand.pass, 'Expected brands rule to fail for generated brand');
  });
});
