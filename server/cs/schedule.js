// Daily support run at SUPPORT_CRON_HOUR (default 07:00) America/Vancouver,
// with an optional second hour. Modelled on server/ads/schedule.js: no-op in
// tests, SUPPORT_CRON=0 turns it off, boot run only when SUPPORT_RUN_ON_BOOT=1.
export function startCsScheduler(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.SUPPORT_CRON || '').trim() === '0') return { stop() {} };

  const hours = new Set([clampHour(process.env.SUPPORT_CRON_HOUR, 7)]);
  const second = (process.env.SUPPORT_CRON_HOUR2 || '').trim();
  if (second !== '') hours.add(clampHour(second, 19));

  // Gemini takes over tickets that waited past SUPPORT_CLAUDE_FALLBACK_MINUTES. Idempotent.
  async function fallback() {
    try {
      const { runClaudeFallback } = await import('./claudeQueue.js');
      // Autopilot sends these later from its own tick (after the hold window).
      await runClaudeFallback(db);
    } catch (error) {
      console.error('Support Claude fallback failed', error?.message || error);
    }
  }
  const fallbackTimer = setInterval(fallback, 5 * 60 * 1000);
  fallbackTimer.unref?.();

  // Send-later: sends replies a human approved and scheduled, once due and unchanged. Idempotent.
  let sending = false;
  async function scheduledSends() {
    if (sending) return;
    sending = true;
    try {
      const { runScheduledSends } = await import('./scheduledSend.js');
      await runScheduledSends(db);
    } catch (error) {
      console.error('Support scheduled sends failed', error?.message || error);
    } finally {
      sending = false;
    }
  }
  const scheduledTimer = setInterval(scheduledSends, 5 * 60 * 1000);
  scheduledTimer.unref?.();

  // v5 Autopilot: drafts of the kinds you picked, past the hold window, per-store switch. Idempotent.
  let piloting = false;
  async function autopilot() {
    if (piloting) return;
    piloting = true;
    try {
      const { runAutopilot } = await import('./autoSend.js');
      await runAutopilot(db);
    } catch (error) {
      console.error('Support autopilot failed', error?.message || error);
    } finally {
      piloting = false;
    }
  }
  const autopilotTimer = setInterval(autopilot, 3 * 60 * 1000);
  autopilotTimer.unref?.();

  let lastKey = '';
  async function runNow(reason) {
    await fallback();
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

  // Polling pulls and drafts only (newest 2 days, max 200 threads). It never sends.
  // R99: the interval is the desk setting "Check email every" (Support settings), read
  // live each minute; unset = SUPPORT_POLL_MINUTES, else every 3 hours. 0 = off. Skipped in mock mode.
  let polling = false;
  let lastPollAt = Date.now();
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      await fallback();
      const { runMailbox, mailboxRunning } = await import('./run.js');
      const { supportMockEnabled } = await import('./mock.js');
      const { listCsStores, mailboxSlugFor } = await import('./schema.js');
      if (supportMockEnabled()) return;
      const owners = new Set(listCsStores(db).filter((s) => s.enabled).map((s) => mailboxSlugFor(s)));
      for (const mailbox of owners) {
        if (mailboxRunning(mailbox)) continue;
        const connected = db.prepare('SELECT refresh_token_enc FROM cs_gmail_accounts WHERE store_slug = ?').get(mailbox);
        if (!connected?.refresh_token_enc) continue;
        // One mailbox failing must not stop the others, or the order emails below.
        try { await runMailbox(db, mailbox, { newerThanDays: 2, poll: true }); } catch (error) { console.error('Support poll failed', mailbox, error?.message || error); }
      }
      // v5: medium-risk orders get one "we've received your order" email (per-store switch).
      const { scanOrderChecks } = await import('./orderCheck.js');
      await scanOrderChecks(db);
    } catch (error) {
      console.error('Support poll failed', error?.message || error);
    } finally {
      polling = false;
    }
  }
  async function pollTick() {
    try {
      const { pollMinutes } = await import('./deskSettings.js');
      if (!shouldPoll(pollMinutes(db), lastPollAt, Date.now())) return;
      lastPollAt = Date.now();
      await poll();
    } catch (error) {
      console.error('Support poll tick failed', error?.message || error);
    }
  }
  const pollTimer = setInterval(pollTick, 60 * 1000);
  pollTimer?.unref?.();
  const boot = setTimeout(() => {
    if ((process.env.SUPPORT_RUN_ON_BOOT || '').trim() === '1') runNow('boot');
  }, 5000);
  boot.unref?.();
  return {
    stop() {
      clearInterval(timer);
      clearInterval(fallbackTimer);
      clearInterval(scheduledTimer);
      clearInterval(autopilotTimer);
      if (pollTimer) clearInterval(pollTimer);
      clearTimeout(boot);
    },
  };
}

// True when a check is due: interval on (minutes > 0) and that long since the last one.
export function shouldPoll(minutes, lastAt, now) {
  return Number(minutes) > 0 && now - lastAt >= Number(minutes) * 60 * 1000;
}

function clampHour(value, fallback) {
  const n = Number(String(value ?? '').trim());
  return Number.isInteger(n) && n >= 0 && n <= 23 ? n : fallback;
}

export function pollInterval(value) {
  const raw = String(value ?? '').trim();
  if (raw === '') return 15;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(5, Math.floor(n));
}
