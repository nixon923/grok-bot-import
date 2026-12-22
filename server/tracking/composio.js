// Composio client for Google Ads conversion writes.
// ALLOW_LIST is the ONLY gate: any slug outside it throws immediately (tested).
// Never import the ads read-client here; keep these two clients separate.

import { countComposioCall, sourceForSlug } from '../composioMeter.js';
import { composioTransport } from '../ads/composio.js';
import { NOT_CONFIGURED_CONNECTION, strictComposioGoogleAdsAccount, mcpExecuteTool } from '../ads/composioMcp.js';
import { adsToolArgs } from '../ads/googleAdsArgs.js';

const BASE_DEFAULT = 'https://backend.composio.dev/api/v3.1';

// Exact slugs permitted for tracking writes + one-time setup.
// GOOGLEADS_CREATE_CONVERSION_ACTION replaced by GOOGLEADS_MUTATE_CONVERSION_ACTIONS.
export const ALLOW_LIST = new Set([
  'GOOGLEADS_UPLOAD_CLICK_CONVERSIONS',
  'GOOGLEADS_UPLOAD_CONVERSION_ADJUSTMENTS',
  'GOOGLEADS_MUTATE_CONVERSION_ACTIONS',
]);

export function trackingError(message, code = '') {
  const err = new Error(String(message || 'Tracking request failed.'));
  err.code = code;
  return err;
}

// Guard MUTATE_CONVERSION_ACTIONS: only one create op with the exact allowed shape.
function guardMutateConversionActions(args) {
  const ops = args?.operations;
  if (!Array.isArray(ops) || ops.length !== 1) {
    throw trackingError('MUTATE_CONVERSION_ACTIONS requires exactly one operation.', 'INVALID_MUTATE');
  }
  const op = ops[0];
  if (!op.create) {
    throw trackingError('Only "create" operations are allowed. update/remove are blocked.', 'INVALID_MUTATE');
  }
  if (op.update || op.remove) {
    throw trackingError('update and remove operations are blocked on conversion actions.', 'INVALID_MUTATE');
  }
  const c = op.create;
  if (c.name !== 'Purchase (Server)') {
    throw trackingError(`Conversion action name must be "Purchase (Server)", got "${c.name}".`, 'INVALID_MUTATE');
  }
  if (c.category !== 'PURCHASE') {
    throw trackingError(`Category must be PURCHASE, got "${c.category}".`, 'INVALID_MUTATE');
  }
  if (c.primary_for_goal !== false) {
    throw trackingError('primary_for_goal must be false.', 'INVALID_MUTATE');
  }
  if (c.type !== 'UPLOAD_CLICKS') {
    throw trackingError(`Type must be UPLOAD_CLICKS, got "${c.type}".`, 'INVALID_MUTATE');
  }
  if (c.status !== 'ENABLED') {
    throw trackingError(`Status must be ENABLED, got "${c.status}".`, 'INVALID_MUTATE');
  }
  // R88: MANY_PER_CLICK — Google refuses gbraid/wbraid on one-per-click actions.
  if (c.counting_type !== 'MANY_PER_CLICK') {
    throw trackingError(`counting_type must be MANY_PER_CLICK, got "${c.counting_type}".`, 'INVALID_MUTATE');
  }
}

