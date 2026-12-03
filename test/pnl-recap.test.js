import assert from 'node:assert/strict';
import test from 'node:test';
import { ordinal, formatDate, buildRecap } from '../server/pnl/recap.js';

// ── ordinal ───────────────────────────────────────────────────────────────────

test('ordinal: 1st, 2nd, 3rd, 4th', () => {
  assert.equal(ordinal(1), '1st');
  assert.equal(ordinal(2), '2nd');
  assert.equal(ordinal(3), '3rd');
  assert.equal(ordinal(4), '4th');
});

test('ordinal: 11th, 12th, 13th (teen exceptions)', () => {
  assert.equal(ordinal(11), '11th');
  assert.equal(ordinal(12), '12th');
  assert.equal(ordinal(13), '13th');
});

test('ordinal: 21st, 22nd, 23rd', () => {
  assert.equal(ordinal(21), '21st');
  assert.equal(ordinal(22), '22nd');
  assert.equal(ordinal(23), '23rd');
});

test('ordinal: 31st', () => {
  assert.equal(ordinal(31), '31st');
});

test('ordinal: 20th', () => {
  assert.equal(ordinal(20), '20th');
});

// ── formatDate ────────────────────────────────────────────────────────────────

test('formatDate: 2026-11-10 is a Tuesday', () => {
  const result = formatDate('2026-11-10');
  assert.ok(result.includes('Nov'), `should include "Nov": ${result}`);
  assert.ok(result.includes('10th'), `should include "10th": ${result}`);
  assert.ok(result.includes('2026'), `should include "2026": ${result}`);
  assert.ok(result.includes('Tue'), `should include "Tue": ${result}`);
});

test('formatDate: 2026-12-01 is a Tuesday', () => {
  const result = formatDate('2026-12-01');
  assert.ok(result.includes('Dec'), `should include "Dec": ${result}`);
  assert.ok(result.includes('1st'), `should include "1st": ${result}`);
});

// ── buildRecap ────────────────────────────────────────────────────────────────

function makeRow(overrides = {}) {
  return {
    rev: 304.96,
    columnCRev: 244.97,
    shopRev: 0,
    metaRevShopify: 0,
    googleRev: 244.97,
    returns: 0,
    onlineOrders: 3,
    shopOrders: 0,
    spendCAD: 12.50,
    spendStore: 8.875,
    cpcCAD: 0.42,
    cpcStore: 0.30,
    roas: 34.37,
    metaSpend: null,
    mbFee: 0.89,
    cogs: 100.64,
    cogsPct: 0.33,
    profit: 185.42,
    profitPct: 60.8,
    fxRate: 0.71,
    journeyMissing: 0,
    cancelledSubtracted: 59.99,
    reconciliationWarn: false,
    ...overrides,
  };
}

const mockCfg = {
  slug: 'adler-house',
  currency: 'USD',
  cogsPctFallback: 0.33,
  mbFeePct: 0.10,
};

test('buildRecap: contains store slug', () => {
  const text = buildRecap(makeRow(), mockCfg, '2026-11-20');
  assert.ok(text.includes('adler-house'), `expected store slug: ${text}`);
});

test('buildRecap: contains revenue', () => {
  const text = buildRecap(makeRow(), mockCfg, '2026-11-20');
  assert.ok(text.includes('304.96') || text.includes('Revenue'), `expected revenue: ${text}`);
});

test('buildRecap: contains order count', () => {
  const text = buildRecap(makeRow(), mockCfg, '2026-11-20');
  assert.ok(text.includes('3'), `expected order count: ${text}`);
});

test('buildRecap: contains ROAS', () => {
  const text = buildRecap(makeRow(), mockCfg, '2026-11-20');
  assert.ok(text.includes('ROAS'), `expected ROAS: ${text}`);
});

test('buildRecap: cancelled amount mentioned', () => {
  const text = buildRecap(makeRow(), mockCfg, '2026-11-20');
  assert.ok(text.includes('59.99') || text.includes('Cancelled'), `expected cancelled mention: ${text}`);
});

test('buildRecap: reconciliation warn appears when flagged', () => {
  const text = buildRecap(makeRow({ reconciliationWarn: true }), mockCfg, '2026-11-20');
  assert.ok(
    text.includes('reconciliation') || text.includes('mismatch') || text.includes('Per-order') || text.includes('ShopifyQL'),
    `expected reconciliation warning: ${text}`,
  );
});

test('buildRecap: returns line appears when non-zero', () => {
  const text = buildRecap(makeRow({ returns: 59.99 }), mockCfg, '2026-11-20');
  assert.ok(text.includes('Returns') || text.includes('59.99'), `expected returns: ${text}`);
});

test('buildRecap: no returns line when zero', () => {
  const text = buildRecap(makeRow({ returns: 0 }), mockCfg, '2026-11-20');
  assert.ok(!text.includes('Returns:'), `should not mention returns when 0: ${text}`);
});

test('buildRecap: multi-line output', () => {
  const text = buildRecap(makeRow(), mockCfg, '2026-11-20');
  const lines = text.split('\n').filter(Boolean);
  assert.ok(lines.length >= 4, `expected at least 4 lines, got ${lines.length}`);
});

test('buildRecap: date formatted in first line', () => {
  const text = buildRecap(makeRow(), mockCfg, '2026-11-20');
  const firstLine = text.split('\n')[0];
  assert.ok(firstLine.includes('Nov') || firstLine.includes('20'), `first line should have date: ${firstLine}`);
});
