import assert from 'node:assert/strict';
import test from 'node:test';
import { fxConvert, computeProfit, computeRoas, computeCpcStore } from '../server/pnl/calc.js';
import { toDateSerial } from '../server/pnl/sheet.js';

// ── fxConvert ─────────────────────────────────────────────────────────────────

test('fxConvert: basic CAD to USD', () => {
  assert.equal(fxConvert(100, 0.71), 71);
});

test('fxConvert: null amount returns null', () => {
  assert.equal(fxConvert(null, 0.71), null);
});

test('fxConvert: null fxRate returns null', () => {
  assert.equal(fxConvert(100, null), null);
});

// ── computeProfit ─────────────────────────────────────────────────────────────

test('computeProfit: basic case', () => {
  // rev=100, spendCAD=0 (no ads), fxRate=0.71, cogsPct=0.33, mbFeePct=0.10
  // cogs = 100 * 0.33 = 33
  // fees = 100 * 0.029 + 0.30 = 2.90 + 0.30 = 3.20
  // spendStore = 0
  // profit = 100 - 0 - 0 - 33 - 3.20 = 63.80
  const p = computeProfit({ rev: 100, spendCAD: 0, fxRate: 0.71, cogsPct: 0.33, mbFeePct: 0.10 });
  assert.ok(Math.abs(p - 63.80) < 0.001, `expected ~63.80, got ${p}`);
});

test('computeProfit: with ad spend', () => {
  // rev=304.96, spendCAD=12.50, fxRate=0.71, cogsPct=0.33, mbFeePct=0.10
  // spendStore = 12.50 * 0.71 = 8.875
  // mbFee = 8.875 * 0.10 = 0.8875
  // cogs = 304.96 * 0.33 = 100.6368
  // fees = 304.96 * 0.029 + 0.30 = 8.84384 + 0.30 = 9.14384
  // profit = 304.96 - 8.875 - 0.8875 - 100.6368 - 9.14384 ≈ 185.42
  const p = computeProfit({ rev: 304.96, spendCAD: 12.50, fxRate: 0.71, cogsPct: 0.33, mbFeePct: 0.10 });
  assert.ok(typeof p === 'number', 'should return a number');
  assert.ok(p > 150 && p < 220, `expected profit in range, got ${p}`);
});

test('computeProfit: zero revenue returns null', () => {
  const p = computeProfit({ rev: 0, spendCAD: 10, fxRate: 0.71, cogsPct: 0.33, mbFeePct: 0.10 });
  assert.equal(p, null);
});

test('computeProfit: null spendCAD treated as 0', () => {
  const p = computeProfit({ rev: 100, spendCAD: null, fxRate: 0.71, cogsPct: 0.33, mbFeePct: 0.10 });
  assert.ok(p != null, 'should compute even without ads');
  // No spendStore, no mbFee
  const expected = 100 - 0 - 0 - 33 - (100 * 0.029 + 0.30);
  assert.ok(Math.abs(p - expected) < 0.001);
});

// ── computeRoas ───────────────────────────────────────────────────────────────

test('computeRoas: basic', () => {
  // rev=304.96, spendStore=8.875
  const roas = computeRoas(304.96, 8.875);
  assert.ok(roas !== null);
  assert.ok(roas > 30 && roas < 40, `expected ~34x, got ${roas}`);
});

test('computeRoas: zero spend returns null', () => {
  assert.equal(computeRoas(304.96, 0), null);
});

test('computeRoas: null spend returns null', () => {
  assert.equal(computeRoas(304.96, null), null);
});

// ── toDateSerial ──────────────────────────────────────────────────────────────

test('toDateSerial: 2026-12-01 = 46357', () => {
  assert.equal(toDateSerial('2026-12-01'), 46357);
});

test('toDateSerial: 2026-12-31 = 46387', () => {
  assert.equal(toDateSerial('2026-12-31'), 46387);
});

test('toDateSerial: 2026-11-01 = 46327', () => {
  assert.equal(toDateSerial('2026-11-01'), 46327);
});

test('toDateSerial: 2026-11-20 = 46346', () => {
  // Nov 1 = 46327, Nov 20 = 46327 + 19 = 46346
  assert.equal(toDateSerial('2026-11-20'), 46346);
});

test('toDateSerial: sequential days increment by 1', () => {
  const a = toDateSerial('2026-11-15');
  const b = toDateSerial('2026-11-16');
  assert.equal(b - a, 1);
});

// ── computeCpcStore ───────────────────────────────────────────────────────────

test('computeCpcStore: converts cpcCAD to store currency', () => {
  const result = computeCpcStore(1.00, 0.71);
  assert.equal(result, 0.71);
});

test('computeCpcStore: null cpcCAD returns null', () => {
  assert.equal(computeCpcStore(null, 0.71), null);
});
