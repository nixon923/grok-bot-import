/**
 * S13 — plugin shoe EU size parser.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSupplierLabelToEuSizes,
  buildSupplierValueEuMap,
  inferAutoEuRange,
  tagsIndicateShoes,
  shouldUseShoeEuUi,
  EU_SHOE_CHIP_MIN,
  EU_SHOE_CHIP_MAX,
} from '../server/importv2/pluginShoeEuParse.js';

describe('parseSupplierLabelToEuSizes', () => {
  it('parses size pairs and ranges', () => {
    assert.deepEqual(parseSupplierLabelToEuSizes('36-37'), [36, 37]);
    assert.deepEqual(parseSupplierLabelToEuSizes('38/39'), [38, 39]);
    assert.deepEqual(parseSupplierLabelToEuSizes('40~41'), [40, 41]);
  });

  it('parses EU/CN codes and 码 suffix', () => {
    assert.deepEqual(parseSupplierLabelToEuSizes('EU36'), [36]);
    assert.deepEqual(parseSupplierLabelToEuSizes('36码'), [36]);
    assert.deepEqual(parseSupplierLabelToEuSizes('CN38 yards'), [38]);
  });

  it('ignores junk and out-of-range numbers', () => {
    assert.deepEqual(parseSupplierLabelToEuSizes('one size fits all'), []);
    assert.deepEqual(parseSupplierLabelToEuSizes('size 12'), []);
    assert.deepEqual(parseSupplierLabelToEuSizes(''), []);
  });

  it('builds supplier map and auto range', () => {
    const values = [
      { id: 'a', value: '36-37' },
      { id: 'b', value: 'EU40' },
      { id: 'c', value: 'nonsense' },
    ];
    const { map, all } = buildSupplierValueEuMap(values);
    assert.deepEqual(map.get('a'), [36, 37]);
    assert.deepEqual(map.get('b'), [40]);
    assert.deepEqual(map.get('c'), []);
    const range = inferAutoEuRange(all);
    assert.equal(range.min, 36);
    assert.equal(range.max, 40);
  });
});

describe('shoe UI detection', () => {
  it('tagsIndicateShoes for WOMEN/MEN>SHOES', () => {
    assert.equal(tagsIndicateShoes(['WOMEN', 'SHOES']), true);
    assert.equal(tagsIndicateShoes(['WOMEN>SHOES']), true);
    assert.equal(tagsIndicateShoes(['MEN>SHOES']), true);
    assert.equal(tagsIndicateShoes(['WOMEN', 'CLOTHING']), false);
  });

  it('chip ladder bounds', () => {
    assert.equal(EU_SHOE_CHIP_MIN, 35);
    assert.equal(EU_SHOE_CHIP_MAX, 47);
  });

  it('shouldUseShoeEuUi from supplier sizes', () => {
    assert.equal(
      shouldUseShoeEuUi([], [{ value: '36-37' }, { value: '38-39' }]),
      true,
    );
  });
});