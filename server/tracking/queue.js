// Upload queue processor for server-side conversion tracking.
// R108: batched. Validate-only mode sends validate_only batches; live mode (live = 1, kill switch off)
// sends live batches with partial_failure (no separate validate call).
// Exponential backoff; drops rows after 90 days since click.
import { executeTracking, buildConversionPayload, buildAdjustmentPayload } from './composio.js';
import { strictComposioGoogleAdsAccount } from '../ads/composioMcp.js';
import { composioNearBudget } from '../composioMeter.js';
import { hasIdentifierHashes, rowHasGoogleEvidence } from './googleEvidence.js';

// Backoff intervals in ms: 15m, 1h, 4h, 24h, 48h
const BACKOFF_MS = [15 * 60_000, 60 * 60_000, 4 * 60 * 60_000, 24 * 60 * 60_000, 48 * 60 * 60_000];
export const MAX_RETRIES = BACKOFF_MS.length;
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

// Merchant Center for cart_data: the tracking config's own ID, else the Labelizer's (same
// Merchant Center account). Feed country: the config's, else the store's market (UK → GB),
// so Adler Bay items are sent as shopify_GB_… and match its feed.
export function effectiveMerchant(db, slug, config = {}) {
  let merchantId = String(config.merchant_id || '').replace(/\D/g, '');
  let source = merchantId ? 'tracking' : '';
  if (!merchantId) {
    try {
      const l = db.prepare('SELECT merchant_id FROM label_settings WHERE store = ?').get(slug);
      merchantId = String(l?.merchant_id || '').replace(/\D/g, '');
      if (merchantId) source = 'labelizer';
    } catch { /* no labelizer table */ }
  }
  let country = String(config.feed_country_code || '').toUpperCase().trim();
  if (!country) {
    try {
      const st = db.prepare('SELECT market FROM stores WHERE slug = ?').get(slug);
      country = String(st?.market || '').toUpperCase().trim();
    } catch { /* no stores table */ }
  }
  if (country === 'UK') country = 'GB';
  if (!/^[A-Z]{2}$/.test(country)) country = 'US';
  return { merchant_id: merchantId, feed_country_code: country, source };
}

function adsAccountFor(db, slug) {
  return db.prepare('SELECT * FROM ads_accounts WHERE store_slug = ? AND channel = ?').get(slug, 'google') || {};
}

// R85: why can this store not upload yet? '' when fully configured.
export function notConfiguredReason(db, slug, config = null) {
  const cfg = config || getTrackingConfig(db, slug) || {};
  const ads = adsAccountFor(db, slug);
  if (!(cfg.ads_customer_id || ads.customer_id)) return 'not_configured: missing Google Ads customer ID';
  if (!cfg.conversion_action_id) return 'not_configured: missing Google Ads conversion action ID';
  if (!strictComposioGoogleAdsAccount(ads.composio_googleads_account || '', slug)) {
    return 'not_configured: missing Google Ads connection';
  }
  return '';
}

// Composio can return `data` as a JSON string; normalise it once so every check
// (and every error message) sees the same object.
function asObject(data) {
  if (typeof data === 'string') {
    try { return JSON.parse(data); } catch { return { raw: data }; }
  }
  return data ?? {};
}

// Raw partial_failure_error text (Google's real message), trimmed to 400 chars.
export function partialFailureText(data) {
  const obj = asObject(data);
  const pfe = obj?.partial_failure_error ?? obj?.partialFailureError;
  if (pfe == null || pfe === '') return '';
  let msg = '';
  if (typeof pfe === 'string') msg = pfe;
  else if (typeof pfe?.message === 'string' && pfe.message) {
    // Google's Status: keep message + first error code/details for the log.
    const details = pfe.details ? ` ${JSON.stringify(pfe.details)}` : '';
    msg = `${pfe.message}${details}`;
  } else msg = JSON.stringify(pfe);
  return String(msg || '').slice(0, 400);
}

// Google already has this exact order: a re-send changed nothing. Counts as sent.
// ORDER_ID_ALREADY_IN_USE and CLICK_CONVERSION_ALREADY_EXISTS are what a re-upload really gets.
export const ALREADY_SENT_RE = /DUPLICATE_ORDER_ID|ORDER_ID_ALREADY_IN_USE|CLICK_CONVERSION_ALREADY_EXISTS|CONVERSION_ALREADY_RETRACTED|RESTATEMENT_ALREADY_EXISTS|already exists|order ID that was previously recorded/i;

