import './silence.js';
import { createApp } from './app.js';
import { setComposioMeterDb } from './composioMeter.js';
import { openDatabase, getSetting, setSetting } from './db.js';
import { copyMode } from './settings.js';
import { startSpyScheduler } from './spy/schedule.js';
import { startPicksScheduler } from './picks/schedule.js';
import { startAdsScheduler } from './ads/schedule.js';
import { startCsScheduler } from './cs/schedule.js';
import { startTrackingQueueScheduler, startTrackingReconScheduler, runTrackingStartupRecovery } from './tracking/schedule.js';
import { startPnlScheduler } from './pnl/schedule.js';
import { startShopBackfillJob, startRefundsBackfillJob } from './metrics/shopDay.js';
import { startMetricsSyncScheduler } from './metrics/syncJobs.js';
import { startFunnelMaintenanceJob } from './tracking/funnelMaintenance.js';
import { initFxRates } from './fxRates.js';
import { requoteAllUnpushed } from './storeSettings.js';
import { startAutoRetry } from './importv2/autoRetry.js';

const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  console.error('MOAR Import needs Node.js 22 or newer (built-in SQLite).');
  process.exit(1);
}

const db = openDatabase();
setComposioMeterDb(db);

// R64: initialise live FX rates (applies stored rate immediately; fetches if stale).
const fxSchedule = initFxRates(db);

const app = createApp(db);

// R64 one-time migration: re-cost all unpushed Review listings with the new fee formula.
if (getSetting(db, 'r64_recost_done') !== 'done') {
  try {
    const updated = requoteAllUnpushed(db);
    setSetting(db, 'r64_recost_done', 'done');
    console.log(`[r64] re-costed ${updated} unpushed listings on startup`);
  } catch (err) {
    console.error('[r64] startup re-cost failed:', err.message);
  }
}

// Failed imports on a passing error (rate limit, outage, restart) retry on their own: 5 min, 30 min, 2 h.
const stopAutoRetry = app.locals.importRetryHandlers ? startAutoRetry(db, app.locals.importRetryHandlers) : () => {};
const spySchedule = startSpyScheduler(db);
const picksSchedule = startPicksScheduler(db);
const adsSchedule = startAdsScheduler(db);
const csSchedule = startCsScheduler(db);
runTrackingStartupRecovery(db).catch((err) => console.error('[tracking] startup recovery failed:', err?.message || err));
const trackingQueueSchedule = startTrackingQueueScheduler(db);
const trackingReconSchedule = startTrackingReconScheduler(db);
const pnlSchedule = startPnlScheduler(db);
startShopBackfillJob(db);
startRefundsBackfillJob(db);
const metricsSyncSchedule = startMetricsSyncScheduler(db);
const funnelMaintenanceJob = startFunnelMaintenanceJob(db);
if (process.env.IMPORT_V2_MOCK !== '1') {
  // R87: recover jobs left on "pushing" by a restart, then watch for stuck pushes every minute.
  import('./importv2/shopifyPush.js').then(({ startPushWatchdog }) => startPushWatchdog(db)).catch(() => {});
}
const port = Number(process.env.PORT) || 4317;
const server = app.listen(port, '0.0.0.0', () => {
  console.log(`MOAR Import API  http://127.0.0.1:${port}`);
  console.log(`Health           http://127.0.0.1:${port}/health`);
  console.log(`Bot docs         http://127.0.0.1:${port}/docs`);
  console.log(`Copy mode        ${copyMode(db)}`);
  console.log(`Admin password   ${(process.env.ADMIN_PASSWORD || '').trim() ? 'on' : 'off'}`);
});

function shutdown() {
  stopAutoRetry();
  fxSchedule.stop();
  spySchedule.stop();
  picksSchedule.stop();
  adsSchedule.stop();
  csSchedule.stop();
  trackingQueueSchedule.stop();
  trackingReconSchedule.stop();
  pnlSchedule.stop();
  metricsSyncSchedule.stop();
  funnelMaintenanceJob.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
