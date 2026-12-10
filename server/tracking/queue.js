// Upload queue processor for server-side conversion tracking.
// Runs validate_only first; goes live only when config.live = 1 and kill_switch = 0.
// Exponential backoff; drops rows after 90 days since click.
import { executeTracking, buildConversionPayload, buildAdjustmentPayload } from './composio.js';
import { composioGoogleAdsAccount } from '../ads/composioMcp.js';

// Backoff intervals in ms: 15m, 1h, 4h, 24h, 48h
const BACKOFF_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000, 48 * 60 * 60_000];
const MAX_RETRIES = BACKOFF_MS.length;
const MAX_AGE_DAYS = 90;

// Exported for testing.
export function nextRetryAt(retries) {
  const delay = BACKOFF_MS[Math.min(retries, BACKOFF_MS.length - 1)];
  return new Date(Date.now() + delay).toISOString();
}

export function getTrackingConfig(db, slug) {
  return db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get(slug) || null;
}

function isExpired(row) {
  if (!row.created_at) return false;
  const ageMs = Date.now() - new Date(row.created_at).getTime();
  return ageMs > MAX_AGE_DAYS * 86_400_000;
}

function adsAccountFor(db, slug) {
  return db.prepare('SELECT * FROM ads_accounts WHERE store_slug = ? AND channel = ?').get(slug, 'google') || {};
}

// Composio can return `data` as a JSON string; normalise it once so every check
// (and every error message) sees the same object.
function asObject(data) {
  if (typeof data === 'string') {
    try { return JSON.parse(data); } catch { return { raw: data }; }
  }
  return data ?? {};
}

// Check partial_failure_error in Composio response data.
// Returns 'rejected' for permanent errors, 'retrying' for transient, or null if no error.
function checkPartialFailure(data) {
  // Parse string data if Composio returned it as a string
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return null; }
  }
  if (!data) return null;
  const pfe = data.partial_failure_error || data.partialFailureError;
  if (!pfe) return null;
  const msg = typeof pfe === 'string' ? pfe : JSON.stringify(pfe);
  // DUPLICATE_ORDER_ID / "already exists" → treat as accepted (safe dedupe)
  if (/DUPLICATE_ORDER_ID|already exists/i.test(msg)) return 'accepted';
  // TOO_RECENT_CLICK / CLICK_NOT_FOUND are transient
  if (/TOO_RECENT_CLICK|CLICK_NOT_FOUND/i.test(msg)) return 'retrying';
  // CONVERSION_PRECEDES_EVENT → fixable, retry
  if (/CONVERSION_PRECEDES_EVENT/i.test(msg)) return 'retrying';
  // Permanent errors.
  if (/INVALID_ARGUMENT|PERMISSION_DENIED|NOT_FOUND|UNAUTHENTICATED/i.test(msg)) {
    return 'rejected';
  }
  // Transient / rate-limit.
  return 'retrying';
}