// Google upload errors (ConversionUploadError, v26) that waiting never fixes. Logged as rejected
// at once with Google's message, instead of "temporary, retrying" for days.
// Left out on purpose: TOO_RECENT_*, CLICK_NOT_FOUND and CONVERSION_PRECEDES_EVENT (retried).
export const PERMANENT_UPLOAD_RE = new RegExp(`\\b(?:${[
  'UNPARSEABLE_GCLID', 'UNPARSEABLE_GBRAID', 'UNPARSEABLE_WBRAID', 'GBRAID_WBRAID_BOTH_SET',
  'EXPIRED_EVENT', 'EVENT_NOT_FOUND', 'CONVERSION_EXPIRED',
  'UNAUTHORIZED_CUSTOMER', 'INVALID_CUSTOMER_FOR_CLICK',
  'NO_CONVERSION_ACTION_FOUND', 'INVALID_CONVERSION_ACTION', 'INVALID_CONVERSION_ACTION_TYPE',
  'CONVERSION_TRACKING_NOT_ENABLED_AT_IMPRESSION_TIME', 'CONVERSION_NOT_COMPLIANT_WITH_ATT_POLICY',
  'CUSTOMER_NOT_ACCEPTED_CUSTOMER_DATA_TERMS', 'CUSTOMER_DATA_POLICY_PROHIBITS_ENHANCED_CONVERSIONS',
  'CUSTOMER_NOT_ENABLED_ENHANCED_CONVERSIONS_FOR_LEADS', 'INVALID_USER_IDENTIFIER', 'ORDER_ID_CONTAINS_PII',
].join('|')})\\b`);

// The click itself is unusable, so the order may still be sent once by hashed email / phone.
// Never for consent, policy, account or setup refusals: those stay rejected.
const DEAD_CLICK_RE = /\b(?:UNPARSEABLE_GCLID|EXPIRED_EVENT|EVENT_NOT_FOUND|INVALID_CUSTOMER_FOR_CLICK|UNAUTHORIZED_CUSTOMER)\b/;

// Check partial_failure_error in Composio response data.
// Returns 'accepted' (duplicate), 'rejected' (permanent), 'retrying' (transient) or null.
function checkPartialFailure(data) {
  const obj = asObject(data);
  if (!obj) return null;
  const pfe = obj.partial_failure_error || obj.partialFailureError;
  if (!pfe) return null;
  const msg = typeof pfe === 'string' ? pfe : JSON.stringify(pfe);
  // Google already has the order → treat as accepted (safe dedupe)
  if (ALREADY_SENT_RE.test(msg)) return 'accepted';
  // TOO_RECENT_CLICK / CLICK_NOT_FOUND are transient
  if (/TOO_RECENT_CLICK|CLICK_NOT_FOUND/i.test(msg)) return 'retrying';
  // CONVERSION_PRECEDES_EVENT → fixable, retry
  if (/CONVERSION_PRECEDES_EVENT/i.test(msg)) return 'retrying';
  // Permanent errors.
  if (PERMANENT_UPLOAD_RE.test(msg)) return 'rejected';
  if (/INVALID_ARGUMENT|PERMISSION_DENIED|NOT_FOUND|UNAUTHENTICATED/i.test(msg)) {
    return 'rejected';
  }
  // Transient / rate-limit.
  return 'retrying';
}

// R57/R84 safety net: optional fields Google may refuse. Returns a stripped config, or null.
const CART_FIELD_RE = /cart_data|customer_type|CartData|product_id/i;
// R88: + Google's "user identifiers are not supported … only hashed email or phone" answer.
const ADDRESS_FIELD_RE = /address_info|addressInfo|AddressInfo|hashed_first_name|hashed_last_name|postal_code|country_code|user identifiers are not supported|only hashed email or phone|USER_IDENTIFIER/i;
function stripOptionalFields(msg, cfg) {
  const next = { ...cfg };
  let changed = false;
  if (CART_FIELD_RE.test(msg) && (cfg.merchant_id || cfg.send_cart_data || cfg.send_customer_type)) {
    Object.assign(next, { merchant_id: '', send_cart_data: 0, send_customer_type: 0 });
    changed = true;
  }
  if (ADDRESS_FIELD_RE.test(msg) && !cfg._noAddress) {
    next._noAddress = true;
    changed = true;
  }
  if (!changed) return null;
  next._stripped = true;
  return next;
}

// Errors that say nothing about the click (account / action / transport) never trigger the fallback.
// R88: only real conversion-action config errors (not found / not enabled / removed) — the
// one-per-click braid refusal mentions "conversion actions" but is fixable by hashed-only.
const CONFIG_ERROR_RE = /PERMISSION_DENIED|UNAUTHENTICATED|SLUG_BLOCKED|NO_KEY|CUSTOMER_NOT|NOT_ADS_USER|AUTHORIZATION|INVALID_CONVERSION_ACTION|NO_CONVERSION_ACTION_FOUND|CONVERSION_ACTION_NOT_(FOUND|ENABLED)|conversion[_ ]?action[^.]*?(not found|not enabled|disabled|removed|does not exist)/i;
const CLICK_ERROR_RE = /gbraid|wbraid|gclid|click|UNPARSEABLE|EXPIRED_EVENT|INVALID_CLICK/i;
// R88: "Conversion actions that use one-per-click counting can't be used with gbraid or wbraid parameters."
export const ONE_PER_CLICK_BRAID_RE = /one[- ]per[- ]click/i;
// R88: Google refused the identifiers block (address_info). Recovered on boot.
export const UNSUPPORTED_IDENTIFIERS_RE = /user identifiers are not supported/i;

