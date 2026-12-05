import './silence.js';
import { createApp } from './app.js';
import { openDatabase } from './db.js';
import { copyMode } from './settings.js';
import { startSpyScheduler } from './spy/schedule.js';
import { startPicksScheduler } from './picks/schedule.js';
import { startAdsScheduler } from './ads/schedule.js';
import { startCsScheduler } from './cs/schedule.js';
import { startTrackingQueueScheduler, startTrackingReconScheduler } from './tracking/schedule.js';
import { startPnlScheduler } from './pnl/schedule.js';

const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  console.error('MOAR Import needs Node.js 22 or newer (built-in SQLite).');
  process.exit(1);
}

const db = openDatabase();
const app = createApp(db);
const spySchedule = startSpyScheduler(db);
const picksSchedule = startPicksScheduler(db);
const adsSchedule = startAdsScheduler(db);
const csSchedule = startCsScheduler(db);
const trackingQueueSchedule = startTrackingQueueScheduler(db);
const trackingReconSchedule = startTrackingReconScheduler(db);
const pnlSchedule = startPnlScheduler(db);
const port = Number(process.env.PORT) || 4317;
const server = app.listen(port, '0.0.0.0', () => {
  console.log(`MOAR Import API  http://127.0.0.1:${port}`);
  console.log(`Health           http://127.0.0.1:${port}/health`);
  console.log(`Bot docs         http://127.0.0.1:${port}/docs`);
  console.log(`Copy mode        ${copyMode(db)}`);
  console.log(`Admin password   ${(process.env.ADMIN_PASSWORD || '').trim() ? 'on' : 'off'}`);
});

function shutdown() {
  spySchedule.stop();
  picksSchedule.stop();
  adsSchedule.stop();
  csSchedule.stop();
  trackingQueueSchedule.stop();
  trackingReconSchedule.stop();
  pnlSchedule.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