// Process a single queue row. Returns 'accepted' | 'validated' | 'retrying' | 'rejected' | 'expired'.
export async function processQueueRow(db, row, config, fetchImpl = fetch) {
  const now = new Date().toISOString();

  if (isExpired(row)) {
    db.prepare(`UPDATE tracking_upload_queue SET status='expired', updated_at=? WHERE id=?`).run(now, row.id);
    return 'expired';
  }

  const adsAccount = adsAccountFor(db, row.store_slug);
  let composioConfig = {
    ads_customer_id: config.ads_customer_id || adsAccount.customer_id || '',
    conversion_action_id: config.conversion_action_id || '',
    composio_connected_account_id: adsAccount.composio_connected_account_id || '',
    composio_user_id: adsAccount.composio_user_id || '',
    // Per-store Google Ads Composio account for the write path (mirrors the read path).
    composio_googleads_account: composioGoogleAdsAccount(adsAccount.composio_googleads_account || '', row.store_slug),
    login_customer_id: adsAccount.login_customer_id || '',
    // R57: cart_data + customer_type config
    merchant_id: config.merchant_id || '',
    feed_country_code: config.feed_country_code || '',
    feed_language_code: config.feed_language_code || 'en',
    merchant_item_id_format: config.merchant_item_id_format || 'shopify_{country}_{product_id}_{variant_id}',
    send_cart_data: config.send_cart_data ?? 1,
    send_customer_type: config.send_customer_type ?? 1,
  };

  if (!composioConfig.ads_customer_id || !composioConfig.conversion_action_id) {
    warnRejected(row, 'Missing ads_customer_id or conversion_action_id in tracking config.');
    db.prepare(`UPDATE tracking_upload_queue SET status='rejected', error=?, updated_at=? WHERE id=?`)
      .run('Missing ads_customer_id or conversion_action_id in tracking config.', now, row.id);
    return 'rejected';
  }

  const isAdjustment = row.event_type === 'retraction' || row.event_type === 'restatement';
  const uploadSlug = isAdjustment
    ? 'GOOGLEADS_UPLOAD_CONVERSION_ADJUSTMENTS'
    : 'GOOGLEADS_UPLOAD_CLICK_CONVERSIONS';

  const liveMode = config.live === 1 && config.kill_switch !== 1;

  // Always validate first (validate_only=true).
  try {
    const validateArgs = isAdjustment
      ? buildAdjustmentPayload(row, composioConfig, true)
      : buildConversionPayload(row, composioConfig, true);

    const validateResult = asObject(await executeTracking(uploadSlug, validateArgs, composioConfig, fetchImpl));

    // Check for partial_failure_error in validation response.
    const pfOutcome = checkPartialFailure(validateResult);
    if (pfOutcome === 'rejected') {
      const pfErrMsg = `partial_failure_error in validate: ${String(JSON.stringify(validateResult?.partial_failure_error || validateResult?.partialFailureError) || '').slice(0, 400)}`;
      warnRejected(row, pfErrMsg);
      db.prepare(`UPDATE tracking_upload_queue SET status='rejected', error=?, updated_at=? WHERE id=?`)
        .run(pfErrMsg, now, row.id);
      return 'rejected';
    }
    if (pfOutcome === 'retrying') {
      const retries = (row.retries || 0) + 1;
      db.prepare(`UPDATE tracking_upload_queue SET status='retrying', error=?, retries=?, next_retry_at=?, updated_at=? WHERE id=?`)
        .run(`partial_failure transient in validate`, retries, nextRetryAt(retries), now, row.id);
      return 'retrying';
    }

    db.prepare(`UPDATE tracking_upload_queue SET status='validated', error='', updated_at=? WHERE id=?`).run(now, row.id);
  } catch (err) {
    const msg = String(err?.message || err);

    // R57 safety net: if error mentions cart_data/customer_type fields, retry without them
    if (!isAdjustment && /cart_data|customer_type|CartData|product_id/i.test(msg)) {
      console.warn('[tracking] optional fields dropped');
      try {
        const strippedConfig = { ...composioConfig, merchant_id: '', send_cart_data: 0, send_customer_type: 0 };
        const retryArgs = buildConversionPayload(row, strippedConfig, true);
        const retryResult = asObject(await executeTracking(uploadSlug, retryArgs, composioConfig, fetchImpl));
        const retryPf = checkPartialFailure(retryResult);
        if (retryPf === 'rejected') {
          const strippedPfMsg = `partial_failure (stripped): ${JSON.stringify(retryResult?.partial_failure_error || '').slice(0, 400)}`;
          warnRejected(row, strippedPfMsg);
          db.prepare(`UPDATE tracking_upload_queue SET status='rejected', error=?, updated_at=? WHERE id=?`)
            .run(strippedPfMsg, now, row.id);
          return 'rejected';
        }
        db.prepare(`UPDATE tracking_upload_queue SET status='validated', error='optional_fields_dropped', updated_at=? WHERE id=?`).run(now, row.id);
        // Continue to live upload below (without optional fields — set flag)
        composioConfig._stripped = true;
      } catch (retryErr) {
        const retryMsg = String(retryErr?.message || retryErr);
        warnRejected(row, `validate_only failed (stripped): ${retryMsg.slice(0, 200)}`);
        db.prepare(`UPDATE tracking_upload_queue SET status='rejected', error=?, updated_at=? WHERE id=?`)
          .run(`validate_only failed (stripped): ${retryMsg.slice(0, 400)}`, now, row.id);
        return 'rejected';
      }
    } else {
      const isPermanent = isPermError(msg);
      const retries = (row.retries || 0) + 1;

      if (isPermanent || retries > MAX_RETRIES) {
        warnRejected(row, `validate_only failed: ${msg.slice(0, 200)}`);
        db.prepare(`UPDATE tracking_upload_queue SET status='rejected', error=?, retries=?, updated_at=? WHERE id=?`)
          .run(`validate_only failed: ${msg.slice(0, 400)}`, retries, now, row.id);
        return 'rejected';
      }
      db.prepare(`UPDATE tracking_upload_queue SET status='retrying', error=?, retries=?, next_retry_at=?, updated_at=? WHERE id=?`)
        .run(`validate_only failed: ${msg.slice(0, 400)}`, retries, nextRetryAt(retries), now, row.id);
      return 'retrying';
    }
  }

  // Live upload (only when enabled).
  if (!liveMode) return 'validated';

  try {
    const liveConfig = composioConfig._stripped
      ? { ...composioConfig, merchant_id: '', send_cart_data: 0, send_customer_type: 0 }
      : composioConfig;
    const liveArgs = isAdjustment
      ? buildAdjustmentPayload(row, liveConfig, false)
      : buildConversionPayload(row, liveConfig, false);

    const result = asObject(await executeTracking(uploadSlug, liveArgs, composioConfig, fetchImpl));

    // Check for partial_failure_error in live response.
    const pfOutcome = checkPartialFailure(result);
    if (pfOutcome === 'accepted') {
      // DUPLICATE_ORDER_ID — already uploaded, treat as accepted
      db.prepare(`UPDATE tracking_upload_queue SET status='accepted', google_response=?, error='duplicate', retries=?, updated_at=? WHERE id=?`)
        .run(String(JSON.stringify(result) || '').slice(0, 1000), row.retries || 0, now, row.id);
      return 'accepted';
    }
    if (pfOutcome === 'rejected') {
      const pfMsg = String(JSON.stringify(result?.partial_failure_error || result?.partialFailureError) || '').slice(0, 400);
      warnRejected(row, `partial_failure_error: ${pfMsg.slice(0, 200)}`);
      db.prepare(`UPDATE tracking_upload_queue SET status='rejected', error=?, retries=?, updated_at=? WHERE id=?`)
        .run(`partial_failure_error: ${pfMsg}`, row.retries || 0, now, row.id);
      return 'rejected';
    }
    if (pfOutcome === 'retrying') {
      const retries = (row.retries || 0) + 1;
      db.prepare(`UPDATE tracking_upload_queue SET status='retrying', error=?, retries=?, next_retry_at=?, updated_at=? WHERE id=?`)
        .run('partial_failure transient in live upload', retries, nextRetryAt(retries), now, row.id);
      return 'retrying';
    }

    const responseText = typeof result === 'object' ? JSON.stringify(result).slice(0, 1000) : String(result || '').slice(0, 1000);

    db.prepare(`UPDATE tracking_upload_queue SET status='accepted', google_response=?, error='', retries=?, updated_at=? WHERE id=?`)
      .run(responseText, row.retries || 0, now, row.id);
    return 'accepted';
  } catch (err) {
    const msg = String(err?.message || err);
    // DUPLICATE_ORDER_ID → treat as accepted even when thrown as error
    if (/DUPLICATE_ORDER_ID|already exists/i.test(msg)) {
      db.prepare(`UPDATE tracking_upload_queue SET status='accepted', error='duplicate', retries=?, updated_at=? WHERE id=?`)
        .run(row.retries || 0, now, row.id);
      return 'accepted';
    }
    const isPermanent = isPermError(msg);
    const retries = (row.retries || 0) + 1;

    if (isPermanent || retries > MAX_RETRIES) {
      warnRejected(row, msg.slice(0, 200));
      db.prepare(`UPDATE tracking_upload_queue SET status='rejected', error=?, retries=?, updated_at=? WHERE id=?`)
        .run(msg.slice(0, 400), retries, now, row.id);
      return 'rejected';
    }
    db.prepare(`UPDATE tracking_upload_queue SET status='retrying', error=?, retries=?, next_retry_at=?, updated_at=? WHERE id=?`)
      .run(msg.slice(0, 400), retries, nextRetryAt(retries), now, row.id);
    return 'retrying';
  }
}