// R103: Google could not match a hashed-only upload (no click id) to an ad. Not a failure:
// Google simply does not attribute it. Recorded as accepted (error 'accepted_unmatched'),
// never retried. Click uploads keep the old rule (CLICK_NOT_FOUND there is transient).
export const UNMATCHED_RE = /CLICK_NOT_FOUND|UNKNOWN_CLICK|unknown click|click (?:was )?not found|could not be matched|not be matched|could not match|NO_MATCH|unmatched/i;
export const ACCEPTED_UNMATCHED = 'accepted_unmatched';
export function isHashedOnlyRow(row) {
  return (!row.event_type || row.event_type === 'conversion') && !row.click_id;
}
export function isUnmatchedHashedOnly(row, msg) {
  return isHashedOnlyRow(row) && UNMATCHED_RE.test(String(msg || ''));
}
function markAcceptedUnmatched(db, row, msg, now) {
  db.prepare(`UPDATE tracking_upload_queue SET status='accepted', error=?, google_response=?, retries=?, next_retry_at='', updated_at=? WHERE id=?`)
    .run(ACCEPTED_UNMATCHED, String(msg || '').slice(0, 1000), row.retries || 0, now, row.id);
  return 'accepted';
}

// R84: can this click row fall back once to a hashed-only enhanced conversion?
// kind 'cap'       — partial-failure retries hit MAX_RETRIES (any Google click type);
// kind 'permanent' — Google permanently rejected a gbraid/wbraid (invalid / expired braid).
// kind 'braid_counting' — R88: the conversion action counts one-per-click, so Google refuses braids.
function isBraid(row) {
  return row.click_id_type === 'gbraid' || row.click_id_type === 'wbraid';
}
function isBraidCountingError(row, msg) {
  return isBraid(row) && ONE_PER_CLICK_BRAID_RE.test(String(msg || ''));
}
function canFallbackToHashedOnly(row, msg, kind) {
  if (row.event_type && row.event_type !== 'conversion') return false;
  if (!row.click_id || row.fallback_done) return false;
  if (row.consent_ad_user_data === 'DENIED') return false;
  if (!hasIdentifierHashes(row.user_data_hash_json)) return false;
  if (!rowHasGoogleEvidence(row)) return false;
  if (kind === 'braid_counting') return isBraidCountingError(row, msg);
  if (CONFIG_ERROR_RE.test(msg)) return false;
  if (kind === 'permanent') {
    return (row.click_id_type === 'gbraid' || row.click_id_type === 'wbraid') && CLICK_ERROR_RE.test(msg);
  }
  return kind === 'cap';
}

function convertToHashedOnly(db, row, msg, now) {
  let sources = [];
  try { sources = JSON.parse(row.capture_sources || '[]'); } catch { sources = []; }
  if (!Array.isArray(sources)) sources = [];
  if (!sources.some((x) => String(x).startsWith('evidence:'))) sources.push('evidence:click_id');
  sources.push(`fallback_from:${row.click_id_type}`);
  const error = `fallback_hashed_only after ${row.click_id_type} failed: ${msg}`.slice(0, 400);
  console.warn(`[tracking] fallback ${row.store_slug}/${row.order_id}: ${row.click_id_type} → hashed-only (${String(msg).slice(0, 200)})`);
  db.prepare(
    `UPDATE tracking_upload_queue SET click_id = '', click_id_type = '', click_source = 'hashed_fallback',
       capture_sources = ?, fallback_done = 1, status = 'queued', retries = 0, next_retry_at = '',
       cart_json = '', error = ?, updated_at = ?
     WHERE id = ?`,
  ).run(JSON.stringify(sources), error, now, row.id);
  return 'fallback';
}

function markRejected(db, row, error, now, retries = row.retries || 0) {
  warnFailed(row, error);
  db.prepare(`UPDATE tracking_upload_queue SET status='rejected', error=?, retries=?, updated_at=? WHERE id=?`)
    .run(String(error).slice(0, 400), retries, now, row.id);
  return 'rejected';
}

// Partial failure classified 'retrying': back off, capped at MAX_RETRIES like thrown errors.
function partialFailureRetry(db, row, msg, now) {
  // R88: one-per-click braid refusal never fixes itself — fall back now or reject with Google's message.
  if (isBraidCountingError(row, msg)) return partialFailureReject(db, row, msg, now);
  const retries = (row.retries || 0) + 1;
  if (retries > MAX_RETRIES) {
    if (canFallbackToHashedOnly(row, msg, 'cap')) return convertToHashedOnly(db, row, msg, now);
    return markRejected(db, row, msg, now, retries);
  }
  db.prepare(`UPDATE tracking_upload_queue SET status='retrying', error=?, retries=?, next_retry_at=?, updated_at=? WHERE id=?`)
    .run(String(msg).slice(0, 400), retries, nextRetryAt(retries), now, row.id);
  return 'retrying';
}

function partialFailureReject(db, row, msg, now) {
  if (canFallbackToHashedOnly(row, msg, 'braid_counting')) return convertToHashedOnly(db, row, msg, now);
  if (canFallbackToHashedOnly(row, msg, 'permanent')) return convertToHashedOnly(db, row, msg, now);
  // A dead gclid used to reach this same hashed-only fallback after five pointless retries.
  if (DEAD_CLICK_RE.test(msg) && canFallbackToHashedOnly(row, msg, 'cap')) return convertToHashedOnly(db, row, msg, now);
  return markRejected(db, row, msg, now);
}

