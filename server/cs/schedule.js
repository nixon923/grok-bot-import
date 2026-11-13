// Daily support run at SUPPORT_CRON_HOUR (default 07:00) America/Vancouver,
// with an optional second hour. Modelled on server/ads/schedule.js: no-op in
// tests, SUPPORT_CRON=0 turns it off, boot run only when SUPPORT_RUN_ON_BOOT=1.
export function startCsScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.SUPPORT_CRON || '').trim() === '0') return { stop() {} };

  const hours = new Set([clampHour(process.env.SUPPORT_CRON_HOUR, 7)]);
  const second = (process.env.SUPPORT_CRON_HOUR2 || '').trim();
  if (second !== '') hours.add(clampHour(second, 19));

  let lastKey = '';
  async function runNow(reason) {
    try {
      const { runAllStores } = await import('./run.js');
      await runAllStores(db);
    } catch (error) {
      console.error(`Support run (${reason}) failed`, error?.message || error);
    }
  }

  async function tick() {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Vancouver', hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
    }).formatToParts(new Date());
    const get = (type) => parts.find((p) => p.type === type)?.value || '';
    const hour = Number(get('hour')) % 24;
    if (!hours.has(hour)) return;
    const key = `${get('year')}-${get('month')}-${get('day')}T${hour}`;
    if (key === lastKey) return; // already ran this hour today
    lastKey = key;
    await runNow('scheduled');
  }

  const timer = setInterval(tick, 5 * 60 * 1000);
  timer.unref?.();
  const boot = setTimeout(() => {
    if ((process.env.SUPPORT_RUN_ON_BOOT || '').trim() === '1') runNow('boot');
  }, 5000);
  boot.unref?.();
  return {
    stop() {
      clearInterval(timer);
      clearTimeout(boot);
    },
  };
}

function clampHour(value, fallback) {
  const n = Number(String(value ?? '').trim());
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : fallback;
}
