import { refreshEnabledStores } from './repo.js';

export function startSpyScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.SPY_CRON || '').trim() === '0') return { stop() {} };
  const hours = Number(process.env.SPY_INTERVAL_HOURS);
  const interval = (Number.isFinite(hours) && hours > 0 ? hours : 24) * 60 * 60 * 1000;
  const timer = setInterval(() => {
    refreshEnabledStores(db).catch((error) => {
      console.error('Spy refresh failed', error?.message || error);
    });
  }, interval);
  timer.unref?.();
  return { stop() { clearInterval(timer); } };
}
