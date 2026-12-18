// R96: competitor stores — add (with crawl on add), preview suggestions, edit, remove,
// crawl state, category suggestion, weekly due list and the one-time migration.
import { normalizeDomain } from './parse.js';
import { fetchWithBackoff } from './http.js';
import { enqueueSpyRefresh, getSpyStore } from './repo.js';

export const CATEGORIES = ['General', 'Home', 'Fashion', 'Women', 'Men'];
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const OWN_DUE_MS = 23 * 60 * 60 * 1000; // own stores feed My Feeds: keep them daily

function nowIso() {
  return new Date().toISOString();
}

export function normalizeCategory(value) {
  const text = String(value || '').trim().toLowerCase();
  return CATEGORIES.find((item) => item.toLowerCase() === text) || 'General';
}

// "gb/us", "UK", ["DE","NL"] → "GB/US", "GB", "DE/NL". Unknown tokens are dropped.
export function normalizeCountry(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[\s/,|]+/);
  const out = [];
  for (const raw of list) {
    let code = String(raw || '').trim().toUpperCase();
    if (code === 'UK') code = 'GB';
    if (!/^[A-Z]{2}$/.test(code) || out.includes(code)) continue;
    out.push(code);
  }
  return out.join('/');
}

export function countriesOf(market) {
  const value = normalizeCountry(market);
  return value ? value.split('/') : [];
}

function cleanReviews(value) {
  if (value == null || value === '') return null;
  const n = Math.round(Number(String(value).replace(/[,\s]/g, '')));
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function cleanScore(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 5) return null;
  return Math.round(n * 10) / 10;
}

// ── Country suggestion (never meta.json.country, which is the business address) ──

const TLD_COUNTRY = {
  'co.uk': 'GB', 'org.uk': 'GB', uk: 'GB', 'com.au': 'AU', au: 'AU', 'co.nz': 'NZ', nz: 'NZ',
  de: 'DE', nl: 'NL', fr: 'FR', ch: 'CH', at: 'AT', be: 'BE', it: 'IT', es: 'ES', ie: 'IE',
  se: 'SE', dk: 'DK', no: 'NO', fi: 'FI', pl: 'PL', pt: 'PT', ca: 'CA', jp: 'JP', 'co.jp': 'JP',
};
const CURRENCY_COUNTRY = { GBP: 'GB', AUD: 'AU', CAD: 'CA', CHF: 'CH', NZD: 'NZ', SEK: 'SE', DKK: 'DK', NOK: 'NO', JPY: 'JP', PLN: 'PL' };

export function suggestCountry({ domain = '', shipsTo = [], currency = '' } = {}) {
  const ships = (Array.isArray(shipsTo) ? shipsTo : [])
    .map((code) => String(code || '').trim().toUpperCase())
    .filter((code) => /^[A-Z]{2}$/.test(code))
    .map((code) => (code === 'UK' ? 'GB' : code));
  const unique = [...new Set(ships)];
  if (unique.length === 1) return { country: unique[0], reason: 'ships_to' };
  const host = String(domain || '').toLowerCase();
  const parts = host.split('.');
  const two = parts.slice(-2).join('.');
  const one = parts.at(-1);
  const tld = TLD_COUNTRY[two] || TLD_COUNTRY[one];
  if (tld) return { country: tld, reason: 'domain' };
  const fromCurrency = CURRENCY_COUNTRY[String(currency || '').toUpperCase()];
  if (fromCurrency) return { country: fromCurrency, reason: 'currency' };
  return { country: '', reason: '' };
}