// Composio / Google settings for one store's uploads (shared by single-row and batch paths).
function composioConfigFor(db, slug, config) {
  const adsAccount = adsAccountFor(db, slug);
  const merchant = effectiveMerchant(db, slug, config);
  return {
    ads_customer_id: config.ads_customer_id || adsAccount.customer_id || '',
    conversion_action_id: config.conversion_action_id || '',
    composio_connected_account_id: adsAccount.composio_connected_account_id || '',
    composio_user_id: adsAccount.composio_user_id || '',
    // Per-store Google Ads Composio account for the write path (mirrors the read path).
    composio_googleads_account: strictComposioGoogleAdsAccount(adsAccount.composio_googleads_account || '', slug),
    login_customer_id: adsAccount.login_customer_id || '',
    // R57: cart_data + customer_type config
    merchant_id: merchant.merchant_id,
    feed_country_code: merchant.feed_country_code,
    feed_language_code: config.feed_language_code || 'en',
    merchant_item_id_format: config.merchant_item_id_format || 'shopify_{country}_{product_id}_{variant_id}',
    send_cart_data: config.send_cart_data ?? 1,
    send_customer_type: config.send_customer_type ?? 1,
  };
}

// Process a single queue row.
// Returns 'accepted' | 'validated' | 'retrying' | 'rejected' | 'expired' | 'fallback'.
export async function processQueueRow(db, row, config, fetchImpl = fetch, { validateFirst = true } = {}) {
  const now = new Date().toISOString();

  if (isExpired(row)) {
    db.prepare(`UPDATE tracking_upload_queue SET status='expired', updated_at=? WHERE id=?`).run(now, row.id);
    return 'expired';
  }

  const composioConfig = composioConfigFor(db, row.store_slug, config);

  const missing = notConfiguredReason(db, row.store_slug, config);
  if (missing) {
    // R85: incomplete setup is not a failure. Keep the row queued, retries untouched.
    db.prepare(`UPDATE tracking_upload_queue SET error=?, updated_at=? WHERE id=?`)
      .run(missing, now, row.id);
    return 'not_configured';
  }

  const isAdjustment = row.event_type === 'retraction' || row.event_type === 'restatement';
  const uploadSlug = isAdjustment
    ? 'GOOGLEADS_UPLOAD_CONVERSION_ADJUSTMENTS'
    : 'GOOGLEADS_UPLOAD_CLICK_CONVERSIONS';
  const build = (cfg, validateOnly) => (isAdjustment
    ? buildAdjustmentPayload(row, cfg, validateOnly)
    : buildConversionPayload(row, cfg, validateOnly));

  const liveMode = config.live === 1 && config.kill_switch !== 1;

  // Validate first (validate_only=true) unless a live batch fallback skips it. At most two strip passes.
  let cfg = composioConfig;
  for (let attempt = 0; validateFirst || !liveMode; attempt++) {
    try {
      const validateResult = asObject(await executeTracking(uploadSlug, build(cfg, true), composioConfig, fetchImpl));
      const pfOutcome = checkPartialFailure(validateResult);
      if ((pfOutcome === 'rejected' || pfOutcome === 'retrying') && isUnmatchedHashedOnly(row, partialFailureText(validateResult))) {
        // R103: unmatched hashed-only is valid — go on to the live upload.
        db.prepare(`UPDATE tracking_upload_queue SET status='validated', error='', updated_at=? WHERE id=?`).run(now, row.id);
        break;
      }
      if (pfOutcome === 'rejected' || pfOutcome === 'retrying') {
        const msg = partialFailureText(validateResult);
        const stripped = !isAdjustment && attempt < 2 ? stripOptionalFields(msg, cfg) : null;
        if (stripped) {
          console.warn('[tracking] optional fields dropped');
          cfg = stripped;
          continue;
        }
        if (pfOutcome === 'rejected') return partialFailureReject(db, row, `partial_failure_error in validate: ${msg}`, now);
        return partialFailureRetry(db, row, `partial_failure in validate: ${msg}`, now);
      }
      db.prepare(`UPDATE tracking_upload_queue SET status='validated', error=?, updated_at=? WHERE id=?`)
        .run(cfg._stripped ? 'optional_fields_dropped' : '', now, row.id);
      break;
    } catch (err) {
      const msg = String(err?.message || err);
      if (isUnmatchedHashedOnly(row, msg)) {
        db.prepare(`UPDATE tracking_upload_queue SET status='validated', error='', updated_at=? WHERE id=?`).run(now, row.id);
        break;
      }
      const stripped = !isAdjustment && attempt < 2 ? stripOptionalFields(msg, cfg) : null;
      if (stripped) {
        console.warn('[tracking] optional fields dropped');
        cfg = stripped;
        continue;
      }
      if (isBraidCountingError(row, msg)) return partialFailureReject(db, row, `validate_only failed: ${msg}`, now);
      const retries = (row.retries || 0) + 1;
      if (cfg._stripped || isPermError(msg) || retries > MAX_RETRIES) {
        return markRejected(db, row, `validate_only failed${cfg._stripped ? ' (stripped)' : ''}: ${msg.slice(0, 400)}`, now, retries);
      }
      db.prepare(`UPDATE tracking_upload_queue SET status='retrying', error=?, retries=?, next_retry_at=?, updated_at=? WHERE id=?`)
        .run(`validate_only failed: ${msg.slice(0, 400)}`, retries, nextRetryAt(retries), now, row.id);
      return 'retrying';
    }
  }

  // Live upload (only when enabled).
  if (!liveMode) return 'validated';

  try {
    const result = asObject(await executeTracking(uploadSlug, build(cfg, false), composioConfig, fetchImpl));

    // Check for partial_failure_error in live response.
    const pfOutcome = checkPartialFailure(result);
    if (pfOutcome === 'accepted') {
      // DUPLICATE_ORDER_ID — already uploaded, treat as accepted
      db.prepare(`UPDATE tracking_upload_queue SET status='accepted', google_response=?, error='duplicate', retries=?, updated_at=? WHERE id=?`)
        .run(String(JSON.stringify(result) || '').slice(0, 1000), row.retries || 0, now, row.id);
      return 'accepted';
    }
    if ((pfOutcome === 'rejected' || pfOutcome === 'retrying') && isUnmatchedHashedOnly(row, partialFailureText(result))) {
      return markAcceptedUnmatched(db, row, partialFailureText(result), now);
    }
    if (pfOutcome === 'rejected') {
      return partialFailureReject(db, row, `partial_failure_error: ${partialFailureText(result)}`, now);
    }
    if (pfOutcome === 'retrying') {
      return partialFailureRetry(db, row, `partial_failure in live upload: ${partialFailureText(result)}`, now);
    }

    // Neither a result nor an error: not proof of an upload. Retry (Google dedupes by order id).
    if (!pfOutcome && !confirmedRows(result)) return partialFailureRetry(db, row, NO_CONFIRMATION, now);

    const responseText = typeof result === 'object' ? JSON.stringify(result).slice(0, 1000) : String(result || '').slice(0, 1000);

    db.prepare(`UPDATE tracking_upload_queue SET status='accepted', google_response=?, error='', retries=?, updated_at=? WHERE id=?`)
      .run(responseText, row.retries || 0, now, row.id);
    return 'accepted';
  } catch (err) {
    const msg = String(err?.message || err);
    // DUPLICATE_ORDER_ID → treat as accepted even when thrown as error
    if (ALREADY_SENT_RE.test(msg)) {
      db.prepare(`UPDATE tracking_upload_queue SET status='accepted', error='duplicate', retries=?, updated_at=? WHERE id=?`)
        .run(row.retries || 0, now, row.id);
      return 'accepted';
    }
    if (isUnmatchedHashedOnly(row, msg)) return markAcceptedUnmatched(db, row, msg, now);
    if (isBraidCountingError(row, msg)) return partialFailureReject(db, row, msg.slice(0, 400), now);
    const isPermanent = isPermError(msg);
    const retries = (row.retries || 0) + 1;

    if (isPermanent || retries > MAX_RETRIES) {
      return markRejected(db, row, msg.slice(0, 400), now, retries);
    }
    db.prepare(`UPDATE tracking_upload_queue SET status='retrying', error=?, retries=?, next_retry_at=?, updated_at=? WHERE id=?`)
      .run(msg.slice(0, 400), retries, nextRetryAt(retries), now, row.id);
    return 'retrying';
  }
}

