import { ensureShelf } from './repo.js';

export function startPicksScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.PICKS_CRON || '').trim() === '0') return { stop() {} };
  const timer = setInterval(() => {
    try { ensureShelf(db); } catch (error) { console.error('AI picks shelf refresh failed', error?.message || error); }
  }, 24 * 60 * 60 * 1000);
  timer.unref?.();
  return { stop() { clearInterval(timer); } };
}
