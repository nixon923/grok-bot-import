import assert from 'node:assert/strict';
import test from 'node:test';
import {
  toDateSerial,
  weekdayAbbrev,
  monthTabName,
  EXPECTED_HEADERS,
  validateHeaders,
} from '../server/pnl/sheet.js';

// ── toDateSerial ──────────────────────────────────────────────────────────────

test('toDateSerial: 2026-12-01 = 46357', () => {
  assert.equal(toDateSerial('2026-12-01'), 46357);
});

test('toDateSerial: DEC 26 full range B2=46357 through B32=46387', () => {
  // December 2026: days 1–31
  for (let d = 1; d <= 31; d++) {
    const dateStr = `2026-12-${String(d).padStart(2, '0')}`;
    const serial = toDateSerial(dateStr);
    const expected = 46357 + (d - 1); // Dec 1=46357, Dec 31=46387
    assert.equal(serial, expected, `${dateStr} should be ${expected}, got ${serial}`);
  }
});

test('toDateSerial: 2026-11-01 = 46327', () => {
  assert.equal(toDateSerial('2026-11-01'), 46327);
});

test('toDateSerial: 2026-11-20 = 46346', () => {
  assert.equal(toDateSerial('2026-11-20'), 46346);
});

test('toDateSerial: sequential days differ by 1', () => {
  const a = toDateSerial('2026-06-30');
  const b = toDateSerial('2026-07-01');
  assert.equal(b - a, 1);
});

test('toDateSerial: works across year boundary', () => {
  const dec31 = toDateSerial('2026-12-31');
  const jan01 = toDateSerial('2027-01-01');
  assert.equal(jan01 - dec31, 1);
});

// ── weekdayAbbrev ─────────────────────────────────────────────────────────────

test('weekdayAbbrev: 2026-11-20 is Fri', () => {
  assert.equal(weekdayAbbrev('2026-11-20'), 'Fri');
});

test('weekdayAbbrev: 2026-12-01 is Tue', () => {
  assert.equal(weekdayAbbrev('2026-12-01'), 'Tue');
});

test('weekdayAbbrev: 2026-12-07 is Mon', () => {
  assert.equal(weekdayAbbrev('2026-12-07'), 'Mon');
});

// ── monthTabName ──────────────────────────────────────────────────────────────

test('monthTabName: 2026-12 → "DEC 26"', () => {
  assert.equal(monthTabName('2026-12'), 'DEC 26');
});

test('monthTabName: 2026-11 → "NOV 26"', () => {
  assert.equal(monthTabName('2026-11'), 'NOV 26');
});

test('monthTabName: 2027-01 → "JAN 27"', () => {
  assert.equal(monthTabName('2027-01'), 'JAN 27');
});

// ── EXPECTED_HEADERS ──────────────────────────────────────────────────────────

test('EXPECTED_HEADERS has 24 entries (A–X)', () => {
  assert.equal(EXPECTED_HEADERS.length, 24);
});

test('EXPECTED_HEADERS first column is DAY', () => {
  assert.equal(EXPECTED_HEADERS[0], 'DAY');
});

test('EXPECTED_HEADERS second column is DATE', () => {
  assert.equal(EXPECTED_HEADERS[1], 'DATE');
});

test('EXPECTED_HEADERS third column is REVENUE', () => {
  assert.equal(EXPECTED_HEADERS[2], 'REVENUE');
});

test('EXPECTED_HEADERS[5] is GADS CAD', () => {
  assert.equal(EXPECTED_HEADERS[5], 'GADS CAD');
});

// ── validateHeaders ───────────────────────────────────────────────────────────

test('validateHeaders: exact match returns no mismatches', () => {
  const mismatches = validateHeaders(EXPECTED_HEADERS);
  assert.equal(mismatches.length, 0);
});

test('validateHeaders: lowercase match (trimmed + uppercased) returns no mismatches', () => {
  const lower = EXPECTED_HEADERS.map((h) => h.toLowerCase());
  const mismatches = validateHeaders(lower);
  assert.equal(mismatches.length, 0);
});

test('validateHeaders: wrong column detected', () => {
  const headers = [...EXPECTED_HEADERS];
  headers[2] = 'SALES'; // was REVENUE
  const mismatches = validateHeaders(headers);
  assert.equal(mismatches.length, 1);
  assert.equal(mismatches[0].col, 3);
  assert.equal(mismatches[0].expected, 'REVENUE');
  assert.equal(mismatches[0].got, 'SALES');
});

test('validateHeaders: empty headers array reports all mismatches', () => {
  const mismatches = validateHeaders([]);
  assert.equal(mismatches.length, 24);
});

test('validateHeaders: extra columns beyond 24 are ignored', () => {
  const headers = [...EXPECTED_HEADERS, 'META REV', 'META ADS'];
  const mismatches = validateHeaders(headers);
  assert.equal(mismatches.length, 0);
});
