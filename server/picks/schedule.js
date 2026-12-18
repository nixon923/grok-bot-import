import { autoFillShelf } from './repo.js';

const JOB = 'picks_shelf';
// R95: the per-store 3-day / 7-day rule lives in autoFillShelf; check every 6 h.
const DUE_AFTER_MS = 6 * 60 * 60 * 1000;
const POLL_MS = 30 * 60 * 1000;            // 30 minutes
const BOOT_DELAY_MS = 60 * 1000;           // 60 seconds

// Exported for testing: runs the job if it hasn't run in the last 23 hours.
// runners: { picks_shelf: (db) => void }  (injected for tests)
export function runDue(db, now, runners) {
  const row = db.prepare('SELECT last_run_at FROM job_runs WHERE job = ?').get(JOB);
  if (row) {
    const lastRun = Date.parse(row.last_run_at);
    if (Number.isFinite(lastRun) && now.getTime() - lastRun < DUE_AFTER_MS) return false; // not due yet
  }
  // Record on start so a crash loop can't re-run it every boot.
  db.prepare('INSERT OR REPLACE INTO job_runs (job, last_run_at) VALUES (?, ?)').run(JOB, now.toISOString());
  try {
    runners[JOB](db);
  } catch (error) {
    console.error('AI picks shelf refresh failed', error?.message || error);
  }
  return true;
}

export function startPicksScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.PICKS_CRON || '').trim() === '0') return { stop() {} };

  const runners = { [JOB]: (d) => autoFillShelf(d) };

  const timer = setInterval(() => {
    runDue(db, new Date(), runners);
  }, POLL_MS);
  timer.unref?.();

  const boot = setTimeout(() => {
    runDue(db, new Date(), runners);
  }, BOOT_DELAY_MS);
  boot.unref?.();

  return {
    stop() {
      clearInterval(timer);
      clearTimeout(boot);
    },
  };
}
