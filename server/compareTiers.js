import { isoWeek } from './picks/engine.js';

export const TIER_SHARES = { deep: 0.4, mid: 0.2, light: 0.2, none: 0.2 };
export const BATCH_SIZE = 50;

export function ensureCompareSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS compare_batches (
      store_slug TEXT NOT NULL,
      iso_week TEXT NOT NULL,
      batch_index INTEGER NOT NULL DEFAULT 0,
      deep INTEGER NOT NULL DEFAULT 0,
      mid INTEGER NOT NULL DEFAULT 0,
      light INTEGER NOT NULL DEFAULT 0,
      none INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (store_slug, iso_week, batch_index)
    );
  `);
}

export function roundUpToFive(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.ceil(n / 5) * 5;
}

/** Never advertise more than 50% off (Google Merchant Center flags bigger discounts). */
export const MAX_DISCOUNT = 0.5;

/**
 * Cap a compare-at price at 50% off. When the cap bites, use the largest whole
 * dollar ending in 9 that stays at or under 2 x the sale price (44.99 -> 89).
 */
export function capCompareAt(price, compare) {
  const sale = Number(price);
  const value = Number(compare);
  if (!(sale > 0) || !(value > 0)) return compare ?? null;
  const max = sale / (1 - MAX_DISCOUNT);
  if (value <= max + 1e-9) return value;
  const whole = Math.floor(max + 1e-9);
  const endsInNine = whole - ((whole % 10) + 1) % 10;
  const pick = endsInNine > sale ? endsInNine : whole;
  return pick > sale ? pick : null;
}

export function compareForTier(price, tier) {
  const sale = Number(price);
  if (!(sale > 0) || tier === 'none' || !tier) return null;
  const keep = tier === 'deep' ? 0.51 : tier === 'mid' ? 0.7 : tier === 'light' ? 0.9 : null;
  if (!keep) return null;
  return capCompareAt(sale, roundUpToFive(sale / keep));
}

export function slotsFor(batchSize = BATCH_SIZE) {
  const n = Math.max(1, Math.round(Number(batchSize) || BATCH_SIZE));
  const deep = Math.round(n * TIER_SHARES.deep);
  const mid = Math.round(n * TIER_SHARES.mid);
  const light = Math.round(n * TIER_SHARES.light);
  const none = Math.max(0, n - deep - mid - light);
  return { deep, mid, light, none };
}

export function assignCompareTier(counts, _perceived, batchSize = BATCH_SIZE) {
  const slots = slotsFor(batchSize);
  const order = ['deep', 'mid', 'light', 'none'];
  return order.find((tier) => (counts[tier] || 0) < slots[tier]) || 'none';
}

function blankCounts() {
  return { deep: 0, mid: 0, light: 0, none: 0 };
}

function readBatch(db, slug, week, index) {
  const row = db.prepare('SELECT deep, mid, light, none FROM compare_batches WHERE store_slug = ? AND iso_week = ? AND batch_index = ?').get(slug, week, index);
  return row ? { deep: row.deep, mid: row.mid, light: row.light, none: row.none } : blankCounts();
}

function writeBatch(db, slug, week, index, counts) {
  db.prepare(`
    INSERT INTO compare_batches (store_slug, iso_week, batch_index, deep, mid, light, none)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(store_slug, iso_week, batch_index) DO UPDATE SET
      deep = excluded.deep, mid = excluded.mid, light = excluded.light, none = excluded.none
  `).run(slug, week, index, counts.deep, counts.mid, counts.light, counts.none);
}

export function weekCompareCounts(db, slug, now = new Date()) {
  ensureCompareSchema(db);
  const week = isoWeek(now);
  const rows = db.prepare('SELECT deep, mid, light, none FROM compare_batches WHERE store_slug = ? AND iso_week = ?').all(slug, week);
  return rows.reduce((sum, row) => ({
    deep: sum.deep + row.deep,
    mid: sum.mid + row.mid,
    light: sum.light + row.light,
    none: sum.none + row.none,
  }), blankCounts());
}

export function takeCompareTier(db, slug, perceived, now = new Date()) {
  ensureCompareSchema(db);
  const week = isoWeek(now);
  const latest = db.prepare('SELECT MAX(batch_index) AS n FROM compare_batches WHERE store_slug = ? AND iso_week = ?').get(slug, week);
  let index = Number(latest?.n) || 0;
  let counts = readBatch(db, slug, week, index);
  const used = counts.deep + counts.mid + counts.light + counts.none;
  if (used >= BATCH_SIZE) {
    index += 1;
    counts = blankCounts();
  }
  const tier = assignCompareTier(counts, perceived, BATCH_SIZE);
  counts[tier] += 1;
  writeBatch(db, slug, week, index, counts);
  return { tier, week, batch_index: index, counts: weekCompareCounts(db, slug, now) };
}

export function retierCompare(db, slug, fromTier, toTier, now = new Date()) {
  ensureCompareSchema(db);
  const week = isoWeek(now);
  const latest = db.prepare('SELECT MAX(batch_index) AS n FROM compare_batches WHERE store_slug = ? AND iso_week = ?').get(slug, week);
  const index = Number(latest?.n) || 0;
  const counts = readBatch(db, slug, week, index);
  if (fromTier && counts[fromTier] > 0) counts[fromTier] -= 1;
  if (toTier && counts[toTier] != null) counts[toTier] += 1;
  writeBatch(db, slug, week, index, counts);
  return { tier: toTier, week, counts: weekCompareCounts(db, slug, now) };
}
