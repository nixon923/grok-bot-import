import { imageFilename, titleSignature } from '../spy/signals.js';
import { seasonOfDate, seasonWindow } from './season.js';
import { categoryAllowed } from './categories.js';
export { seasonOfDate, seasonWindow } from './season.js';

export const SCORER_VERSION = 4;

const DEPARTMENTS = ['women', 'men', 'home', 'misc'];

export function isoWeek(date = new Date()) {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((utc - yearStart) / 86400000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}


export function familyKey(item) {
  const title = titleSignature(item.title || '');
  if (title && title.split(' ').length >= 2) return `t:${title}`;
  const image = imageFilename(item.image_url || '');
  if (image && image.length >= 6) return `i:${image}`;
  return `id:${item.source}:${item.source_id}`;
}

function daysBetween(iso, now) {
  const then = Date.parse(iso || '');
  if (!Number.isFinite(then)) return null;
  return (now.getTime() - then) / 86400000;
}

// Higher score first. Reasons are explainable labels. Glyphs are the first two
// a person should see: New, Ahead, replication, rank, Gap. Rank and replication
// are proxies, not sales.
export function scoreItem(item, { now = new Date(), replicas = 1, gap = true, leadWeeks = 12, own_best = false } = {}) {
  const window = seasonWindow(now, leadWeeks);
  let score = 0;
  const reasons = [];
  // is_new is pre-computed by gather() — only post-baseline items within 21 days are new.
  // Fall back to age-based check for callers that don't supply is_new (e.g. requestMore).
  const isNew = item.is_new != null
    ? item.is_new
    : (() => { const age = daysBetween(item.first_seen_at, now); return age != null && age >= 0 && age <= 21; })();
  if (isNew) {
    score += 40;
    reasons.push({ key: 'new', label: 'New' });
  }
  const rank = Number(item.best_rank);
  if (Number.isFinite(rank) && rank > 0) {
    if (rank <= 20) score += 35;
    else if (rank <= 50) score += 25;
    else if (rank <= 200) score += 12;
    reasons.push({ key: 'rank', label: `#${rank}` });
  }
  // R107: on the competitor's current "newest" list = they are stocking it now.
  const fresh = Number(item.new_rank);
  if (Number.isFinite(fresh) && fresh > 0 && fresh <= 50) score += 10;
  const stores = Math.max(1, Number(replicas) || 1);
  if (stores >= 2) {
    score += 12 * Math.min(stores, 5);
    reasons.push({ key: 'rep', label: `${stores} stores` });
  }
  const season = item.season || 'evergreen';
  if (season === 'evergreen') score += 6;
  else if (season === window.current) score += 18;
  else if (season === window.ahead && window.ahead !== window.current) {
    score += 22;
    reasons.push({ key: 'ahead', label: 'Ahead' });
  } else score -= 30; // R107: off-season best sellers (e.g. summer hits in winter) sink.
  if (own_best) {
    score += 10;
    reasons.push({ key: 'own', label: 'Our best seller' });
  }
  if (gap) {
    score += 8;
    reasons.push({ key: 'gap', label: 'Gap' });
  }
  if (item.available === false || item.available === 0) score -= 40;
  else if (item.available === true || item.available === 1) score += 4;
  if (Number(item.cost_cny) > 0) score += 6;
  const order = { new: 0, ahead: 1, own: 2, rep: 3, rank: 4, gap: 5 };
  const glyphs = reasons
    .filter((reason) => reason.key !== 'gap' || reasons.length < 3)
    .sort((a, b) => (order[a.key] ?? 9) - (order[b.key] ?? 9))
    .slice(0, 2);
  return { score, reasons, glyphs, season, department: DEPARTMENTS.includes(item.department) ? item.department : 'misc' };
}

export function rankCandidates(items, context = {}) {
  const groups = new Map();
  for (const item of items) {
    const key = item.family_key || familyKey(item);
    item.family_key = key;
    if (item.source !== 'spy') continue;
    const set = groups.get(key) || new Set();
    set.add(item.competitor_store_id);
    groups.set(key, set);
  }
  return items.map((item) => {
    const replicas = item.source === 'spy' ? (groups.get(item.family_key)?.size || 1) : 1;
    const scored = scoreItem(item, { ...context, replicas, gap: item.gap !== false });
    return { ...item, ...scored };
  }).sort((a, b) => b.score - a.score || String(a.family_key).localeCompare(String(b.family_key)) || String(a.source).localeCompare(String(b.source)) || a.source_id - b.source_id);
}

// Winners win on every store: a family may appear on all eligible stores.
// The best-scoring instance of each family is used on every store that gets it
// (same source+source_id), so a later import shares one supplier URL.
// Quota includes overflow. Skips and catalog gaps are per store.
// A family is never assigned twice to the same store in one call.
export function allocate(ranked, stores, { skips = new Set(), ownKeys = new Map(), counts = {}, overflow = {} } = {}) {
  const taken = { ...counts };
  const assigned = [];
  const seenFamily = new Set(); // best-scoring instance already processed

  for (const item of ranked) {
    if (seenFamily.has(item.family_key)) continue; // only use the best-scoring instance
    let assignedAny = false;
    for (const store of stores) {
      const departments = store.departments?.length ? store.departments : DEPARTMENTS;
      if (!departments.includes(item.department || 'misc')) continue;
      if (store.categories && !categoryAllowed(item, store.categories)) continue;
      if (skips.has(`${store.slug}|${item.family_key}`)) continue;
      if (ownKeys.get(store.slug)?.has(item.family_key)) continue;
      const cap = (Number(store.quota) || 100) + (Number(overflow[store.slug]) || 0);
      if ((taken[store.slug] || 0) >= cap) continue;
      taken[store.slug] = (taken[store.slug] || 0) + 1;
      assigned.push({ store_slug: store.slug, item, rank: taken[store.slug] });
      assignedAny = true;
    }
    if (assignedAny) seenFamily.add(item.family_key);
  }
  return assigned;
}