function warnRejected(row, error) {
  console.warn(`[tracking] rejected ${row.store_slug}/${row.order_id}: ${String(error).slice(0, 200)}`);
}

// Is this error type a permanent failure (don't retry)?
function isPermError(msg) {
  // TOO_RECENT_CLICK and CLICK_NOT_FOUND are transient (retry ≤ 24h)
  if (/TOO_RECENT_CLICK|CLICK_NOT_FOUND/i.test(msg)) return false;
  // CONVERSION_PRECEDES_EVENT is fixable (see fixConversionPrecedesEvent)
  if (/CONVERSION_PRECEDES_EVENT/i.test(msg)) return false;
  // DUPLICATE_ORDER_ID / "already exists" → treat as accepted
  if (/DUPLICATE_ORDER_ID|already exists/i.test(msg)) return false;
  return /INVALID_ARGUMENT|PERMISSION_DENIED|NOT_FOUND|UNAUTHENTICATED|SLUG_BLOCKED|conversion_action.*not found/i.test(msg);
}

// Run the queue for one store. Processes up to `limit` rows per call.
export async function runQueue(db, slug, { fetchImpl, limit = 20 } = {}) {
  const config = getTrackingConfig(db, slug);
  if (!config || !config.enabled || config.kill_switch) {
    return { processed: 0, skipped: config?.kill_switch ? 1 : 0, reason: config?.kill_switch ? 'kill_switch' : 'disabled' };
  }

  const liveMode = config.live === 1 && config.kill_switch !== 1;
  const now = new Date().toISOString();
  const rows = liveMode
    ? db.prepare(
        `SELECT * FROM tracking_upload_queue
         WHERE store_slug = ? AND status IN ('queued', 'retrying', 'validated') AND (next_retry_at = '' OR next_retry_at <= ?)
         ORDER BY created_at ASC LIMIT ?`,
      ).all(slug, now, limit)
    : db.prepare(
        `SELECT * FROM tracking_upload_queue
         WHERE store_slug = ? AND status IN ('queued', 'retrying') AND (next_retry_at = '' OR next_retry_at <= ?)
         ORDER BY created_at ASC LIMIT ?`,
      ).all(slug, now, limit);

  const results = { processed: 0, accepted: 0, validated: 0, retrying: 0, rejected: 0, expired: 0 };
  for (const row of rows) {
    try {
      const outcome = await processQueueRow(db, row, config, fetchImpl || fetch);
      results.processed += 1;
      results[outcome] = (results[outcome] || 0) + 1;
    } catch (err) {
      // Unexpected error: mark retrying with max backoff
      const rn = new Date().toISOString();
      db.prepare(`UPDATE tracking_upload_queue SET status='retrying', error=?, retries=retries+1, next_retry_at=?, updated_at=? WHERE id=?`)
        .run(String(err?.message || err).slice(0, 400), nextRetryAt(999), rn, row.id);
      results.processed += 1;
      results.retrying = (results.retrying || 0) + 1;
    }
  }

  if (results.processed > 0) {
    console.log(`[tracking] queue ${slug}: processed=${results.processed} accepted=${results.accepted} validated=${results.validated} retrying=${results.retrying} rejected=${results.rejected} expired=${results.expired}`);
  }

  return results;
}