function warnFailed(row, error) {
  console.warn(`[tracking] failed ${row.store_slug}/${row.order_id}: ${String(error).slice(0, 200)}`);
}

// Is this error type a permanent failure (don't retry)?
function isPermError(msg) {
  // TOO_RECENT_CLICK and CLICK_NOT_FOUND are transient (retry ≤ 24h)
  if (/TOO_RECENT_CLICK|CLICK_NOT_FOUND/i.test(msg)) return false;
  // CONVERSION_PRECEDES_EVENT is fixable (see fixConversionPrecedesEvent)
  if (/CONVERSION_PRECEDES_EVENT/i.test(msg)) return false;
  // Google already has the order → treat as accepted
  if (ALREADY_SENT_RE.test(msg)) return false;
  if (PERMANENT_UPLOAD_RE.test(msg)) return true;
  return /INVALID_ARGUMENT|PERMISSION_DENIED|NOT_FOUND|UNAUTHENTICATED|SLUG_BLOCKED|conversion_action.*not found/i.test(msg);
}

// R88: startup recovery. Requeue conversion rows stuck on the two R84 upload bugs
// (address_info refused, one-per-click braid refusal) and, R103, unmatched hashed-only rows. Accepted rows are never touched;
// rows older than 90 days stay as they are (the queue expires them). Idempotent.
export function recoverStuckUploads(db, slug, { log = true } = {}) {
  const cutoff = new Date(Date.now() - MAX_AGE_DAYS * 86_400_000).toISOString();
  const rows = db.prepare(
    `SELECT id, error, click_id, event_type FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion' AND status IN ('retrying', 'rejected')
       AND (created_at = '' OR created_at IS NULL OR created_at >= ?)`,
  ).all(slug, cutoff);
  // R103: + hashed-only rows stuck on an "unmatched" answer (the next run records them accepted).
  const ids = rows
    .filter((r) => ONE_PER_CLICK_BRAID_RE.test(r.error || '') || UNSUPPORTED_IDENTIFIERS_RE.test(r.error || '')
      || isUnmatchedHashedOnly(r, r.error))
    .map((r) => r.id);
  const now = new Date().toISOString();
  const upd = db.prepare(
    `UPDATE tracking_upload_queue SET status = 'queued', retries = 0, next_retry_at = '', updated_at = ?
     WHERE id = ? AND status IN ('retrying', 'rejected')`,
  );
  let requeued = 0;
  for (const id of ids) requeued += upd.run(now, id).changes;
  if (log) console.log(`[tracking] recovery ${slug}: requeued=${requeued}`);
  return requeued;
}