async function getJson(url, fetchImpl) {
  try {
    const response = await fetchWithBackoff(url, { fetchImpl, retries: 1, baseMs: 300, timeoutMs: 10000 });
    if (!response || response.status < 200 || response.status >= 300) return { ok: false, status: response?.status || 0, body: null };
    const text = await response.text();
    try { return { ok: true, status: response.status, body: JSON.parse(text) }; } catch { return { ok: true, status: response.status, body: null }; }
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

export async function previewStore(db, url, { fetchImpl = fetch } = {}) {
  const domain = normalizeDomain(url);
  const existing = db.prepare('SELECT id, name FROM spy_stores WHERE domain = ?').get(domain);
  const [meta, probe] = await Promise.all([
    getJson(`https://${domain}/meta.json`, fetchImpl),
    getJson(`https://${domain}/products.json?limit=1`, fetchImpl),
  ]);
  const info = meta.body && typeof meta.body === 'object' ? meta.body : {};
  const currency = String(info.currency || '').toUpperCase().slice(0, 3);
  const suggestion = suggestCountry({ domain, shipsTo: info.ships_to_countries, currency });
  return {
    domain,
    name: String(info.name || existing?.name || '').slice(0, 120),
    is_shopify: Boolean(probe.body && Array.isArray(probe.body.products)),
    reachable: Boolean(meta.status || probe.status),
    exists: Boolean(existing),
    store_id: existing?.id || null,
    suggested_country: suggestion.country,
    country_reason: suggestion.reason,
    currency,
  };
}

// ── Crawl state (single process: in-memory queue marks) ──

const pending = new Map(); // store id → 'queued' | 'crawling'

export function pendingState(id) {
  return pending.get(Number(id)) || '';
}

// Queues a crawl through the shared Spy chain; returns immediately.
export function queueCrawl(db, storeId, { refresh } = {}) {
  const id = Number(storeId);
  if (pending.has(id)) return 'queued';
  pending.set(id, 'queued');
  const onStart = () => pending.set(id, 'crawling');
  const run = refresh
    ? Promise.resolve().then(() => { onStart(); return refresh(db, id); })
    : enqueueSpyRefresh(db, id, { onStart });
  run
    .then(() => { applySuggestedCategory(db, id); applySuggestedCountry(db, id); })
    .catch((error) => console.error('Spy crawl failed', id, error?.message || error))
    .finally(() => pending.delete(id));
  return 'queued';
}

export function crawlState(store) {
  const queued = pendingState(store.id);
  if (queued) return queued;
  if (!store.last_fetch_at) return 'never';
  return store.health === 'ok' ? 'ok' : 'failed';
}

const HEALTH_REASON = {
  not_shopify: 'Not a Shopify store',
  blocked_401: 'Blocked',
  redirect_other_domain: 'Redirects elsewhere',
  ssl_failure: "Couldn't reach",
  error: "Couldn't reach",
};

export function healthReason(health) {
  if (!health || health === 'ok') return '';
  return HEALTH_REASON[health] || "Couldn't reach";
}

// ── Category suggestion from crawled products ──

export function suggestCategory(db, storeId) {
  const counts = { women: 0, men: 0, home: 0, misc: 0 };
  let total = 0;
  for (const row of db.prepare(`SELECT class_department AS d, COUNT(*) AS n FROM spy_products WHERE store_id = ? GROUP BY class_department`).all(storeId)) {
    const key = row.d in counts ? row.d : 'misc';
    counts[key] += row.n;
    total += row.n;
  }
  if (!total) return '';
  for (const [dept, label] of [['women', 'Women'], ['men', 'Men'], ['home', 'Home']]) {
    if (counts[dept] / total >= 0.6) return label;
  }
  if (counts.women / total >= 0.25 && counts.men / total >= 0.25) return 'Fashion';
  return 'General';
}

// After a crawl: fill a blank country from the store's currency (GBP → GB …), never overwrite.
export function applySuggestedCountry(db, storeId) {
  const store = db.prepare('SELECT id, domain, market, currency FROM spy_stores WHERE id = ?').get(storeId);
  if (!store || store.market) return store?.market || '';
  const { country } = suggestCountry({ domain: store.domain, currency: store.currency });
  if (country) db.prepare('UPDATE spy_stores SET market = ?, updated_at = ? WHERE id = ?').run(country, nowIso(), storeId);
  return country;
}

export function applySuggestedCategory(db, storeId) {
  const store = db.prepare('SELECT id, category, category_manual FROM spy_stores WHERE id = ?').get(storeId);
  if (!store || store.category_manual) return store?.category || '';
  const next = suggestCategory(db, storeId) || store.category || 'General';
  if (next !== store.category) db.prepare('UPDATE spy_stores SET category = ?, updated_at = ? WHERE id = ?').run(next, nowIso(), storeId);
  return next;
}

// ── Add / edit / remove ──

function inputUrls(body) {
  if (Array.isArray(body.urls)) return body.urls;
  return String(body.url || '').split(/\r?\n/);
}

// New-form add: { url | urls[], country, category, trustpilot_reviews, trustpilot_score, name }.
// Never overwrites an existing domain. Queues a crawl for each new store.
export function addCompetitors(db, body = {}, { queue = (id) => queueCrawl(db, id) } = {}) {
  const urls = inputUrls(body).map((value) => String(value || '').trim()).filter(Boolean);
  if (!urls.length) throw Object.assign(new Error('Paste a store URL.'), { status: 400 });
  const single = urls.length === 1;
  const stamp = nowIso();
  const results = [];
  const seen = new Set();
  for (const raw of urls.slice(0, 100)) {
    let domain;
    try { domain = normalizeDomain(raw); } catch { results.push({ input: raw, status: 'invalid' }); continue; }
    if (seen.has(domain)) continue;
    seen.add(domain);
    const existing = db.prepare('SELECT id, name FROM spy_stores WHERE domain = ?').get(domain);
    if (existing) {
      results.push({ input: raw, domain, id: existing.id, name: existing.name, status: 'exists', exists: true });
      continue;
    }
    // With several URLs, per-store fields are hidden in the UI: only a per-URL country hint applies.
    const country = normalizeCountry(single ? body.country : suggestCountry({ domain }).country);
    const pickedCategory = single && body.category ? normalizeCategory(body.category) : '';
    const info = db.prepare(
      `INSERT INTO spy_stores (
        domain, name, cohort, category, market, trustpilot_reviews, trustpilot_score, category_manual, own_slug, enabled,
        health, health_detail, best_sellers, created_at, updated_at
      ) VALUES (?, ?, 'competitor', ?, ?, ?, ?, ?, '', 1, '', '', '', ?, ?)`,
    ).run(
      domain,
      String((single && body.name) || domain).trim().slice(0, 120) || domain,
      pickedCategory || 'General',
      country,
      single ? cleanReviews(body.trustpilot_reviews) : null,
      single ? cleanScore(body.trustpilot_score) : null,
      pickedCategory ? 1 : 0,
      stamp,
      stamp,
    );
    const id = Number(info.lastInsertRowid);
    const crawl = queue(id);
    results.push({ input: raw, domain, id, status: 'added', exists: false, crawl: crawl || 'queued' });
  }
  return { results, ids: results.filter((row) => row.id).map((row) => row.id) };
}

export function updateCompetitor(db, id, patch = {}) {
  const store = getSpyStore(db, id);
  if (!store) throw Object.assign(new Error('Spy store not found.'), { status: 404 });
  const sets = [];
  const params = [];
  if (patch.name !== undefined) {
    const name = String(patch.name || '').trim().slice(0, 120);
    sets.push('name = ?');
    params.push(name || store.domain);
  }
  if (patch.country !== undefined || patch.market !== undefined) {
    sets.push('market = ?');
    params.push(normalizeCountry(patch.country ?? patch.market));
  }
  if (patch.category !== undefined) {
    sets.push('category = ?', 'category_manual = 1');
    params.push(normalizeCategory(patch.category));
  }
  if (patch.trustpilot_reviews !== undefined) {
    sets.push('trustpilot_reviews = ?');
    params.push(cleanReviews(patch.trustpilot_reviews));
  }
  if (patch.trustpilot_score !== undefined) {
    sets.push('trustpilot_score = ?');
    params.push(cleanScore(patch.trustpilot_score));
  }
  if (sets.length) {
    db.prepare(`UPDATE spy_stores SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...params, nowIso(), id);
  }
  return getSpyStore(db, id);
}

export function removeCompetitor(db, id) {
  const store = getSpyStore(db, id);
  if (!store) throw Object.assign(new Error('Spy store not found.'), { status: 404 });
  if (store.cohort === 'own') throw Object.assign(new Error('Own stores cannot be removed here.'), { status: 400 });
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM spy_signals WHERE store_id = ?').run(id);
    db.prepare('DELETE FROM spy_ranks WHERE run_id IN (SELECT id FROM spy_runs WHERE store_id = ?)').run(id);
    db.prepare('DELETE FROM spy_ranks WHERE product_id IN (SELECT id FROM spy_products WHERE store_id = ?)').run(id);
    db.prepare('DELETE FROM spy_runs WHERE store_id = ?').run(id);
    // Open AI Picks shelf rows from this store would point at missing products.
    try {
      db.prepare(`UPDATE pick_items SET status = 'skipped' WHERE source = 'spy' AND status = 'open' AND source_id IN (SELECT id FROM spy_products WHERE store_id = ?)`).run(id);
    } catch { /* picks schema may be absent in isolated tests */ }
    const products = db.prepare('DELETE FROM spy_products WHERE store_id = ?').run(id).changes;
    db.prepare('DELETE FROM spy_stores WHERE id = ?').run(id);
    db.exec('COMMIT');
    pending.delete(Number(id));
    return { id: Number(id), removed: true, products };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// ── Light read model (home list, store header, status polling) ──

const NEW_DAYS = 7;

function weekAgoIso(now = new Date()) {
  return new Date(now.getTime() - NEW_DAYS * 24 * 60 * 60 * 1000).toISOString();
}

export function thumbUrl(url) {
  const value = String(url || '').trim();
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const parsed = new URL(value);
    const shopify = /(^|\.)cdn\.shopify\.com$/i.test(parsed.hostname) || parsed.pathname.includes('/cdn/shop/');
    if (!shopify) return value;
    parsed.searchParams.set('width', '160');
    return parsed.toString();
  } catch {
    return value;
  }
}

const STORE_SQL = `
  SELECT s.id, s.domain, s.name, s.cohort, s.market, s.category, s.category_manual, s.trustpilot_reviews, s.trustpilot_score,
    s.health, s.health_detail, s.folder_id, s.enabled, s.currency, s.last_fetch_at, s.last_attempt_at,
    (SELECT COUNT(*) FROM spy_products p WHERE p.store_id = s.id AND p.status != 'skipped') AS product_count,
    (SELECT COUNT(*) FROM spy_products p WHERE p.store_id = s.id AND p.status != 'skipped'
       AND s.catalog_fetches >= 2 AND p.first_seen_at > IFNULL(s.baseline_at, '') AND p.first_seen_at >= ?) AS new_week,
    (SELECT p.image_url FROM spy_products p WHERE p.store_id = s.id AND p.status != 'skipped' AND p.image_url != ''
       ORDER BY p.first_seen_at DESC, p.id DESC LIMIT 1) AS thumb_src,
    (SELECT MAX(r.finished_at) FROM spy_runs r WHERE r.store_id = s.id AND r.health = 'ok') AS last_ok_at
  FROM spy_stores s`;

export function presentStore(row) {
  const thumb = thumbUrl(row.thumb_src);
  const { thumb_src: _drop, ...rest } = row;
  return {
    ...rest,
    category: CATEGORIES.includes(row.category) ? row.category : normalizeCategory(row.category),
    category_manual: Boolean(row.category_manual),
    countries: countriesOf(row.market),
    thumb,
    images: thumb ? [thumb] : [],
    new_count: row.new_week || 0,
    crawl_state: crawlState(row),
    crawl_reason: healthReason(row.health),
  };
}

export function listCompetitorRows(db, now = new Date()) {
  return db.prepare(`${STORE_SQL} ORDER BY s.name COLLATE NOCASE`).all(weekAgoIso(now)).map((row) => presentStore({ ...row }));
}

export function competitorStatus(db, id, now = new Date()) {
  const row = db.prepare(`${STORE_SQL} WHERE s.id = ?`).get(weekAgoIso(now), Number(id));
  if (!row) return null;
  const store = presentStore({ ...row });
  return { ...store, suggested_category: suggestCategory(db, store.id) || store.category };
}

// ── Weekly schedule ──

// Enabled stores whose last crawl attempt is old enough: competitors weekly, own stores daily.
export function dueStores(db, now = new Date()) {
  const week = new Date(now.getTime() - WEEK_MS).toISOString();
  const day = new Date(now.getTime() - OWN_DUE_MS).toISOString();
  return db.prepare(
    `SELECT id, cohort FROM spy_stores
     WHERE enabled = 1
       AND (COALESCE(last_attempt_at, last_fetch_at, '') = ''
            OR (cohort != 'own' AND COALESCE(last_attempt_at, last_fetch_at) <= ?)
            OR (cohort = 'own' AND COALESCE(last_attempt_at, last_fetch_at) <= ?))
     ORDER BY id`,
  ).all(week, day);
}

// One store at a time; the crawler keeps its own politeness delay between requests.
export async function refreshDueStores(db, { now = new Date(), refresh } = {}) {
  const run = refresh || ((d, id) => enqueueSpyRefresh(d, id));
  const results = [];
  for (const store of dueStores(db, now)) {
    try {
      await run(db, store.id);
      if (store.cohort !== 'own') applySuggestedCategory(db, store.id);
      results.push({ store_id: store.id });
    } catch (error) {
      results.push({ store_id: store.id, error: String(error?.message || error) });
    }
  }
  return results;
}

// ── One-time migration (Part F) ──

export function migrateCategory(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  const exact = CATEGORIES.find((item) => item.toLowerCase() === lower);
  if (exact) return exact;
  if (/women/.test(lower)) return 'Women';
  if (/home/.test(lower)) return 'Home';
  if (/\bmen/.test(lower)) return 'Men';
  if (/fashion/.test(lower)) return 'Fashion';
  return 'General';
}

// Keep the market as is (slash lists too); only UK → GB.
export function migrateMarket(value) {
  return String(value || '').split('/').map((part) => {
    const code = part.trim();
    return code.toUpperCase() === 'UK' ? 'GB' : code;
  }).join('/');
}

export function migrateSpyR96(db, { getSetting, setSetting }) {
  if (getSetting(db, 'spy_r96_migrated') === 'done') return 0;
  const stores = db.prepare(`SELECT id, category, market, last_fetch_at, last_attempt_at FROM spy_stores WHERE cohort != 'own'`).all();
  const update = db.prepare('UPDATE spy_stores SET category = ?, category_manual = ?, market = ?, last_attempt_at = ? WHERE id = ?');
  db.exec('BEGIN');
  try {
    for (const store of stores) {
      const mapped = migrateCategory(store.category);
      const category = mapped || suggestCategory(db, store.id) || 'General';
      update.run(
        category,
        mapped ? 1 : 0,
        migrateMarket(store.market),
        store.last_attempt_at || store.last_fetch_at || null,
        store.id,
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  setSetting(db, 'spy_r96_migrated', 'done');
  return stores.length;
}
