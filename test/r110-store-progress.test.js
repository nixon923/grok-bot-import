import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays, buildCountQuery, dayKey, dayList, dayStart, streakOf, summarize, weekStart } from '../server/progress.js';

test('day boundaries are local midnight in Vancouver (whatever the offset is)', () => {
  for (const day of ['2026-01-15', '2026-03-08', '2026-07-01', '2026-11-01', '2026-12-24']) {
    const start = dayStart(day);
    assert.equal(dayKey(start), day);
    assert.equal(dayKey(new Date(start.getTime() - 1)), addDays(day, -1));
  }
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(weekStart('2026-12-24'), '2026-12-21');
  assert.equal(weekStart('2026-12-27'), '2026-12-21');
});

test('one GraphQL query with active, draft and two counts per day', () => {
  const days = dayList('2026-12-24', 3);
  const q = buildCountQuery(days);
  assert.match(q, /active: productsCount\(query: "status:active"\)/);
  assert.match(q, /draft: productsCount\(query: "status:draft"\)/);
  const from = dayStart('2026-12-24').toISOString();
  const to = dayStart('2026-12-25').toISOString();
  assert.ok(q.includes(`a2: productsCount(query: "status:active published_at:>='${from}' published_at:<'${to}'")`));
  assert.ok(q.includes(`c0: productsCount(query: "created_at:>='${dayStart('2026-12-22').toISOString()}'`));
});

test('streak counts back from today, or yesterday when today is still 0', () => {
  assert.equal(streakOf([0, 3, 2, 5]), 3);
  assert.equal(streakOf([1, 3, 2, 0]), 3);
  assert.equal(streakOf([1, 0, 2, 0]), 1);
  assert.equal(streakOf([0, 0]), 0);
});

test('summarize: today, week, drafts, history line and pace', () => {
  const days = dayList('2026-12-24', 5); // Sun 20 .. Thu 24; week starts Mon 21
  const s = summarize({
    days,
    counts: { active: 700, draft: 90, activated: [10, 0, 5, 5, 20], created: [30, 0, 0, 10, 4] },
    snaps: { '2026-12-20': 655 },
  });
  assert.equal(s.activated_today, 20);
  assert.equal(s.activated_week, 30);
  assert.equal(s.imported_today, 4);
  assert.equal(s.imported_week, 14);
  assert.equal(s.draft, 90);
  assert.equal(s.streak, 3);
  assert.equal(s.best_day, 10);
  assert.deepEqual(s.series.map((p) => p.active), [655, 670, 675, 680, 700]);
  assert.equal(s.left, 700);
  assert.equal(s.next_milestone, 800);
  assert.equal(s.pct, 50);
  assert.ok(s.days_to_goal > 0);
});
