// R92: idempotent history backfill for Attribution (Google entities) and Command Center
// (metrics_daily_snapshot). Dry-run by default; pass --live to call Composio / Shopify.
//   node scripts/backfill-metrics.mjs [--live] [--from=2026-11-01] [--store=adler-house] [--force]
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { runGoogleEntitiesBackfill, listSyncStores } from '../server/metrics/syncJobs.js';
import { backfillDailySnapshots, SNAPSHOT_START } from '../server/metrics/snapshots.js';
import { getStoreConfig } from '../server/pnl/config.js';
import { dayInZone } from '../server/ads/shopify.js';

const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? true];
}));
const live = args.live === true;
const from = typeof args.from === 'string' ? args.from : SNAPSHOT_START;
const dataDir = process.env.DATA_DIR || path.resolve('data');
const db = openDatabase({ dataDir });
const stores = args.store ? [String(args.store)] : listSyncStores(db);

console.log(`[backfill] ${live ? 'LIVE' : 'dry-run'} from ${from} · stores: ${stores.join(', ') || 'none'}`);
if (!live) {
  for (const slug of stores) {
    const today = dayInZone(new Date().toISOString(), getStoreConfig(slug, db).timezone || 'UTC');
    console.log(`[backfill] ${slug}: would sync Google entities + snapshots ${from} → ${today}`);
  }
  console.log('[backfill] pass --live to run.');
  process.exit(0);
}

for (const slug of stores) {
  try {
    if (args.force) db.prepare("DELETE FROM metrics_sync_state WHERE store_slug = ? AND job = 'google_entities_backfill'").run(slug);
    console.log(`[backfill] ${slug} google entities:`, JSON.stringify(await runGoogleEntitiesBackfill(db, slug, { from })));
  } catch (err) {
    console.warn(`[backfill] ${slug} google entities failed: ${String(err?.message || err).slice(0, 200)}`);
  }
}
console.log('[backfill] snapshots:', JSON.stringify(await backfillDailySnapshots(db, { from, force: !!args.force })));
