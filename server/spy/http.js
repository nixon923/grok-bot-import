export function errorDetail(error) {
  const cause = error?.cause;
  return [error?.message, cause?.code, cause?.message].filter(Boolean).join(' ').slice(0, 180);
}

export function classifyResponse({ status, finalUrl, domain, error }) {
  const message = errorDetail(error);
  if (error) {
    if (/ssl|certificate|handshake|cert_|UNABLE_TO_VERIFY|ERR_SSL/i.test(message)) {
      return { health: 'ssl_failure', detail: message };
    }
    return { health: 'error', detail: message || 'Request failed.' };
  }
  if (status === 401 || status === 403) return { health: 'blocked_401', detail: `HTTP ${status}` };
  if (status === 404) return { health: 'not_shopify', detail: 'HTTP 404' };
  if (status === 429) return { health: 'error', detail: 'HTTP 429' };
  let host = '';
  try {
    host = new URL(finalUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    host = '';
  }
  const origin = String(domain || '').toLowerCase().replace(/^www\./, '');
  if (host && origin && host !== origin) {
    return { health: 'redirect_other_domain', detail: host };
  }
  if (status >= 200 && status < 300) return { health: 'ok', detail: '' };
  return { health: 'error', detail: status ? `HTTP ${status}` : 'No response' };
}

export async function fetchWithBackoff(url, { fetchImpl = fetch, sleep, retries = 4, baseMs = 500, timeoutMs = 20000 } = {}) {
  let wait = baseMs;
  let last;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        redirect: 'follow',
        headers: { 'User-Agent': 'MOAR-Import-Spy/0.1', Accept: '*/*' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      last = response;
      if (response.status !== 429) return response;
      if (attempt === retries) return response;
      const retryAfter = Number(response.headers?.get?.('retry-after'));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : wait;
      if (sleep) await sleep(delay);
      wait = Math.min(wait * 2, 30000);
    } catch (error) {
      const detail = errorDetail(error);
      if (/ssl|certificate|handshake|ERR_SSL|ECONNREFUSED|ENOTFOUND/i.test(detail)) throw error;
      if (attempt === retries) throw error;
      if (sleep) await sleep(wait);
      wait = Math.min(wait * 2, 30000);
    }
  }
  return last;
}

export function projectSpyRun({
  stores = 500,
  products = 400,
  productPages = 4,
  bestPages = 6,
  delayMs = 400,
  requestMs = 350,
  concurrency = 4,
  historyDays = 14,
} = {}) {
  const requestsPerStore = productPages + bestPages;
  const requests = stores * requestsPerStore;
  const secondsPerStore = (requestsPerStore * (delayMs + requestMs)) / 1000;
  const wallMinutes = Math.round((Math.ceil(stores / concurrency) * secondsPerStore) / 60);
  const productMb = (stores * products * 450) / 1e6;
  const rankMb = (stores * 200 * historyDays * 48) / 1e6;
  return {
    requests,
    requests_per_store: requestsPerStore,
    wall_minutes: wallMinutes,
    db_mb: Math.round(productMb + rankMb),
    history_days: historyDays,
  };
}
