import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDatabase } from '../server/db.js';
import { runDue as picksRunDue } from '../server/picks/schedule.js';
import { runDue as spyRunDue } from '../server/spy/schedule.js';

function tmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r46sched-'));
  return openDatabase({ dataDir: dir });
}

// --- Picks scheduler ---

test('R46 Schedule picks: runs when never recorded', (t) => {
  const db = tmpDb();
  let ran = false;
  const runners = { picks_shelf: () => { ran = true; } };
  picksRunDue(db, new Date('2026-12-02T12:00:00Z'), runners);
  assert.ok(ran, 'must run when no job_runs row exists');
  db.close();
});

test('R46 Schedule picks: not due when last run was 1 hour ago', (t) => {
  const db = tmpDb();
  const now = new Date('2026-12-02T12:00:00Z');
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  db.prepare('INSERT OR REPLACE INTO job_runs (job, last_run_at) VALUES (?, ?)').run('picks_shelf', oneHourAgo);
  let ran = false;
  const runners = { picks_shelf: () => { ran = true; } };
  picksRunDue(db, now, runners);
  assert.ok(!ran, 'must NOT run when last run was only 1 hour ago');
  db.close();
});

test('R46 Schedule picks: due after 24 hours', (t) => {
  const db = tmpDb();
  const now = new Date('2026-12-02T12:00:00Z');
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  db.prepare('INSERT OR REPLACE INTO job_runs (job, last_run_at) VALUES (?, ?)').run('picks_shelf', yesterday);
  let ran = false;
  const runners = { picks_shelf: () => { ran = true; } };
  picksRunDue(db, now, runners);
  assert.ok(ran, 'must run after 24 hours');
  db.close();
});

test('R46 Schedule picks: failing runner still records last_run_at and does not throw', (t) => {
  const db = tmpDb();
  const now = new Date('2026-12-02T12:00:00Z');
  const runners = { picks_shelf: () => { throw new Error('simulated failure'); } };
  assert.doesNotThrow(() => picksRunDue(db, now, runners));
  const row = db.prepare('SELECT last_run_at FROM job_runs WHERE job = ?').get('picks_shelf');
  assert.ok(row, 'job_runs row must exist even after failure');
  db.close();
});

// --- Spy scheduler ---

test('R46 Schedule spy: runs when never recorded', async (t) => {
  const db = tmpDb();
  let ran = false;
  const runners = { spy_refresh: async () => { ran = true; }, picks_shelf: () => {} };
  await spyRunDue(db, new Date('2026-12-02T12:00:00Z'), runners);
  assert.ok(ran, 'spy must run when no job_runs row exists');
  db.close();
});

test('R46 Schedule spy: not due when run 1h ago', async (t) => {
  const db = tmpDb();
  const now = new Date('2026-12-02T12:00:00Z');
  db.prepare('INSERT OR REPLACE INTO job_runs (job, last_run_at) VALUES (?, ?)').run('spy_refresh', new Date(now - 3600000).toISOString());
  let ran = false;
  const runners = { spy_refresh: async () => { ran = true; }, picks_shelf: () => {} };
  await spyRunDue(db, now, runners);
  assert.ok(!ran, 'spy must NOT run when only 1h ago');
  db.close();
});

test('R46 Schedule spy: due after 24h', async (t) => {
  const db = tmpDb();
  const now = new Date('2026-12-02T12:00:00Z');
  db.prepare('INSERT OR REPLACE INTO job_runs (job, last_run_at) VALUES (?, ?)').run('spy_refresh', new Date(now - 24 * 3600 * 1000).toISOString());
  let ran = false;
  const runners = { spy_refresh: async () => { ran = true; }, picks_shelf: () => {} };
  await spyRunDue(db, now, runners);
  assert.ok(ran, 'spy must run after 24h');
  db.close();
});

test('R46 Schedule spy: picks_shelf runs after spy_refresh', async (t) => {
  const db = tmpDb();
  const order = [];
  const runners = {
    spy_refresh: async () => { order.push('spy'); },
    picks_shelf: () => { order.push('picks'); },
  };
  await spyRunDue(db, new Date('2026-12-02T12:00:00Z'), runners);
  assert.deepEqual(order, ['spy', 'picks'], 'picks_shelf must run after spy_refresh');
  db.close();
});

test('R46 Schedule spy: failing runner still records and does not throw', async (t) => {
  const db = tmpDb();
  const runners = {
    spy_refresh: async () => { throw new Error('spy failure'); },
    picks_shelf: () => {},
  };
  await assert.doesNotReject(() => spyRunDue(db, new Date('2026-12-02T12:00:00Z'), runners));
  const row = db.prepare('SELECT last_run_at FROM job_runs WHERE job = ?').get('spy_refresh');
  assert.ok(row, 'job_runs row must exist after failure');
  db.close();
});