// Daily stats for the monitoring dashboard.
export function queueStats(db, slug) {
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);

  const totals = db.prepare(
    `SELECT status, COUNT(*) AS n FROM tracking_upload_queue
     WHERE store_slug = ? AND date(created_at) >= ? GROUP BY status`,
  ).all(slug, thirtyDaysAgo);

  const byStatus = Object.fromEntries(totals.map((r) => [r.status, r.n]));

  const withClickId = db.prepare(
    `SELECT COUNT(*) AS n FROM tracking_upload_queue WHERE store_slug = ? AND click_id != '' AND date(created_at) >= ?`,
  ).get(slug, thirtyDaysAgo)?.n ?? 0;

  const totalOrders = db.prepare(
    `SELECT COUNT(*) AS n FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'conversion' AND date(created_at) >= ?`,
  ).get(slug, thirtyDaysAgo)?.n ?? 0;

  // Capture split by click source
  const bySource = db.prepare(
    `SELECT click_source, COUNT(*) AS n FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion' AND click_id != '' AND date(created_at) >= ?
     GROUP BY click_source`,
  ).all(slug, thirtyDaysAgo);
  const captureBySource = Object.fromEntries(bySource.map((r) => [r.click_source || 'unknown', r.n]));

  return {
    total_conversions: totalOrders,
    with_click_id: withClickId,
    capture_rate_pct: totalOrders ? parseFloat(((withClickId / totalOrders) * 100).toFixed(1)) : 0,
    capture_by_source: captureBySource,
    by_status: byStatus,
    queued: (byStatus.queued || 0) + (byStatus.retrying || 0),
    validated: byStatus.validated || 0,
    accepted: byStatus.accepted || 0,
    rejected: byStatus.rejected || 0,
    no_click_id: byStatus.no_click_id || 0,
  };
}

