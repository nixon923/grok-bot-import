import assert from 'node:assert/strict';
import test from 'node:test';
import { validateCandidateInput } from '../server/validate.js';

test('candidate defaults margin and currency', () => {
  const value = validateCandidateInput({
    store: 'adler-house',
    supplier_url: 'https://detail.1688.com/offer/1.html',
    keyword_title: 'Wool coat',
    cost_cny: 12,
  });
  assert.equal(value.store, 'adler-house');
  assert.equal(value.margin_pct, 55);
  assert.equal(value.cost_currency, 'CNY');
  assert.deepEqual(value.variant_map, {});
});

test('candidate rejects a fourth option and a bad margin', () => {
  assert.throws(
    () => validateCandidateInput({
      store: 'adler-house',
      supplier_url: 'https://detail.1688.com/offer/1.html',
      keyword_title: 'Coat',
      variant_map: { A: ['1'], B: ['1'], C: ['1'], D: ['1'] },
    }),
    /at most 3 options/,
  );
  assert.throws(
    () => validateCandidateInput({
      store: 'adler-house',
      supplier_url: 'https://detail.1688.com/offer/1.html',
      keyword_title: 'Coat',
      margin_pct: 99,
    }),
    /margin_pct/,
  );
  assert.throws(
    () => validateCandidateInput({ keyword_title: 'Coat' }),
    /store is required/,
  );
});
