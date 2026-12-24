// Store progress (My Feeds home): product counts read live from the Shopify Admin API.
// Read only. One GraphQL call per store, built from productsCount aliases:
//   active / draft totals, products activated per day (published_at), drafts created per day (created_at).
// A daily snapshot of the active count is kept in SQLite so the line chart has exact history going forward.
import { listStores } from './db.js';
import { shopifyAdminFetch, shopifyConfigured } from './shopifyAuth.js';
import { SHOPIFY_API_VERSION } from './shopifyVersion.js';

export const PROGRESS_TZ = 'America/Vancouver';
export const PROGRESS_GOAL = 1400;
export const PROGRESS_DAYS = 30;
const CACHE_MS = 2 * 60 * 1000;
const cache = new Map();

function zoneOffsetMs(at, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/** 'YYYY-MM-DD' for the given instant in tz. */
export function dayKey(at, tz = PROGRESS_TZ) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** UTC instant of local midnight that starts `day` in tz. */
export function dayStart(day, tz = PROGRESS_TZ) {
  const [y, m, d] = day.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  let start = guess - zoneOffsetMs(new Date(guess), tz);
  start = guess - zoneOffsetMs(new Date(start), tz);
  return new Date(start);
}

export function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

/** Last `count` days, oldest first, ending with `today`. */
export function dayList(today, count = PROGRESS_DAYS) {
  return Array.from({ length: count }, (_, i) => addDays(today, i - count + 1));
}

/** Monday of the week that holds `day`. */
export function weekStart(day) {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay() || 7;
  return addDays(day, 1 - dow);
}

export function buildCountQuery(days, tz = PROGRESS_TZ) {
  const fields = [
    'active: productsCount(query: "status:active") { count }',
    'draft: productsCount(query: "status:draft") { count }',
  ];
  days.forEach((day, i) => {
    const from = dayStart(day, tz).toISOString();
    const to = dayStart(addDays(day, 1), tz).toISOString();
    fields.push(`a${i}: productsCount(query: "status:active published_at:>='${from}' published_at:<'${to}'") { count }`);
    fields.push(`c${i}: productsCount(query: "created_at:>='${from}' created_at:<'${to}'") { count }`);
  });
  return `query StoreProgress { ${fields.join(' ')} }`;
}

export function ensureProgressSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS product_progress_days (
    store_slug TEXT NOT NULL,
    day TEXT NOT NULL,
    active INTEGER NOT NULL,
    draft INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (store_slug, day)
  )`);
}

function saveSnapshot(db, slug, day, active, draft) {
  db.prepare(`INSERT INTO product_progress_days (store_slug, day, active, draft, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(store_slug, day) DO UPDATE SET active = excluded.active, draft = excluded.draft, updated_at = excluded.updated_at`)
    .run(slug, day, active, draft, new Date().toISOString());
}

function snapshots(db, slug, from) {
  return Object.fromEntries(db.prepare('SELECT day, active FROM product_progress_days WHERE store_slug = ? AND day >= ?')
    .all(slug, from).map((row) => [row.day, row.active]));
}

/** Consecutive days with at least one activation, ending today (or yesterday if today is still 0). */
export function streakOf(activated) {
  let i = activated.length - 1;
  if (i >= 0 && !activated[i]) i -= 1;
  let n = 0;
  while (i >= 0 && activated[i] > 0) { n += 1; i -= 1; }
  return n;
}

/**
 * Pure: turn raw counts into the card the desk shows.
 * counts = { active, draft, activated: [...per day], created: [...per day] } (oldest first, last = today).
 */
export function summarize({ days, counts, snaps = {}, goal = PROGRESS_GOAL }) {
  const today = days[days.length - 1];
  const wk = weekStart(today);
  const idxWeek = days.indexOf(wk);
  const sum = (list, from) => list.slice(Math.max(0, from)).reduce((a, b) => a + b, 0);
  // Active at the end of each day: exact snapshot when we have one, else today's count minus later activations.
  let later = 0;
  const active = new Array(days.length);
  for (let i = days.length - 1; i >= 0; i -= 1) {
    active[i] = snaps[days[i]] ?? Math.max(0, counts.active - later);
    if (i === days.length - 1) active[i] = counts.active;
    later += counts.activated[i] || 0;
  }
  const last14 = counts.activated.slice(-14);
  const pace = last14.reduce((a, b) => a + b, 0) / 14;
  const left = Math.max(0, goal - counts.active);
  const best = Math.max(0, ...counts.activated.slice(0, -1));
  return {
    active: counts.active,
    draft: counts.draft,
    goal,
    pct: goal ? Math.min(100, Math.round((counts.active / goal) * 1000) / 10) : 0,
    left,
    activated_today: counts.activated[days.length - 1] || 0,
    activated_week: sum(counts.activated, idxWeek < 0 ? 0 : idxWeek),
    imported_today: counts.created[days.length - 1] || 0,
    imported_week: sum(counts.created, idxWeek < 0 ? 0 : idxWeek),
    streak: streakOf(counts.activated),
    best_day: best,
    pace_per_day: Math.round(pace * 10) / 10,
    days_to_goal: left === 0 ? 0 : pace > 0 ? Math.ceil(left / pace) : null,
    next_milestone: Math.min(goal, (Math.floor(counts.active / 100) + 1) * 100),
    series: days.map((day, i) => ({ day, active: active[i], activated: counts.activated[i] || 0, imported: counts.created[i] || 0 })),
  };
}

async function fetchCounts(db, store, days, fetchImpl) {
  const domain = String(store.shopify_domain || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const response = await shopifyAdminFetch(db, store, `https://${domain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: buildCountQuery(days) }),
    signal: AbortSignal.timeout(30000),
  }, { fetchImpl });
  const text = await response.text();
  if (!response.ok) throw new Error(`Shopify returned HTTP ${response.status}.`);
  const body = JSON.parse(text);
  if (body.errors?.length) throw new Error(body.errors[0].message || 'Shopify GraphQL error.');
  const data = body.data || {};
  const n = (key) => Number(data[key]?.count) || 0;
  return {
    active: n('active'),
    draft: n('draft'),
    activated: days.map((_, i) => n(`a${i}`)),
    created: days.map((_, i) => n(`c${i}`)),
  };
}

