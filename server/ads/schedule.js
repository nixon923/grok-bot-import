// Hourly ads sync scheduler, modelled on server/spy/schedule.js.
// Full sync behaviour arrives with the sync module; the shape is stable from M0.
export function startAdsScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.ADS_CRON || '').trim() === '0') return { stop() {} };
  let tickFn = null;
  async function tick() {
    if (!tickFn) {
      try {
        const { scheduledTick } = await import('./sync.js');
        tickFn = scheduledTick;
      } catch {
        return; // sync module not built yet
      }
    }
    try {
      await tickFn(db);
    } catch (error) {
      console.error('Ads sync failed', error?.message || error);
    }
  }
  const timer = setInterval(tick, 60 * 60 * 1000);
  timer.unref?.();
  const boot = setTimeout(tick, 5000);
  boot.unref?.();
  return {
    stop() {
      clearInterval(timer);
      clearTimeout(boot);
    },
  };
}