// Compute alert conditions for the monitoring dashboard.
// Returns array of { id, label, state: 'ok'|'warn', detail }.
export function computeAlerts(db, slug) {
  const alerts = [];
  const now = Date.now();

  // 1. Capture rate: today vs 7-day rolling average.
  const todayStr = new Date(now).toISOString().slice(0, 10);
  const sevenDaysAgo = new Date(now - 7 * 86_400_000).toISOString().slice(0, 10);

  const todayRow = db.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN click_id != '' THEN 1 ELSE 0 END) AS with_click
     FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion' AND date(created_at) = ?`,
  ).get(slug, todayStr);

  const weekRow = db.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN click_id != '' THEN 1 ELSE 0 END) AS with_click
     FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion'
       AND date(created_at) >= ? AND date(created_at) < ?`,
  ).get(slug, sevenDaysAgo, todayStr);

  const todayRate = todayRow?.total ? (todayRow.with_click / todayRow.total) * 100 : null;
  const weekRate = weekRow?.total ? (weekRow.with_click / weekRow.total) * 100 : null;

  if (todayRate !== null && weekRate !== null && todayRate < weekRate - 20) {
    alerts.push({
      id: 'capture_rate_drop',
      label: 'Capture rate drop',
      state: 'warn',
      detail: `Today: ${todayRate.toFixed(1)}% vs 7-day avg: ${weekRate.toFixed(1)}% — drop exceeds 20pp`,
    });
  } else {
    alerts.push({
      id: 'capture_rate',
      label: 'Capture rate',
      state: 'ok',
      detail: todayRate !== null ? `Today: ${todayRate.toFixed(1)}%` : 'No data today',
    });
  }

  // 2. Error rate: rejected / total in last 24h > 2%.
  const h24Ago = new Date(now - 86_400_000).toISOString();
  const recentRows = db.prepare(
    `SELECT status, COUNT(*) AS n FROM tracking_upload_queue
     WHERE store_slug = ? AND updated_at >= ? AND status IN ('accepted', 'rejected', 'retrying')
     GROUP BY status`,
  ).all(slug, h24Ago);

  const statusMap = Object.fromEntries(recentRows.map((r) => [r.status, r.n]));
  const totalRecent = (statusMap.accepted || 0) + (statusMap.rejected || 0) + (statusMap.retrying || 0);
  const errorRate = totalRecent ? ((statusMap.rejected || 0) / totalRecent) * 100 : 0;

  if (errorRate > 2) {
    alerts.push({
      id: 'error_rate',
      label: 'Error rate',
      state: 'warn',
      detail: `${errorRate.toFixed(1)}% rejected in last 24h (${statusMap.rejected || 0}/${totalRecent})`,
    });
  } else {
    alerts.push({
      id: 'error_rate',
      label: 'Error rate',
      state: 'ok',
      detail: `${errorRate.toFixed(1)}% rejected in last 24h`,
    });
  }

  // 3. Webhook silence: no webhooks for >6h during 09:00–21:00 UTC.
  const utcHour = new Date(now).getUTCHours();
  if (utcHour >= 9 && utcHour < 21) {
    const h6Ago = new Date(now - 6 * 60 * 60_000).toISOString();
    const recentWebhook = db.prepare(
      `SELECT id FROM tracking_webhooks WHERE store_slug = ? AND received_at >= ? LIMIT 1`,
    ).get(slug, h6Ago);

    if (!recentWebhook) {
      alerts.push({
        id: 'webhook_silence',
        label: 'Webhook silence',
        state: 'warn',
        detail: 'No webhooks received in the last 6h during trading hours (09:00–21:00 UTC)',
      });
    } else {
      alerts.push({ id: 'webhook_silence', label: 'Webhook activity', state: 'ok', detail: 'Webhooks received within last 6h' });
    }
  }

  return alerts;
}
