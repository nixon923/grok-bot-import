// R113: one door to the Meta Marketing API for reports, budgets and pause / resume.
// A store's own token (META_ACCESS_TOKEN_<SLUG>) is used when it is set. Without one, or when
// that token is not allowed to do something, the call goes through the Meta Ads login
// connected in Composio. The Conversions API keeps using the token only.
import { getToken, metaApiVersion, metaFetch } from './routes.js';
import { mcpCall } from '../ads/composioMcp.js';

export const META_TOOLKIT = 'metaads';
export const META_NOT_CONNECTED = 'meta_not_connected';
// Meta: expired / invalid token, and the permission errors.
const AUTH_CODES = new Set([10, 190, 200, 294]);

function composioReady(env = process.env) {
  return Boolean((env.COMPOSIO_API_KEY || '').trim()) && !['0', 'off', 'false'].includes(String(env.META_VIA_COMPOSIO || '').trim().toLowerCase());
}

/** null = Meta cannot be reached for this store at all. */
export function metaAccess(slug) {
  const token = getToken(slug);
  const composio = composioReady();
  return token || composio ? { token, composio } : null;
}

function err(message, code) { const e = new Error(message); e.code = code; return e; }

async function composioMeta(path, { method = 'GET', params = {}, body = null } = {}, fetchImpl) {
  let parsed;
  try {
    parsed = await mcpCall('COMPOSIO_PROXY_EXECUTE', {
      toolkit_slug: META_TOOLKIT,
      endpoint: `https://graph.facebook.com/${metaApiVersion()}${path}`,
      method,
      parameters: Object.entries(params).map(([name, value]) => ({ name, value: String(value), type: 'query' })),
      ...(body ? { body } : {}),
    }, { fetchImpl });
  } catch (e) {
    if (/no active connection|not connected|connect the toolkit/i.test(String(e?.message))) throw err(META_NOT_CONNECTED, META_NOT_CONNECTED);
    throw e;
  }
  const out = parsed.data || {};
  let data = out.data;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
  if (data?.error) {
    const e = err(String(data.error.error_user_msg || data.error.message || 'Meta refused the request.'), 'META_ERROR');
    e.metaCode = data.error.code; e.metaStatus = Number(out.status) || 400;
    throw e;
  }
  if (Number(out.status) >= 400) throw err(`Meta API HTTP ${out.status}`, 'META_ERROR');
  // A big answer comes back as a preview plus a file: never trust a preview.
  if (!data || typeof data !== 'object' || out.remote_file_info) throw err('Meta response was too large to read through Composio.', 'TOO_LARGE');
  return data;
}

/** One Marketing API call. path starts with "/". Throws on any failure. */
export async function metaRequest(access, path, opts = {}, fetchImpl = fetch) {
  const { method = 'GET', params = {}, body = null } = opts;
  if (access?.token) {
    try {
      return await metaFetch(path, { method, params, body }, access.token, fetchImpl);
    } catch (e) {
      if (!access.composio || !AUTH_CODES.has(Number(e?.metaCode))) throw e;
      try { return await composioMeta(path, { method, params, body }, fetchImpl); }
      catch (e2) { throw e2.code === META_NOT_CONNECTED ? e : e2; } // the token's own error says more
    }
  }
  if (!access?.composio) throw err('no_token', 'no_token');
  return composioMeta(path, { method, params, body }, fetchImpl);
}

/** Every page of a Meta list. Through Composio the pages are small and shrink when one is too large. */
export async function metaList(access, path, params = {}, fetchImpl = fetch, { maxPages = 40 } = {}) {
  const out = [];
  let after = '';
  let limit = access?.token ? Number(params.limit) || 500 : Math.min(Number(params.limit) || 100, 100);
  for (let page = 0; page < maxPages; page++) {
    let data;
    try {
      data = await metaRequest(access, path, { params: { ...params, limit: String(limit), ...(after ? { after } : {}) } }, fetchImpl);
    } catch (e) {
      if (e.code !== 'TOO_LARGE' || limit <= 5) throw e;
      limit = Math.max(5, Math.floor(limit / 4));
      continue;
    }
    if (Array.isArray(data?.data)) out.push(...data.data);
    const cursor = data?.paging?.cursors?.after;
    if (!data?.paging?.next || !cursor || cursor === after) return out;
    after = cursor;
  }
  return out;
}

// Meta sends budgets in the currency's smallest unit; these currencies have no cents.
const NO_CENTS = new Set(['CLP', 'COP', 'CRC', 'HUF', 'ISK', 'IDR', 'JPY', 'KRW', 'PYG', 'TWD', 'VND']);
export const metaUnit = (currency) => (NO_CENTS.has(String(currency || '').toUpperCase()) ? 1 : 100);
