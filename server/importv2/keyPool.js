/**
 * API key pool for Gemini and Kie.
 * Round-robin across healthy keys, 429/quota → 60 s cooldown.
 * Never logs key values.
 */

const COOLDOWN_MS = 60_000;

function createKeyPool(keys) {
  if (!keys.length) return null;
  let idx = 0;
  const cooldowns = new Map(); // key → expiry ms

  function healthyKeys() {
    const now = Date.now();
    return keys.filter((k) => !cooldowns.has(k) || cooldowns.get(k) < now);
  }

  function pick() {
    const h = healthyKeys();
    if (!h.length) return null;
    const key = h[idx % h.length];
    idx = (idx + 1) % Math.max(1, h.length);
    return key;
  }

  function markError(key, status) {
    const is429 = status === 429 || (typeof status === 'string' && /429|quota/i.test(status));
    if (is429) cooldowns.set(key, Date.now() + COOLDOWN_MS);
  }

  async function call(fn) {
    const tried = new Set();
    while (true) {
      const key = pick();
      if (!key || tried.has(key)) {
        // All keys exhausted or on cooldown — wait if any cooling down
        const remaining = keys.filter((k) => cooldowns.has(k) && cooldowns.get(k) >= Date.now());
        if (remaining.length && tried.size < keys.length) {
          const minExpiry = Math.min(...remaining.map((k) => cooldowns.get(k)));
          await new Promise((r) => setTimeout(r, Math.min(minExpiry - Date.now() + 50, 5000)));
          continue;
        }
        throw new Error('All API keys are on cooldown or quota exceeded.');
      }
      tried.add(key);
      try {
        return await fn(key);
      } catch (err) {
        const status = err.status || err.httpStatus || 0;
        const is429 = status === 429 || /429|quota/i.test(String(err.message || ''));
        if (is429) {
          markError(key, 429);
          continue;
        }
        throw err;
      }
    }
  }

  return { call, healthyCount: () => healthyKeys().length, size: keys.length };
}

function readKeyList(prefix) {
  const keys = [];
  // e.g. GEMINI_API_KEY, GEMINI_API_KEY_2 ... GEMINI_API_KEY_10
  for (let i = 1; i <= 10; i++) {
    const name = i === 1 ? prefix : `${prefix}_${i}`;
    const val = (process.env[name] || '').trim();
    if (val) keys.push(val);
  }
  return keys;
}

export function createGeminiPool() {
  const keys = readKeyList('GEMINI_API_KEY');
  // Also check GOOGLE_API_KEY as fallback
  if (!keys.length) {
    const googleKey = (process.env.GOOGLE_API_KEY || '').trim();
    if (googleKey) keys.push(googleKey);
  }
  return createKeyPool(keys);
}

export function createKiePool() {
  const keys = readKeyList('KIE_API_KEY');
  return createKeyPool(keys);
}
