// R85: every store that has a tracking_config row (created automatically per store).
export function trackingSlugs(db) {
  try {
    return db.prepare('SELECT store_slug FROM tracking_config ORDER BY store_slug').all().map((r) => r.store_slug);
  } catch {
    return [];
  }
}

// R88: once per boot, per store — requeue rows stuck on the R84 upload bugs.
export async function runTrackingStartupRecovery(db) {
  let recover;
  try {
    ({ recoverStuckUploads: recover } = await import('./queue.js'));
  } catch {
    return;
  }
  for (const slug of trackingSlugs(db)) {
    try {
      recover(db, slug);
    } catch (err) {
      console.error(`[tracking] recovery ${slug} failed:`, err?.message || err);
    }
  }
  // R102: once per store, queue past Google-click orders held for cookie consent (full data).
  try {
    const { runGoogleFullSendBoot } = await import('./consentRepair.js');
    await runGoogleFullSendBoot(db);
  } catch (err) {
    console.error('[tracking] R102 full send failed:', err?.message || err);
  }
  // R103: once per store, queue past no-click and Shop-app orders hashed-only (email / phone).
  try {
    const { runGoogleAllOrdersBoot } = await import('./allOrders.js');
    await runGoogleAllOrdersBoot(db);
  } catch (err) {
    console.error('[tracking] R103 all-orders send failed:', err?.message || err);
  }
}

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
    for (const slug of trackingSlugs(db)) {
      try {
        // R108: wait for a full batch (fewer Composio calls); manual runs send at once.
        await runQueueFn(db, slug, { batchWait: true });
      } catch (err) {
        console.error(`[tracking-cron] queue run failed for ${slug}:`, err?.message || err);
      }
      // R68: Meta CAPI queue (own try/catch — never blocks Google)
      try {
        const { runMetaQueue } = await import('./metaCapi.js');
        await runMetaQueue(db, slug);
      } catch (metaErr) {
        console.error(`[tracking-cron] meta queue failed for ${slug}:`, metaErr?.message || metaErr);
      }
    }
  }

  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref?.();
  return {
    stop() { clearInterval(timer); },
  };
}

// R57: Daily reconciliation scheduler.
// Gated by TRACKING_RECON_ENABLED env var — off by default.
// Tick every 15 min. Per store: run yesterday (ads tz) once local time ≥ 07:00
// if no ok|warn row exists. Also fill missed days of the last 3.
export function startTrackingReconScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  const flag = (process.env.TRACKING_RECON_ENABLED || '').trim();
  if (!flag || flag === '0') return { stop() {} };

  const INTERVAL_MS = 15 * 60 * 1000;
  let reconFn = null;

  function dateAdd(dateStr, days) {
    const d = new Date(`${dateStr}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  async function tick() {
    if (!reconFn) {
      try {
        const mod = await import('./recon.js');
        reconFn = mod.runRecon;
      } catch {
        return;
      }
    }

    // Dynamic imports for timezone + account
    const { getAccount, yesterdayIn } = await import('../ads/sync.js');
    const { storeTimeZone } = await import('./recon.js');
    const { dayInZone } = await import('../ads/shopify.js');

    for (const slug of trackingSlugs(db)) {
      try {
        const account = getAccount(db, slug);
        const adsTz = storeTimeZone(slug, account, db);

        // Check if local time ≥ 07:00 in the ads tz
        const nowIso = new Date().toISOString();
        const localHour = parseInt(new Intl.DateTimeFormat('en-US', {
          timeZone: adsTz, hour: 'numeric', hour12: false,
        }).format(new Date()), 10);
        if (localHour < 7) continue;

        const yesterday = yesterdayIn(adsTz);

        // Run yesterday + last 3 missed days
        const datesToCheck = [yesterday];
        for (let i = 1; i <= 3; i++) datesToCheck.push(dateAdd(yesterday, -i));

        for (const date of datesToCheck) {
          const existing = db.prepare(
            `SELECT status FROM tracking_recon_daily WHERE store_slug = ? AND date = ? AND status IN ('ok', 'warn')`,
          ).get(slug, date);
          if (existing) continue;

          await reconFn(db, slug, date);
        }
      } catch (err) {
        console.error(`[tracking-recon] recon failed for ${slug}:`, err?.message || err);
      }
    }
  }

  const timer = setInterval(tick, INTERVAL_MS);
  timer.unref?.();
  return {
    stop() { clearInterval(timer); },
  };
}
