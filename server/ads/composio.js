// Composio client for Google Ads GAQL reads. No Google Ads writes here: budgets and
// pause / resume (opt-in GOOGLE_ADS_WRITES=1) live in ./budgetWrite.js and ./adControl.js.
// Two transports: the Connect MCP (consumer `ck_` key, the default) and the
// Platform REST API (an `ak_` project key). COMPOSIO_TRANSPORT=mcp|rest overrides.
import { countComposioCall, sourceForSlug } from '../composioMeter.js';
import { composioGoogleAdsAccount, mcpSearch, NOT_CONFIGURED_CONNECTION } from './composioMcp.js';
import { adsToolArgs } from './googleAdsArgs.js';
import { adsMockEnabled } from './mock.js';
const BASE_DEFAULT = 'https://backend.composio.dev/api/v3.1';

export function adsError(message, code = '') {
  const error = new Error(String(message || 'Ads request failed.'));
  error.code = code;
  return error;
}

export async function execute(slug, args, account = {}, fetchImpl = fetch) {
  const base = process.env.COMPOSIO_BASE_URL || BASE_DEFAULT;
  const body = { arguments: adsToolArgs(args, account) };
  if (String(slug || '').startsWith('GOOGLEADS_')) {
    body.account = composioGoogleAdsAccount(account.composio_googleads_account || null, account.store_slug || null);
    if (!body.account) throw adsError(NOT_CONFIGURED_CONNECTION, 'not_configured');
  }
  if (account.composio_connected_account_id) body.connected_account_id = account.composio_connected_account_id;
  const userId = account.composio_user_id || process.env.COMPOSIO_USER_ID || '';
  if (userId) body.user_id = userId;
  const key = (process.env.COMPOSIO_API_KEY || '').trim();
  countComposioCall(sourceForSlug(slug));
  const res = await fetchImpl(`${base}/tools/execute/${slug}`, {
    method: 'POST',
    headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = json?.error?.slug || json?.error?.code || `HTTP_${res.status}`;
    throw adsError(json?.error?.message || `Composio ${res.status}`, code);
  }
  if (!json.successful) {
    const detail = typeof json.error === 'string' ? json.error : json?.error?.message;
    throw adsError(detail || 'Composio call failed', 'TOOL_ERROR');
  }
  return json.data;
}

export function gaqlDaily(date) {
  return (
    'SELECT segments.product_item_id, segments.product_title, metrics.cost_micros, metrics.clicks, '
    + 'metrics.impressions, metrics.conversions, metrics.conversions_value '
    + 'FROM shopping_performance_view '
    + `WHERE segments.date = '${date}'`
  );
}

export function composioTransport() {
  if (adsMockEnabled()) return 'rest'; // the mock answers REST-shaped calls
  const forced = (process.env.COMPOSIO_TRANSPORT || '').trim().toLowerCase();
  if (forced === 'mcp' || forced === 'rest') return forced;
  return (process.env.COMPOSIO_API_KEY || '').trim().startsWith('ak_') ? 'rest' : 'mcp';
}

export async function searchGaql(query, account, fetchImpl = fetch, { transport = composioTransport(), stats } = {}) {
  if (transport === 'mcp') return mcpSearch(query, account, { fetchImpl, stats });
  if (stats) { stats.rest_calls = (stats.rest_calls || 0) + 1; stats.tool_calls = (stats.tool_calls || 0) + 1; }
  const data = await execute(
    'GOOGLEADS_SEARCH_STREAM_GAQL',
    adsToolArgs({ query, customer_id: String(account.customer_id || '') }, account),
    account,
    fetchImpl,
  );
  // SEARCH_STREAM may return { results: [...] } or an array of chunks with .results
  if (Array.isArray(data)) return data.flatMap((chunk) => chunk?.results || []);
  return data?.results || [];
}

function num(value) {
  if (value == null || value === '') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// Accepts camelCase and snake_case row shapes; coerces string numbers.
export function parseGaqlRow(row) {
  const segments = row?.segments || {};
  const metrics = row?.metrics || {};
  return {
    item_id: String(segments.productItemId ?? segments.product_item_id ?? ''),
    title: String(segments.productTitle ?? segments.product_title ?? ''),
    impressions: num(metrics.impressions),
    clicks: num(metrics.clicks),
    cost_micros: num(metrics.costMicros ?? metrics.cost_micros),
    conversions: num(metrics.conversions),
    conversions_value: num(metrics.conversionsValue ?? metrics.conversions_value),
  };
}

const ITEM_ID = /^shopify_[a-z]{2}_(\d+)_(\d+)$/i;

// shopify_us_<productId>_<variantId>, case-insensitive. Non-matching rows are Unmapped.
export function parseItemId(itemId) {
  const match = ITEM_ID.exec(String(itemId || '').trim());
  if (!match) return null;
  return { product_id: match[1], variant_id: match[2] };
}

export function mapPermissionError(error, customerId) {
  const text = String(error?.message || '');
  if (/PERMISSION_DENIED/i.test(text) || error?.code === 'PERMISSION_DENIED') {
    return `This Google login can't open account ${customerId}. Use the connection that has access (often a manager account) in Ads settings.`;
  }
  if (!(process.env.COMPOSIO_API_KEY || '').trim()) {
    return 'COMPOSIO_API_KEY is not set on the server.';
  }
  return text;
}
