// P&L daily run scheduler. Runs every 10 minutes; processes yesterday for each store.
import { dayInZone } from '../ads/shopify.js';
import { getStores } from './config.js';

/** Returns 'YYYY-MM-DD' for N days ago in the given timezone. */
function daysAgoIn(n, timezone) {
  const d = new Date(Date.now() - n * 86400 * 1000);
  return dayInZone(d.toISOString(), timezone || 'UTC');
}

/** True if current local time in timezone is past 00:05 (early provisional pass). */
function isPastMidnight5(timezone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      hour: 'numeric',
      minute: 'numeric',
      hour12: false,
    }).formatToParts(new Date());
    const h = parseInt(parts.find((p) => p.type === 'hour')?.value ?? 0, 10);
    const m = parseInt(parts.find((p) => p.type === 'minute')?.value ?? 0, 10);
    return h > 0 || (h === 0 && m >= 5);
  } catch {
    return true;
  }
}

/**
 * Check if a stable (non-provisional) live-ok run already exists for (store, date).
 * A run is provisional if it was done within 65 min of midnight (i.e., within 70 min from now
 * we consider it stable).
 * R67: allow overwrite of provisional runs (< 65 min after midnight).
 */
function hasStableOkRun(db, store, date) {
  const row = db
    .prepare(
      `SELECT id, finished_at FROM pnl_runs WHERE store = ? AND date = ? AND mode = 'live' AND status = 'ok' ORDER BY finished_at DESC LIMIT 1`,
    )
    .get(store, date);
  if (!row) return false;
  if (!row.finished_at) return true;
  // If the run finished within the last 70 min, treat it as provisional — allow re-run
  // (Gives the 00:05 provisional run a chance to be overwritten at 01:00)
  const finishedMs = new Date(row.finished_at).getTime();
  return (Date.now() - finishedMs) > 70 * 60 * 1000;
}

/** R105: once per local day per store, force-refresh the last 7 days so late refunds are picked up. */
async function recheckLastWeek(db, cfg, refresh) {
  const timezone = cfg.timezone || 'UTC';
  const today = daysAgoIn(0, timezone);
  const key = `refund_recheck_${cfg.slug}`;
  const done = db.prepare(`SELECT detail FROM metrics_backfill_state WHERE key = ?`).get(key);
  if (done?.detail === today) return;
  const stats = await refresh(db, { slug: cfg.slug, from: daysAgoIn(7, timezone), to: daysAgoIn(1, timezone), force: true });
  if (stats?.errors > 0) return; // try again next tick
  db.prepare(
    `INSERT OR REPLACE INTO metrics_backfill_state (key, done_at, detail) VALUES (?, ?, ?)`,
  ).run(key, new Date().toISOString(), today);
}

export async function tick(db, deps = {}) {
  if (!deps.skipEnabledCheck && (!process.env.PNL_ENABLED || process.env.PNL_ENABLED.trim() !== '1')) return;

  const runDay = deps.runDay || (await import('./run.js')).runDay;
  const refresh = deps.refreshShopDays || (await import('../metrics/shopDay.js')).refreshShopDays;
  const stores = deps.stores || getStores(db);

  for (const cfg of stores) {
    const timezone = cfg.timezone || 'UTC';
    // Try yesterday + 2 days back (to catch any missed runs)
    for (let n = 1; n <= 3; n++) {
      const date = daysAgoIn(n, timezone);
      // R67: allow after 00:05 (was 00:30) for the first provisional pass
      if (n === 1 && !isPastMidnight5(timezone)) continue;

      // R67: skip the P&L run only if a stable (non-provisional) run exists
      if (!hasStableOkRun(db, cfg.slug, date)) {
        try {
          await runDay(db, cfg.slug, date, { dryRun: false });
          console.log(`[pnl/schedule] completed ${cfg.slug} ${date}`);
        } catch (err) {
          console.error(`[pnl/schedule] ${cfg.slug} ${date} failed:`, err?.message || err);
        }
      }

      // R70/R105: refresh metrics_shop_daily for the last 3 days even when the P&L run is stable
      // (provisional admin_live rows must become final).
      try {
        await refresh(db, { slug: cfg.slug, from: date, to: date, force: false });
      } catch (err) {
        console.error(`[pnl/schedule] refreshShopDay ${cfg.slug} ${date} failed:`, err?.message || err);
      }
    }

    try {
      await recheckLastWeek(db, cfg, refresh);
    } catch (err) {
      console.error(`[pnl/schedule] refund recheck ${cfg.slug} failed:`, err?.message || err);
    }
  }
}

/**
 * Start the P&L scheduler. Runs every 10 minutes.
 * Returns { stop() }.
 */
export function startPnlScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if (process.env.PNL_CRON === '0') return { stop() {} };

  let running = false;
  async function safeTick() {
    if (running) return;
    running = true;
    try {
      await tick(db);
    } catch (err) {
      console.error('[pnl/schedule] tick error:', err?.message || err);
    } finally {
      running = false;
    }
  }

  const timer = setInterval(safeTick, 10 * 60 * 1000);
  timer.unref?.();

  // Boot delay: 90 seconds so other systems init first
  const boot = setTimeout(safeTick, 90_000);
  boot.unref?.();

  return {
    stop() {
      clearInterval(timer);
      clearTimeout(boot);
    },
  };
}
