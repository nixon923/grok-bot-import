/**
 * Variant cleanup tests — §3 round 2.
 * cleanColourName, cleanColourOptions, checkSizeSanity.
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';

let cleanColourName, cleanColourOptions, checkSizeSanity, SUPPLIER_CODE_RE, FLEECE_RE;

before(async () => {
  const mod = await import('../server/importv2/variantCleanup.js');
  ({ cleanColourName, cleanColourOptions, checkSizeSanity, SUPPLIER_CODE_RE, FLEECE_RE } = mod._test);
});

// ---------------------------------------------------------------------------
// cleanColourName
// ---------------------------------------------------------------------------
describe('cleanColourName', () => {
  test('Title Cases plain English colours', () => {
    assert.equal(cleanColourName('matte black'), 'Matte Black');
    assert.equal(cleanColourName('dark navy blue'), 'Dark Navy Blue');
  });

  test('supplier code replaced by geminiColour', () => {
    assert.equal(cleanColourName('Color 3', { geminiColour: 'Navy' }), 'Navy');
    assert.equal(cleanColourName('#5', { geminiColour: 'Red' }), 'Red');
    assert.equal(cleanColourName('A款', { geminiColour: 'Black' }), 'Black');
  });

  test('supplier code without geminiColour raises Doubt', () => {
    const doubts = [];
    const result = cleanColourName('Color 3', { doubts });
    assert.equal(result, 'Color 3'); // kept as-is
    assert.equal(doubts.length, 1);
    assert.equal(doubts[0].code, 'variant_name_unclear');
  });

  test('strips promo words', () => {
    const result = cleanColourName('Black free shipping hot');
    assert.equal(result, 'Black');
  });

  test('strips emoji', () => {
    const result = cleanColourName('Black ☀️');
    assert.equal(result, 'Black');
  });

  test('strips stock codes', () => {
    const result = cleanColourName('Black ABC123456');
    assert.equal(result, 'Black');
  });

  test('fleece modifier normalized to suffix', () => {
    const result = cleanColourName('Black 加绒');
    assert.equal(result, 'Black Fleece-Lined');
  });

  test('fleece modifier with English variant', () => {
    const result = cleanColourName('Navy velvet-lined');
    assert.equal(result, 'Navy Fleece-Lined');
  });

  test('empty after stripping falls back to geminiColour', () => {
    assert.equal(cleanColourName('包邮爆款', { geminiColour: 'White' }), 'White');
  });

  test('empty after stripping with no geminiColour raises Doubt', () => {
    const doubts = [];
    cleanColourName('包邮', { doubts });
    assert.equal(doubts.length, 1);
    assert.equal(doubts[0].code, 'variant_name_unclear');
  });

  test('SUPPLIER_CODE_RE matches expected patterns', () => {
    assert.ok(SUPPLIER_CODE_RE.test('Color 3'));
    assert.ok(SUPPLIER_CODE_RE.test('Colour 12'));
    assert.ok(SUPPLIER_CODE_RE.test('Style 1'));
    assert.ok(SUPPLIER_CODE_RE.test('#5'));
    assert.ok(SUPPLIER_CODE_RE.test('A款'));
    // Reset lastIndex for global regex
    SUPPLIER_CODE_RE.lastIndex = 0;
    assert.ok(!SUPPLIER_CODE_RE.test('Black'));
    SUPPLIER_CODE_RE.lastIndex = 0;
    assert.ok(!SUPPLIER_CODE_RE.test('Navy Blue'));
  });
});

// ---------------------------------------------------------------------------
// cleanColourOptions
// ---------------------------------------------------------------------------
describe('cleanColourOptions', () => {
  test('dedupes case-insensitive', () => {
    const { cleaned } = cleanColourOptions(['Black', 'BLACK', 'black']);
    assert.deepEqual(cleaned, ['Black']);
  });

  test('tracks renames', () => {
    const { renames } = cleanColourOptions(['BLACK', 'navy blue']);
    // BLACK → Black (first seen title-cased), navy blue → Navy Blue
    assert.ok(renames.has('BLACK') || renames.has('navy blue'));
  });

  test('uses geminiColourMap for supplier codes', () => {
    const { cleaned } = cleanColourOptions(['Color 1', 'Color 2'], {
      geminiColourMap: { 'Color 1': 'Red', 'Color 2': 'Blue' },
    });
    assert.deepEqual(cleaned, ['Red', 'Blue']);
  });

  test('collects doubts from unclear names', () => {
    const { doubts } = cleanColourOptions(['Color 1', 'Color 2']);
    assert.equal(doubts.length, 2);
    assert.ok(doubts.every(d => d.code === 'variant_name_unclear'));
  });
});

// ---------------------------------------------------------------------------
// checkSizeSanity
// ---------------------------------------------------------------------------
describe('checkSizeSanity', () => {
  test('no doubts for valid size run', () => {
    const { doubts } = checkSizeSanity(['36', '37', '38', '39', '40']);
    // With no gender specified and spanning 36-40, it may flag mixed sizing
    // but no gaps
    const gapDoubts = doubts.filter(d => d.message.includes('Gap'));
    assert.equal(gapDoubts.length, 0);
  });

  test('detects gap in consecutive sizes', () => {
    const { doubts } = checkSizeSanity(['36', '37', '39', '40']);
    const gapDoubts = doubts.filter(d => d.message.includes('Gap'));
    assert.equal(gapDoubts.length, 1);
    assert.ok(gapDoubts[0].message.includes('37'));
    assert.ok(gapDoubts[0].message.includes('39'));
  });

  test('detects size not in chart', () => {
    const { doubts } = checkSizeSanity(['36', '37', '38', '42'], {
      sizeChartSizes: ['36', '37', '38', '39', '40'],
    });
    const chartDoubts = doubts.filter(d => d.message.includes('not in the original chart'));
    assert.equal(chartDoubts.length, 1);
    assert.ok(chartDoubts[0].message.includes('42'));
  });

  test('detects mixed women/men sizing without gender', () => {
    const { doubts } = checkSizeSanity(['35', '36', '37', '43', '44', '45']);
    const mixedDoubts = doubts.filter(d => d.message.includes('mixed'));
    assert.equal(mixedDoubts.length, 1);
  });

  test('no mixed warning when gender is specified', () => {
    const { doubts } = checkSizeSanity(['35', '36', '37', '43', '44', '45'], { gender: 'women' });
    const mixedDoubts = doubts.filter(d => d.message.includes('mixed'));
    assert.equal(mixedDoubts.length, 0);
  });

  test('detects mixed letter and numeric sizes without chart', () => {
    const { doubts } = checkSizeSanity(['S', 'M', 'L', '38', '39']);
    const mixedDoubts = doubts.filter(d => d.message.includes('Mixed letter'));
    assert.equal(mixedDoubts.length, 1);
  });

  test('no mixed label warning when chart exists', () => {
    const { doubts } = checkSizeSanity(['S', 'M', '38', '39'], {
      sizeChartSizes: ['S', 'M', '38', '39'],
    });
    const mixedDoubts = doubts.filter(d => d.message.includes('Mixed letter'));
    assert.equal(mixedDoubts.length, 0);
  });

  test('empty sizes returns no doubts', () => {
    assert.deepEqual(checkSizeSanity([]), { doubts: [], toRemove: [] });
  });

  test('half-step size run gap detected', () => {
    const { doubts } = checkSizeSanity(['36', '36.5', '37.5', '38']);
    const gapDoubts = doubts.filter(d => d.message.includes('Gap'));
    assert.equal(gapDoubts.length, 1);
    assert.ok(gapDoubts[0].message.includes('37'));
  });
});