// R108: batching. One Composio call carries up to BATCH_MAX conversions (Google allows 2,000),
// live uploads skip the separate validate_only call (partial_failure=true already checks each row),
// and the 15-minute scheduler waits until a batch is worth sending. Free Composio ≈ 10k calls/month.
export const BATCH_MAX = 200;
export const BATCH_MIN_ROWS = 25;
export const BATCH_WAIT_MS_DEFAULT = 3 * 60 * 60_000;
export function batchWaitMs(db = null) {
  const min = Number(process.env.TRACKING_BATCH_WAIT_MIN);
  const base = Number.isFinite(min) && min >= 0 ? min * 60_000 : BATCH_WAIT_MS_DEFAULT;
  // Near the monthly Composio budget: send at most about twice a day.
  return composioNearBudget(db || undefined) ? Math.max(base, 12 * 60 * 60_000) : base;
}

// Google's partial_failure_error → Map(index → message) for one list field
// ('conversions' or 'conversion_adjustments'), plus any text it could not place on a row.
// `unmapped` can be set next to a filled map: some errors placed, others not.
export function partialFailureByIndex(data, listField = 'conversions') {
  const obj = asObject(data);
  const pfe = obj?.partial_failure_error ?? obj?.partialFailureError;
  const map = new Map();
  const loose = [];
  const fields = new Set([listField, listField.replace(/_([a-z])/g, (_, c) => c.toUpperCase())]);
  if (pfe == null || pfe === '') return { map, unmapped: '', present: false };
  const add = (i, msg) => {
    if (!Number.isInteger(i) || i < 0) return;
    const prev = map.get(i);
    map.set(i, String(prev ? `${prev}; ${msg}` : msg).slice(0, 400));
  };
  const details = Array.isArray(pfe?.details) ? pfe.details : [];
  for (const d of details) {
    for (const e of (Array.isArray(d?.errors) ? d.errors : [])) {
      const loc = e?.location?.fieldPathElements || e?.location?.field_path_elements || [];
      const el = (Array.isArray(loc) ? loc : []).find((x) => fields.has(x?.fieldName || x?.field_name));
      const code = e?.errorCode || e?.error_code || {};
      const codeName = typeof code === 'object' ? Object.values(code).filter(Boolean).join(' ') : String(code || '');
      const msg = `${codeName ? `${codeName}: ` : ''}${e?.message || ''}`.trim();
      const text = msg || JSON.stringify(e).slice(0, 400);
      if (el && Number.isInteger(Number(el.index ?? NaN))) add(Number(el.index), text);
      else loose.push(text);
    }
  }
  if (!map.size) {
    // Text form: "..., at conversions[3].gclid, ... at conversions[7]".
    const text = typeof pfe === 'string' ? pfe : String(pfe?.message || JSON.stringify(pfe));
    const re = new RegExp(`(?:${[...fields].join('|')})\\[(\\d+)\\]`, 'g');
    let last = 0;
    let m;
    while ((m = re.exec(text))) {
      const seg = text.slice(last, re.lastIndex).replace(/^(\.[\w.]+)?[\s,;]*/, '').trim();
      add(Number(m[1]), seg || text.slice(0, 400));
      last = re.lastIndex;
    }
    if (!map.size) return { map, unmapped: text.slice(0, 400), present: true };
  }
  return { map, unmapped: loose.join('; ').slice(0, 400), present: true };
}

// Google returns one result per conversion, in order, and an EMPTY one for a row it refused.
// → array of booleans (true = Google confirmed the row), or null when there is no result list.
export function confirmedRows(data) {
  const list = asObject(data)?.results;
  if (!Array.isArray(list)) return null;
  return list.map((r) => Boolean(r && typeof r === 'object' && Object.keys(r).length));
}
export const NO_CONFIRMATION = 'no_confirmation: Google sent neither a result nor an error for this order';

function markOk(db, row, status, cfg, response, now) {
  db.prepare(`UPDATE tracking_upload_queue SET status=?, google_response=?, error=?, retries=?, next_retry_at='', updated_at=? WHERE id=?`)
    .run(status, String(response || '').slice(0, 1000), cfg?._stripped ? 'optional_fields_dropped' : '', row.retries || 0, now, row.id);
  return status;
}

