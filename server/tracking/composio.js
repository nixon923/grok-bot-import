// Composio client for Google Ads conversion writes.
// ALLOW_LIST is the ONLY gate: any slug outside it throws immediately (tested).
// Never import the ads read-client here; keep these two clients separate.

const BASE_DEFAULT = 'https://backend.composio.dev/api/v3.1';

// Exact slugs permitted for tracking writes + one-time setup.
export const ALLOW_LIST = new Set([
  'GOOGLEADS_UPLOAD_CLICK_CONVERSIONS',
  'GOOGLEADS_UPLOAD_CONVERSION_ADJUSTMENTS',
  'GOOGLEADS_CREATE_CONVERSION_ACTION',
]);

export function trackingError(message, code = '') {
  const err = new Error(String(message || 'Tracking request failed.'));
  err.code = code;
  return err;
}

// Execute a tracking write. Throws if slug is not in ALLOW_LIST.
export async function executeTracking(slug, args, config = {}, fetchImpl = fetch) {
  if (!ALLOW_LIST.has(slug)) {
    throw trackingError(
      `Tracking slug "${slug}" is not on the allow-list. Permitted: ${[...ALLOW_LIST].join(', ')}.`,
      'SLUG_BLOCKED',
    );
  }
  const base = process.env.COMPOSIO_BASE_URL || BASE_DEFAULT;
  const key = (process.env.COMPOSIO_API_KEY || '').trim();
  if (!key) throw trackingError('COMPOSIO_API_KEY is not set on the server.', 'NO_KEY');

  const body = { arguments: args };
  if (config.composio_connected_account_id) body.connected_account_id = config.composio_connected_account_id;
  const userId = config.composio_user_id || process.env.COMPOSIO_USER_ID || '';
  if (userId) body.user_id = userId;

  const res = await fetchImpl(`${base}/tools/execute/${slug}`, {
    method: 'POST',
    headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = json?.error?.slug || json?.error?.code || `HTTP_${res.status}`;
    throw trackingError(json?.error?.message || `Composio ${res.status}`, code);
  }
  if (!json.successful) {
    const detail = typeof json.error === 'string' ? json.error : json?.error?.message;
    throw trackingError(detail || 'Composio call failed', 'TOOL_ERROR');
  }
  return json.data;
}

// Build the ConversionUploadService payload for a queue row.
// validate_only=true runs the Google validation without writing.
export function buildConversionPayload(row, config, validateOnly = false) {
  const args = {
    customer_id: String(config.ads_customer_id || ''),
    conversion_action_id: String(config.conversion_action_id || ''),
    conversion_date_time: row.conversion_time,  // 'YYYY-MM-DD HH:MM:SS+ZZ:ZZ'
    conversion_value: row.value,
    currency_code: row.currency,
    order_id: String(row.order_id),
    validate_only: validateOnly,
  };

  if (row.click_id_type === 'gclid') args.gclid = row.click_id;
  else if (row.click_id_type === 'gbraid') args.gbraid = row.click_id;
  else if (row.click_id_type === 'wbraid') args.wbraid = row.click_id;

  // User data (Enhanced Conversions) — only include when consent allows.
  const hashes = JSON.parse(row.user_data_hash_json || '{}');
  if (Object.keys(hashes).length && row.consent_ad_user_data !== 'DENIED') {
    args.user_identifiers = hashes;
  }

  if (row.consent_ad_user_data !== 'UNSPECIFIED') args.consent_ad_user_data = row.consent_ad_user_data;
  if (row.consent_ad_personalization !== 'UNSPECIFIED') args.consent_ad_personalization = row.consent_ad_personalization;

  return args;
}

// Build the ConversionAdjustmentUploadService payload.
// adjustmentType: 'RETRACTION' | 'RESTATEMENT'
export function buildAdjustmentPayload(row, config, validateOnly = false) {
  const args = {
    customer_id: String(config.ads_customer_id || ''),
    conversion_action_id: String(config.conversion_action_id || ''),
    adjustment_type: row.event_type === 'retraction' ? 'RETRACTION' : 'RESTATEMENT',
    order_id: String(row.order_id),
    adjustment_date_time: row.conversion_time,
    validate_only: validateOnly,
  };
  if (row.event_type === 'restatement') {
    args.restatement_value = row.value;
    args.restatement_currency_code = row.currency;
  }
  return args;
}

// List available Google Ads toolkit tools from Composio.
// Returns { tools: string[], error: string|null }
export async function listGoogleAdsTools(fetchImpl = fetch) {
  const base = process.env.COMPOSIO_BASE_URL || BASE_DEFAULT;
  const key = (process.env.COMPOSIO_API_KEY || '').trim();
  if (!key) return { tools: [], error: 'COMPOSIO_API_KEY not set' };

  try {
    const res = await fetchImpl(`${base}/tools?toolkit=GOOGLEADS&limit=100`, {
      headers: { 'x-api-key': key },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { tools: [], error: `Composio HTTP ${res.status}` };
    const json = await res.json().catch(() => ({}));
    // Response shape varies by API version; try common fields.
    const list = json.tools || json.items || json.data || json.actions || [];
    if (!Array.isArray(list)) return { tools: [], error: 'Unexpected response shape from Composio tools list' };
    const names = list.map((t) => String(t.name || t.slug || t.toolName || '')).filter(Boolean);
    return { tools: names, error: null };
  } catch (err) {
    return { tools: [], error: String(err?.message || err) };
  }
}
