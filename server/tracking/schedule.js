// Optional 15-minute queue runner for server-side conversion tracking.
// Gated by TRACKING_QUEUE_CRON env var — off by default.
// Set TRACKING_QUEUE_CRON=1 (or any non-empty, non-'0' value) to enable.
// Respects per-store Enabled, Live vs validate-only, and kill switch — same as runQueue.
export function startTrackingQueueScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  const flag = (process.env.TRACKING_QUEUE_CRON || '').trim();
  if (!flag || flag === '0') return { stop() {} };

  const INTERVAL_MS = 15 * 60 * 1000;
  let runQueueFn = null;

  async function tick() {
    if (!runQueueFn) {
      try {
        const { runQueue } = await import('./queue.js');
        runQueueFn = runQueue;
      } catch {
        return;
      }
    }
    for (const slug of ['adler-house', 'adler-bay']) {
      try {
        await runQueueFn(db, slug);
      } catch (err) {
        console.error(`[tracking-cron] queue run failed for ${slug}:`, err?.message || err);
      }
    }
  }

  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref?.();
  return {
    stop() { clearInterval(timer); },
  };
}