export async function storeProgress(db, { fresh = false, fetchImpl = fetch, now = new Date() } = {}) {
  ensureProgressSchema(db);
  const today = dayKey(now);
  const days = dayList(today);
  const stores = listStores(db);
  const out = await Promise.all(stores.map(async (store) => {
    const base = { slug: store.slug, name: store.name, market: store.market };
    if (!shopifyConfigured(store)) return { ...base, error: 'Shopify not connected.' };
    const key = `${store.slug}:${today}`;
    const hit = cache.get(key);
    let counts = hit && !fresh && Date.now() - hit.at < CACHE_MS ? hit.counts : null;
    let fetchedAt = hit?.at;
    try {
      if (!counts) {
        counts = await fetchCounts(db, store, days, fetchImpl);
        fetchedAt = Date.now();
        cache.set(key, { at: fetchedAt, counts });
        saveSnapshot(db, store.slug, today, counts.active, counts.draft);
      }
    } catch (error) {
      if (!hit) return { ...base, error: String(error.message || error).slice(0, 160) };
      counts = hit.counts;
    }
    return { ...base, fetched_at: new Date(fetchedAt).toISOString(), ...summarize({ days, counts, snaps: snapshots(db, store.slug, days[0]) }) };
  }));
  const ok = out.filter((s) => !s.error);
  const activatedByDay = days.map((_, i) => ok.reduce((a, s) => a + (s.series[i]?.activated || 0), 0));
  return {
    date: today,
    tz: PROGRESS_TZ,
    goal: PROGRESS_GOAL,
    totals: {
      active: ok.reduce((a, s) => a + s.active, 0),
      draft: ok.reduce((a, s) => a + s.draft, 0),
      activated_today: activatedByDay[activatedByDay.length - 1],
      activated_week: ok.reduce((a, s) => a + s.activated_week, 0),
      imported_today: ok.reduce((a, s) => a + s.imported_today, 0),
      streak: streakOf(activatedByDay),
    },
    stores: out,
  };
}

export function clearProgressCache() {
  cache.clear();
}
