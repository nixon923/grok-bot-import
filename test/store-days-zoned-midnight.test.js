// zonedMidnightToUtc / zonedToUtc: local midnight in a zone → UTC instant. No network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { zonedMidnightToUtc, zonedToUtc, isProvisional } from '../server/metrics/storeDays.js';

const iso = (ms) => new Date(ms).toISOString();

test('zonedMidnightToUtc: west-of-UTC zones get the zone offset, not a whole day', () => {
  // Vancouver is permanently UTC−7 since Nov 2026 (2026 tzdata).
  assert.equal(iso(zonedMidnightToUtc('2026-12-20', 'America/Vancouver')), '2026-12-20T07:00:00.000Z');
  // Los Angeles is on PST (UTC−8) in December.
  assert.equal(iso(zonedMidnightToUtc('2026-12-20', 'America/Los_Angeles')), '2026-12-20T08:00:00.000Z');
  // And PDT (UTC−7) in summer.
  assert.equal(iso(zonedMidnightToUtc('2026-07-15', 'America/Los_Angeles')), '2026-07-15T07:00:00.000Z');
});

test('zonedMidnightToUtc: Europe/London in GMT and BST', () => {
  assert.equal(iso(zonedMidnightToUtc('2026-12-20', 'Europe/London')), '2026-12-20T00:00:00.000Z');
  assert.equal(iso(zonedMidnightToUtc('2026-07-15', 'Europe/London')), '2026-07-14T23:00:00.000Z');
});

test('zonedMidnightToUtc: UTC and missing tz', () => {
  assert.equal(iso(zonedMidnightToUtc('2026-12-20', 'UTC')), '2026-12-20T00:00:00.000Z');
  assert.equal(iso(zonedMidnightToUtc('2026-12-20', undefined)), '2026-12-20T00:00:00.000Z');
});

test('zonedMidnightToUtc: DST-change dates', () => {
  // US spring forward 2026-03-08 at 02:00 local: midnight is still PST (−8).
  assert.equal(iso(zonedMidnightToUtc('2026-03-08', 'America/Los_Angeles')), '2026-03-08T08:00:00.000Z');
  // The day after is PDT (−7).
  assert.equal(iso(zonedMidnightToUtc('2026-03-09', 'America/Los_Angeles')), '2026-03-09T07:00:00.000Z');
  // US fall back 2026-11-01 at 02:00 local: midnight is still PDT (−7), next day PST (−8).
  assert.equal(iso(zonedMidnightToUtc('2026-11-01', 'America/Los_Angeles')), '2026-11-01T07:00:00.000Z');
  assert.equal(iso(zonedMidnightToUtc('2026-11-02', 'America/Los_Angeles')), '2026-11-02T08:00:00.000Z');
  // Vancouver did not fall back in Nov 2026: stays −7 either side.
  assert.equal(iso(zonedMidnightToUtc('2026-11-02', 'America/Vancouver')), '2026-11-02T07:00:00.000Z');
  // UK clocks go forward 2026-03-29 at 01:00 GMT: midnight is GMT, next day BST.
  assert.equal(iso(zonedMidnightToUtc('2026-03-29', 'Europe/London')), '2026-03-29T00:00:00.000Z');
  assert.equal(iso(zonedMidnightToUtc('2026-03-30', 'Europe/London')), '2026-03-29T23:00:00.000Z');
});

test('zonedToUtc: times of day across a DST change', () => {
  // 03:00 PDT on spring-forward day = 10:00Z (offset changed between guess and answer).
  assert.equal(iso(zonedToUtc('2026-03-08', 'America/Los_Angeles', 3 * 3600)), '2026-03-08T10:00:00.000Z');
  // 23:59:59 on fall-back day (PST) = next day 07:59:59Z.
  assert.equal(iso(zonedToUtc('2026-11-01', 'America/Los_Angeles', 86399)), '2026-11-02T07:59:59.000Z');
});

test('isProvisional: 48h conversion-lag window measured from local midnight', () => {
  // 2026-12-20 ends at 2026-12-21T07:00Z in Vancouver; 48h later is 2026-12-23T07:00Z.
  const tz = 'America/Vancouver';
  assert.deepEqual(isProvisional('2026-12-20', '2026-12-23T06:59:00Z', tz), { provisional: true, reason: 'conversion_lag' });
  assert.deepEqual(isProvisional('2026-12-20', '2026-12-23T07:00:00Z', tz), { provisional: false, reason: null });
  // Same day still running → day_not_ended.
  assert.deepEqual(isProvisional('2026-12-20', '2026-12-21T06:59:00Z', tz), { provisional: true, reason: 'day_not_ended' });
});