// One row's Google error inside a batch. Returns the outcome, or 'strip' when an optional
// field (cart / address) caused it and a stripped re-send could fix it.
function handleRowError(db, row, msg, { liveMode, isAdjustment, cfg, now }) {
  if (ALREADY_SENT_RE.test(msg)) {
    db.prepare(`UPDATE tracking_upload_queue SET status='accepted', error='duplicate', retries=?, updated_at=? WHERE id=?`)
      .run(row.retries || 0, now, row.id);
    return 'accepted';
  }
  if (isUnmatchedHashedOnly(row, msg)) {
    if (liveMode) return markAcceptedUnmatched(db, row, msg, now);
    return markOk(db, row, 'validated', cfg, '', now);
  }
  if (!isAdjustment && !cfg._stripped && stripOptionalFields(msg, cfg)) return 'strip';
  const kind = checkPartialFailure({ partial_failure_error: msg });
  if (kind === 'accepted') return markOk(db, row, 'accepted', cfg, '', now);
  if (kind === 'rejected') return partialFailureReject(db, row, `partial_failure_error: ${msg}`, now);
  return partialFailureRetry(db, row, `partial_failure: ${msg}`, now);
}

// Send one batch (same tool, same config). Returns outcome counts.
async function sendBatch(db, rows, config, cfg, { liveMode, isAdjustment, fetchImpl, results, stripPass = false }) {
  const uploadSlug = isAdjustment ? 'GOOGLEADS_UPLOAD_CONVERSION_ADJUSTMENTS' : 'GOOGLEADS_UPLOAD_CLICK_CONVERSIONS';
  const listField = isAdjustment ? 'conversion_adjustments' : 'conversions';
  const items = rows.map((r) => (isAdjustment
    ? buildAdjustmentPayload(r, cfg, !liveMode).conversion_adjustments[0]
    : buildConversionPayload(r, cfg, !liveMode).conversions[0]));
  const payload = {
    customer_id: String(cfg.ads_customer_id || ''),
    [listField]: items,
    partial_failure: true,
    validate_only: !liveMode,
  };
  const now = new Date().toISOString();
  const tally = (o) => { results.processed += 1; results[o] = (results[o] || 0) + 1; };
  const okStatus = liveMode ? 'accepted' : 'validated';

  let data;
  try {
    data = asObject(await executeTracking(uploadSlug, payload, cfg, fetchImpl));
  } catch (err) {
    const msg = String(err?.message || err);
    // Optional field refused for the whole call → one stripped re-send of the same batch.
    const stripped = !isAdjustment && !stripPass ? stripOptionalFields(msg, cfg) : null;
    if (stripped) return sendBatch(db, rows, config, stripped, { liveMode, isAdjustment, fetchImpl, results, stripPass: true });
    // A batch of one keeps the exact single-row rules.
    if (rows.length === 1 || CONFIG_ERROR_RE.test(msg)) {
      for (const row of rows) {
        const o = handleThrown(db, row, msg, now);
        tally(o);
      }
      return;
    }
    // Unknown batch-level failure: fall back to one call per row so one bad row
    // cannot hold the rest (Google dedupes by order id, so a re-send never double counts).
    console.warn(`[tracking] batch of ${rows.length} failed (${msg.slice(0, 160)}); sending one by one`);
    for (const row of rows) {
      try {
        tally(await processQueueRow(db, row, config, fetchImpl, { validateFirst: false }));
      } catch (e) {
        tally(handleThrown(db, row, String(e?.message || e), now));
      }
    }
    return;
  }

  const { map, unmapped, present } = partialFailureByIndex(data, listField);
  if (present && !map.size && unmapped) {
    if (rows.length === 1) map.set(0, unmapped);
    else {
      // Error text we cannot place on a row: resend one by one.
      console.warn(`[tracking] batch partial failure not mapped to rows (${unmapped.slice(0, 160)}); sending one by one`);
      for (const row of rows) tally(await processQueueRow(db, row, config, fetchImpl, { validateFirst: false }));
      return;
    }
  }
  const responseText = JSON.stringify(data || {}).slice(0, 1000);
  const toStrip = [];
  const unconfirmed = [];
  // A row without an error is only "accepted" when nothing contradicts it: an error Google did
  // not tie to a row, an empty result next to filled ones, or no result list at all.
  const confirmed = liveMode ? confirmedRows(data) : null;
  const doubt = liveMode && (Boolean(unmapped) || (!present && !confirmed) || Boolean(confirmed?.some(Boolean)));
  rows.forEach((row, i) => {
    const msg = map.get(i);
    if (!msg && doubt && !confirmed?.[i]) { unconfirmed.push(row); return; }
    if (!msg) { tally(markOk(db, row, okStatus, cfg, responseText, now)); return; }
    const o = handleRowError(db, row, msg, { liveMode, isAdjustment, cfg, now });
    if (o === 'strip') toStrip.push(row);
    else tally(o);
  });
  if (unconfirmed.length) {
    console.warn(`[tracking] ${unconfirmed.length} row(s) without a Google confirmation${unmapped ? ` (${unmapped.slice(0, 160)})` : ''}`);
    for (const row of unconfirmed) {
      // Alone in a call, Google's answer can only be about this row. One row already alone: retry later.
      tally(rows.length === 1
        ? partialFailureRetry(db, row, NO_CONFIRMATION, now)
        : await processQueueRow(db, row, config, fetchImpl, { validateFirst: false }));
    }
  }
  if (toStrip.length) {
    const stripped = stripOptionalFields(map.get(rows.indexOf(toStrip[0])) || '', cfg) || { ...cfg, _stripped: true };
    // Strip everything Google might refuse on these rows in one go: one extra call, never more.
    const all = toStrip.map((r) => map.get(rows.indexOf(r)) || '').join(' ');
    const fully = stripOptionalFields(all, cfg) || stripped;
    console.warn(`[tracking] optional fields dropped for ${toStrip.length} row(s)`);
    await sendBatch(db, toStrip, config, { ...fully, _stripped: true }, { liveMode, isAdjustment, fetchImpl, results, stripPass: true });
  }
}

