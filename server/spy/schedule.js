import { refreshEnabledStores, refreshUncrawledStores } from './repo.js';
import { autoFillShelf } from '../picks/repo.js';

const JOB = 'spy_refresh';
const DUE_AFTER_MS = 23 * 60 * 60 * 1000; // 23 hours
const POLL_MS = 30 * 60 * 1000;            // 30 minutes
const BOOT_DELAY_MS = 60 * 1000;           // 60 seconds

// Exported for testing: runs the job if it hasn't run in the last 23 hours.
// runners: { spy_refresh: async (db) => void, picks_shelf: (db) => void }
export async function runDue(db, now, runners) {
  const row = db.prepare('SELECT last_run_at FROM job_runs WHERE job = ?').get(JOB);
  if (row) {
    const lastRun = Date.parse(row.last_run_at);
    if (Number.isFinite(lastRun) && now.getTime() - lastRun < DUE_AFTER_MS) return false; // not due yet
  }
  // Record on start so a crash loop can't re-run it every boot.
  db.prepare('INSERT OR REPLACE INTO job_runs (job, last_run_at) VALUES (?, ?)').run(JOB, now.toISOString());
  try {
    await runners[JOB](db);
  } catch (error) {
    console.error('Spy refresh failed', error?.message || error);
  }
  // Picks shelf runs after spy refresh finishes (spy first, then ensureShelf).
  if (runners.picks_shelf) {
    try {
      runners.picks_shelf(db);
    } catch (error) {
      console.error('AI picks shelf refresh (post-spy) failed', error?.message || error);
    }
  }
  return true;
}

export function startSpyScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.SPY_CRON || '').trim() === '0') return { stop() {} };

  const runners = {
    [JOB]: (d) => refreshEnabledStores(d, { concurrency: 1 }),
    picks_shelf: (d) => autoFillShelf(d),
  };

  const timer = setInterval(() => {
    runDue(db, new Date(), runners).catch((error) => {
      console.error('Spy schedule poll failed', error?.message || error);
    });
  }, POLL_MS);
  timer.unref?.();

  const boot = setTimeout(() => {
    // Boot-time: baseline crawl for new stores first, then check due.
    refreshUncrawledStores(db, { concurrency: 1 }).catch((error) => {
      console.error('Spy baseline crawl failed', error?.message || error);
    });
    runDue(db, new Date(), runners).catch((error) => {
      console.error('Spy boot-time due check failed', error?.message || error);
    });
  }, BOOT_DELAY_MS);
  boot.unref?.();

  return {
    stop() {
      clearInterval(timer);
      clearTimeout(boot);
    },
  };
}
