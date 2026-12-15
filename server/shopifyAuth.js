import { createHash } from 'node:crypto';
import { decryptAppSecret, encryptAppSecret } from './crypto.js';

const EARLY_MS = 60 * 60 * 1000;
const memory = new Map();

// Draft publish uses write_products for the product, the staged upload, and productCreateMedia.
// write_products covers read_products. write_files is not required. A draft is not published,
// so write_publications is not required.
export const REQUIRED_SCOPES = ['write_products', 'read_products'];

export function parseScopes(value) {
  if (Array.isArray(value)) return value.map((scope) => String(scope).trim()).filter(Boolean);
  return String(value || '').split(/[,\s]+/).map((scope) => scope.trim()).filter(Boolean);
}

export function scopeGranted(granted, needed) {
  const have = new Set(parseScopes(granted));
  if (have.has(needed)) return true;
  if (needed.startsWith('read_') && have.has(`write_${needed.slice(5)}`)) return true;
  return false;
}

export function missingScopes(granted) {
  return REQUIRED_SCOPES.filter((scope) => !scopeGranted(granted, scope));
}

export function clearShopifyTokenMemory(slug) {
  if (slug) memory.delete(slug);
  else memory.clear();
}

function fingerOf(domain, clientId, clientSecret) {
  return createHash('sha256').update(`${domain}\n${clientId}\n${clientSecret}`).digest('hex');
}

function stillFresh(exp) {
  return Number.isFinite(exp) && exp - EARLY_MS > Date.now();
}

function readCache(db, slug) {
  if (!db) return null;
  const row = db.prepare('SELECT shopify_token_cache_enc, shopify_token_expires_at, shopify_scopes FROM stores WHERE slug = ?').get(slug);
  if (!row) return null;
  return {
    token: decryptAppSecret(row.shopify_token_cache_enc),
    exp: Date.parse(row.shopify_token_expires_at || ''),
    scopes: row.shopify_scopes || '',
  };
}

function writeCache(db, slug, { token, exp, scopes }) {
  if (!db) return;
  try {
    db.prepare('UPDATE stores SET shopify_token_cache_enc = ?, shopify_token_expires_at = ?, shopify_scopes = ? WHERE slug = ?').run(
      encryptAppSecret(token),
      new Date(exp).toISOString(),
      String(scopes || ''),
      slug,
    );
  } catch (error) {
    console.error(`Shopify token was minted but not stored. ${error.message}`);
  }
}

function clearCache(db, slug) {
  memory.delete(slug);
  if (!db) return;
  db.prepare(`UPDATE stores SET shopify_token_cache_enc = '', shopify_token_expires_at = '' WHERE slug = ?`).run(slug);
}

export function shopifyConfigured(store) {
  const domain = String(store?.shopify_domain || store?.shop_domain || '').trim();
  if (!domain) return false;
  if (String(store?.shopify_client_id || '').trim() && String(store?.shopify_client_secret || '').trim()) return true;
  return Boolean(String(store?.access_token || '').trim());
}

export async function getShopifyAccessToken(db, store, { fetchImpl = fetch, force = false } = {}) {
  let domain = '';
  try {
    const { normalizeShopDomain } = await import('./shopify.js');
    domain = normalizeShopDomain(store?.shopify_domain || store?.shop_domain || '');
  } catch (error) {
    const wrapped = new Error(error.message);
    wrapped.code = 'SHOPIFY_MISSING';
    throw wrapped;
  }
  const clientId = String(store?.shopify_client_id || '').trim();
  const clientSecret = String(store?.shopify_client_secret || '').trim();
  if (clientId && clientSecret && domain) {
    return mintOrCache(db, store, { domain, clientId, clientSecret, fetchImpl, force });
  }
  const token = String(store?.access_token || '').trim();
  if (domain && token) return { domain, token, mode: 'static', scopes: store?.shopify_scopes || '' };
  const missing = [];
  if (!domain) missing.push('shop domain');
  missing.push('Dev Dashboard client id and secret, or an Admin API access token');
  const error = new Error(`Shopify credentials missing for ${store?.slug || 'shop'} (${store?.name || 'shop'}): ${missing.join(' and ')}. Add them in Settings.`);
  error.code = 'SHOPIFY_MISSING';
  throw error;
}

async function mintOrCache(db, store, { domain, clientId, clientSecret, fetchImpl, force }) {
  const slug = store.slug;
  const finger = fingerOf(domain, clientId, clientSecret);
  if (!force) {
    const cached = memory.get(slug);
    if (cached && cached.finger === finger && stillFresh(cached.exp)) {
      return { domain, token: cached.token, mode: 'client', scopes: cached.scopes };
    }
    const row = readCache(db, slug);
    if (row?.token && stillFresh(row.exp)) {
      memory.set(slug, { token: row.token, exp: row.exp, scopes: row.scopes, finger });
      return { domain, token: row.token, mode: 'client', scopes: row.scopes };
    }
  }
  const minted = await mintClientCredentials(domain, clientId, clientSecret, fetchImpl);
  memory.set(slug, { token: minted.token, exp: minted.exp, scopes: minted.scopes, finger });
  writeCache(db, slug, minted);
  return { domain, token: minted.token, mode: 'client', scopes: minted.scopes };
}

async function mintClientCredentials(domain, clientId, clientSecret, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`https://${domain}/admin/oauth/access_token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'User-Agent': 'MOAR-Import/0.1',
      },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
      }).toString(),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw new Error(`Could not reach Shopify to mint a token for ${domain}.`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Shopify refused the app credentials for ${domain} (HTTP ${response.status}). ${redact(text)}`);
  }
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`Shopify token response for ${domain} was not JSON.`);
  }
  const token = String(body.access_token || '').trim();
  if (!token) throw new Error(`Shopify did not return an access token for ${domain}.`);
  const expiresIn = Number(body.expires_in);
  const seconds = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 86399;
  return {
    token,
    exp: Date.now() + seconds * 1000,
    scopes: String(body.scope || ''),
  };
}

export function shopifyHttpTimeoutMs() {
  const n = Number(process.env.SHOPIFY_HTTP_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

/** Race a promise against a timer. Works even when the underlying fetch ignores AbortSignal. */
export function withTimeout(promise, ms, label = 'Shopify request', onTimeout = null) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { onTimeout?.(); } catch { /* ignore */ }
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.code = 'ETIMEDOUT';
      err.isTimeout = true;
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function shopifyAdminFetch(db, store, url, init = {}, { fetchImpl = fetch, attempt = 0 } = {}) {
  const auth = await withTimeout(getShopifyAccessToken(db, store, { fetchImpl, force: attempt > 0 }), shopifyHttpTimeoutMs(), 'Shopify token request');
  const headers = {
    'User-Agent': 'MOAR-Import/0.1',
    ...(init.headers || {}),
    'X-Shopify-Access-Token': auth.token,
  };
  const timeoutMs = shopifyHttpTimeoutMs();
  const controller = new AbortController();
  const response = await withTimeout(
    Promise.resolve(fetchImpl(url, { signal: controller.signal, ...init, headers })),
    timeoutMs, 'Shopify request', () => controller.abort(),
  );
  if (response.status === 401 && auth.mode === 'client' && attempt < 1) {
    clearCache(db, store.slug);
    return shopifyAdminFetch(db, store, url, init, { fetchImpl, attempt: 1 });
  }
  return response;
}

function redact(text) {
  return String(text || '')
    .replace(/client_secret=[^&\s]+/gi, 'client_secret=REDACTED')
    .replace(/shps{1,2}_[A-Za-z0-9]+/g, 'REDACTED')
    .slice(0, 180);
}