// A thrown (whole call) error for one row: same rules as the single-row live path.
function handleThrown(db, row, msg, now) {
  if (ALREADY_SENT_RE.test(msg)) {
    db.prepare(`UPDATE tracking_upload_queue SET status='accepted', error='duplicate', retries=?, updated_at=? WHERE id=?`)
      .run(row.retries || 0, now, row.id);
    return 'accepted';
  }
  if (isUnmatchedHashedOnly(row, msg)) return markAcceptedUnmatched(db, row, msg, now);
  if (isBraidCountingError(row, msg)) return partialFailureReject(db, row, msg.slice(0, 400), now);
  const retries = (row.retries || 0) + 1;
  if (isPermError(msg) || retries > MAX_RETRIES) return markRejected(db, row, msg.slice(0, 400), now, retries);
  db.prepare(`UPDATE tracking_upload_queue SET status='retrying', error=?, retries=?, next_retry_at=?, updated_at=? WHERE id=?`)
    .run(msg.slice(0, 400), retries, nextRetryAt(retries), now, row.id);
  return 'retrying';
}

// Run the queue for one store. Processes up to `limit` rows, BATCH_MAX per Composio call.
// opts.batchWait (scheduler only): skip the run until the oldest waiting row is older than
// batchWaitMs() or BATCH_MIN_ROWS rows are waiting. Manual runs and tests send at once.
export async function runQueue(db, slug, { fetchImpl, limit = 1000, batchWait = false } = {}) {
  const config = getTrackingConfig(db, slug);
  if (!config || !config.enabled || config.kill_switch) {
    return { processed: 0, skipped: config?.kill_switch ? 1 : 0, reason: config?.kill_switch ? 'kill_switch' : 'disabled' };
  }

  const missing = notConfiguredReason(db, slug, config);
  if (missing) {
    const t = new Date().toISOString();
    db.prepare(
      `UPDATE tracking_upload_queue SET error = ?, updated_at = ?
       WHERE store_slug = ? AND status IN ('queued', 'retrying') AND error != ?`,
    ).run(missing, t, slug, missing);
    return { processed: 0, skipped: 0, reason: 'not_configured', message: missing };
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

  const results = { processed: 0, accepted: 0, validated: 0, retrying: 0, rejected: 0, expired: 0, fallback: 0, calls_saved: 0 };
  if (!rows.length) return results;

  if (batchWait) {
    const oldest = Math.min(...rows.map((r) => new Date(r.updated_at || r.created_at || now).getTime() || Date.now()));
    const anyRetry = rows.some((r) => (r.retries || 0) > 0);
    if (!anyRetry && rows.length < BATCH_MIN_ROWS && Date.now() - oldest < batchWaitMs(db)) {
      return { ...results, reason: 'batching', waiting: rows.length };
    }
  }

  const live = [];
  for (const row of rows) {
    if (isExpired(row)) {
      db.prepare(`UPDATE tracking_upload_queue SET status='expired', updated_at=? WHERE id=?`).run(now, row.id);
      results.processed += 1;
      results.expired += 1;
    } else live.push(row);
  }

  const cfg = composioConfigFor(db, slug, config);
  const groups = [
    { isAdjustment: false, rows: live.filter((r) => !r.event_type || r.event_type === 'conversion') },
    { isAdjustment: true, rows: live.filter((r) => r.event_type === 'retraction' || r.event_type === 'restatement') },
  ];
  let batches = 0;
  for (const g of groups) {
    for (let i = 0; i < g.rows.length; i += BATCH_MAX) {
      const chunk = g.rows.slice(i, i + BATCH_MAX);
      batches += 1;
      try {
        await sendBatch(db, chunk, config, cfg, { liveMode, isAdjustment: g.isAdjustment, fetchImpl: fetchImpl || fetch, results });
      } catch (err) {
        // Unexpected error: mark the chunk retrying with max backoff
        const rn = new Date().toISOString();
        for (const row of chunk) {
          db.prepare(`UPDATE tracking_upload_queue SET status='retrying', error=?, retries=retries+1, next_retry_at=?, updated_at=? WHERE id=?`)
            .run(String(err?.message || err).slice(0, 400), nextRetryAt(999), rn, row.id);
          results.processed += 1;
          results.retrying = (results.retrying || 0) + 1;
        }
      }
    }
  }
  // Old path: validate + live call per row. Now: one call per batch.
  results.calls_saved = Math.max(0, live.length * (liveMode ? 2 : 1) - batches);

  if (results.processed > 0) {
    console.log(`[tracking] queue ${slug}: processed=${results.processed} accepted=${results.accepted} validated=${results.validated} retrying=${results.retrying} rejected=${results.rejected} expired=${results.expired} batches=${batches}`);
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
