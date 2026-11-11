import { ensureWeek } from './repo.js';

export function startPicksScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.PICKS_CRON || '').trim() === '0') return { stop() {} };
  const timer = setInterval(() => {
    try { ensureWeek(db); } catch (error) { console.error('AI picks refresh failed', error?.message || error); }
  }, 24 * 60 * 60 * 1000);
  timer.unref?.();
  return { stop() { clearInterval(timer); } };
}