// Execute a tracking write. Throws if slug is not in ALLOW_LIST.
export async function executeTracking(slug, args, config = {}, fetchImpl = fetch) {
  if (!ALLOW_LIST.has(slug)) {
    throw trackingError(
      `Tracking slug "${slug}" is not on the allow-list. Permitted: ${[...ALLOW_LIST].join(', ')}.`,
      'SLUG_BLOCKED',
    );
  }

  // Extra guard on mutate
  if (slug === 'GOOGLEADS_MUTATE_CONVERSION_ACTIONS') {
    guardMutateConversionActions(args);
  }

  // R86: never fall back to another store's Google login.
  if (!strictComposioGoogleAdsAccount(config.composio_googleads_account || '')) {
    throw trackingError(NOT_CONFIGURED_CONNECTION, 'not_configured');
  }

  args = adsToolArgs(args, config);

  // Consumer ck_ keys only work over Composio Connect MCP, which runs app tools
  // through COMPOSIO_MULTI_EXECUTE_TOOL. Guards above always run first.
  if (composioTransport() === 'mcp') {
    try {
      return await mcpExecuteTool(slug, args, {
        fetchImpl,
        account: config.composio_connected_account_id || undefined,
        // Per-store Google Ads Composio account (from ads_accounts.composio_googleads_account).
        googleadsAccount: config.composio_googleads_account || undefined,
        thought: 'MOAR server-side conversion tracking call',
      });
    } catch (err) {
      throw trackingError(err.message, err.code || 'TOOL_ERROR');
    }
  }

  const base = process.env.COMPOSIO_BASE_URL || BASE_DEFAULT;
  const key = (process.env.COMPOSIO_API_KEY || '').trim();
  if (!key) throw trackingError('COMPOSIO_API_KEY is not set on the server.', 'NO_KEY');

  const body = { arguments: args };
  // Use per-store Composio account override when set.
  body.account = strictComposioGoogleAdsAccount(config.composio_googleads_account || '');
  if (config.composio_connected_account_id) body.connected_account_id = config.composio_connected_account_id;
  const userId = config.composio_user_id || process.env.COMPOSIO_USER_ID || '';
  if (userId) body.user_id = userId;

  countComposioCall(sourceForSlug(slug));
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
// Shape: { customer_id, conversions: [...], partial_failure: true }
export function buildConversionPayload(row, config, validateOnly = false) {
  const customerId = String(config.ads_customer_id || '');
  const actionId = String(config.conversion_action_id || '');
  const conversionAction = `customers/${customerId}/conversionActions/${actionId}`;

  const conversion = {
    conversion_action: conversionAction,
    conversion_date_time: row.conversion_time,
    conversion_value: row.value,
    currency_code: row.currency,
    order_id: String(row.order_id),
  };

  // Exactly one click field: gclid OR gbraid OR wbraid — never combined.
  if (row.click_id && row.click_id_type === 'gclid') conversion.gclid = row.click_id;
  else if (row.click_id && row.click_id_type === 'gbraid') conversion.gbraid = row.click_id;
  else if (row.click_id && row.click_id_type === 'wbraid') conversion.wbraid = row.click_id;

  // User data (Enhanced Conversions) — user_identifiers work with gclid or hashed-only (no click ID).
  // Braid-only → Google ignores identifiers, so don't send them (exactly one click field, no extras).
  // R88: only hashed_email / hashed_phone_number (consent allowing). Google rejects address_info on
  // click uploads ("user identifiers are not supported"), so it is never sent. The hashes stay stored;
  // config.send_address_info is ignored.
  const isGclid = row.click_id_type === 'gclid';
  const isHashedOnly = !row.click_id;
  let hashes = {};
  try { hashes = JSON.parse(row.user_data_hash_json || '{}') || {}; } catch { hashes = {}; }
  if ((isGclid || isHashedOnly) && Object.keys(hashes).length && row.consent_ad_user_data !== 'DENIED') {
    const identifiers = [];
    if (hashes.email) identifiers.push({ hashed_email: hashes.email });
    if (hashes.phone) identifiers.push({ hashed_phone_number: hashes.phone });
    if (identifiers.length) {
      conversion.user_identifiers = identifiers;
      // Google requires user_identifier_source when providing identifiers
      conversion.user_identifier_source = 'FIRST_PARTY';
    }
  }

  // Currency: require valid 3-letter code; fall back to store's configured currency.
  // The Google account is CAD; sending GBP is correct — Google converts at its own rate.
  if (!conversion.currency_code || !/^[A-Z]{3}$/.test(conversion.currency_code)) {
    conversion.currency_code = String(config.store_currency || conversion.currency_code || '').toUpperCase();
  }

  // Consent object — only include when at least one is not UNSPECIFIED.
  const consentAdUserData = row.consent_ad_user_data;
  const consentAdPersonalization = row.consent_ad_personalization;
  if (consentAdUserData !== 'UNSPECIFIED' || consentAdPersonalization !== 'UNSPECIFIED') {
    conversion.consent = {};
    if (consentAdUserData !== 'UNSPECIFIED') conversion.consent.ad_user_data = consentAdUserData;
    if (consentAdPersonalization !== 'UNSPECIFIED') conversion.consent.ad_personalization = consentAdPersonalization;
  }

  // R57: cart_data — only when merchant_id is set, send_cart_data=1, gclid, and items exist.
  if (config.merchant_id && config.send_cart_data && row.click_id_type === 'gclid') {
    const cartItems = JSON.parse(row.cart_json || '[]');
    if (cartItems.length) {
      const idFormat = config.merchant_item_id_format || 'shopify_{country}_{product_id}_{variant_id}';
      const country = (config.feed_country_code || 'US').toUpperCase();
      conversion.cart_data = {
        merchant_id: parseInt(config.merchant_id, 10),
        feed_country_code: country,
        feed_language_code: config.feed_language_code || 'en',
        items: cartItems.map((item) => ({
          product_id: formatItemId(idFormat, item, country),
          quantity: item.quantity,
          unit_price: item.unit_price,
        })),
      };
      // local_transaction_cost = conversion_value - sum(item qty * unit_price)
      const itemsTotal = cartItems.reduce((s, it) => s + it.quantity * it.unit_price, 0);
      const txCost = Math.round((row.value - itemsTotal) * 100) / 100;
      if (txCost > 0) conversion.cart_data.local_transaction_cost = txCost;
    }
  }

  // R57: customer_type — when send_customer_type=1 and new_customer is known.
  if (config.send_customer_type && row.new_customer != null) {
    conversion.customer_type = row.new_customer === 1 ? 'NEW' : 'RETURNING';
  }

  return {
    customer_id: customerId,
    conversions: [conversion],
    partial_failure: true,
    validate_only: validateOnly,
  };
}

// Format a Merchant Center item ID from a template.
function formatItemId(format, item, country) {
  return format
    .replace('{country}', country)
    .replace('{product_id}', item.product_id || '')
    .replace('{variant_id}', item.variant_id || '')
    .replace('{sku}', item.sku || '');
}

// Build the ConversionAdjustmentUploadService payload.
// adjustmentType: 'RETRACTION' | 'RESTATEMENT'
export function buildAdjustmentPayload(row, config, validateOnly = false) {
  const customerId = String(config.ads_customer_id || '');
  const actionId = String(config.conversion_action_id || '');
  const conversionAction = `customers/${customerId}/conversionActions/${actionId}`;

  const adjustment = {
    conversion_action: conversionAction,
    adjustment_type: row.event_type === 'retraction' ? 'RETRACTION' : 'RESTATEMENT',
    order_id: String(row.order_id),
    adjustment_date_time: row.conversion_time,
  };

  if (row.event_type === 'restatement') {
    adjustment.restatement_value = row.value;
    adjustment.restatement_currency_code = row.currency;
  }

  // Consent object.
  const consentAdUserData = row.consent_ad_user_data;
  const consentAdPersonalization = row.consent_ad_personalization;
  if (consentAdUserData !== 'UNSPECIFIED' || consentAdPersonalization !== 'UNSPECIFIED') {
    adjustment.consent = {};
    if (consentAdUserData !== 'UNSPECIFIED') adjustment.consent.ad_user_data = consentAdUserData;
    if (consentAdPersonalization !== 'UNSPECIFIED') adjustment.consent.ad_personalization = consentAdPersonalization;
  }

  return {
    customer_id: customerId,
    conversion_adjustments: [adjustment],
    partial_failure: true,
    validate_only: validateOnly,
  };
}

// Create a conversion action via GOOGLEADS_MUTATE_CONVERSION_ACTIONS.
// Allowed only for one specific shape: "Purchase (Server)", UPLOAD_CLICKS, PURCHASE, ENABLED,
// MANY_PER_CLICK (R88: braids need it), secondary.
export function buildMutateConversionActionArgs(customerId, confirmName, { validateOnly = false } = {}) {
  if (confirmName !== 'Purchase (Server)') {
    throw trackingError(
      'Only "Purchase (Server)" is allowed as the conversion action name. Provide { confirm: "Purchase (Server)" }.',
      'INVALID_ACTION_NAME',
    );
  }
  return {
    customer_id: String(customerId),
    validate_only: validateOnly,
    operations: [
      {
        create: {
          name: 'Purchase (Server)',
          type: 'UPLOAD_CLICKS',
          category: 'PURCHASE',
          status: 'ENABLED',
          counting_type: 'MANY_PER_CLICK',
          primary_for_goal: false,
        },
      },
    ],
  };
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
