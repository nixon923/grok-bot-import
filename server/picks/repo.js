import { putCandidate, listStores } from '../db.js';
import { displayImageUrl } from '../spy/repo.js';
import { quoteOffer } from '../pricing.js';
import { allocate, familyKey, isoWeek, rankCandidates, SCORER_VERSION } from './engine.js';
import { isInSeason, seasonWindow, hemisphereOf, seasonFit } from './season.js';
import { storeCategories, productCategory, isJunkProduct } from './categories.js';
import { feedSales, titleKey, topShare } from './feedSales.js';

function rows(db, sql, ...params) {
  return db.prepare(sql).all(...params).map((row) => ({ ...row }));
}

function one(db, sql, ...params) {
  const row = db.prepare(sql).get(...params);
  return row ? { ...row } : null;
}

function nowIso() {
  return new Date().toISOString();
}

// Vancouver uses fixed UTC-8 (same as the overview route in app.js).
export function todayVancouver(now) {
  const vanNow = new Date(now.getTime() + (-8 * 60) * 60000);
  return vanNow.toISOString().slice(0, 10);
}

// Returns daily import cap info for one store on the Vancouver day of `now`.
export function dailyCapInfo(db, storeSlug, now = new Date()) {
  const store = listStores(db).find((s) => s.slug === storeSlug);
  const daily_cap = store?.daily_import_cap ?? 30;
  const todayVan = todayVancouver(now);
  // accepted_at is UTC ISO; Vancouver day starts at 08:00 UTC (UTC-8 fixed offset).
  const dayStartUtc = `${todayVan}T08:00:00.000Z`;
  const nextVan = new Date(new Date(`${todayVan}T08:00:00.000Z`).getTime() + 86400000).toISOString().slice(0, 19) + '.000Z';
  const pick_used = one(db,
    `SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = ? AND status = 'accepted' AND accepted_at >= ? AND accepted_at < ?`,
    storeSlug, dayStartUtc, nextVan,
  ).n;
  // Also count clone log rows (queued/pending) created today so shelf + clones share one cap.
  let clone_used = 0;
  try {
    clone_used = one(db,
      `SELECT COUNT(*) AS n FROM feed_clone_log WHERE dest_store = ? AND status IN ('queued','pending') AND created_at >= ? AND created_at < ?`,
      storeSlug, dayStartUtc, nextVan,
    ).n;
  } catch { /* feed_clone_log may not exist yet on old DBs */ }
  const daily_used = pick_used + clone_used;
  return { daily_cap, daily_used, daily_remaining: Math.max(0, daily_cap - daily_used) };
}

function departmentsOf(store) {
  const list = Array.isArray(store.pick_departments) ? store.pick_departments : [];
  return list.length ? list : ['women', 'men', 'home', 'misc'];
}

/**
 * Latest-run rank per product for one list ('best' | 'new'), per competitor store.
 * A product that was a best seller months ago (e.g. in summer) but is not on the
 * store's current list gets no rank: seasonality first, all-time history never.
 */
export function currentRanks(db, list, productIds = null) {
  const ids = Array.isArray(productIds) ? productIds.map(Number).filter((n) => n > 0) : null;
  if (ids && !ids.length) return new Map();
  const only = ids ? ` AND r.product_id IN (${ids.map(() => '?').join(',')})` : '';
  return new Map(rows(
    db,
    `WITH latest AS (
       SELECT p.store_id, MAX(r.run_id) AS run_id
       FROM spy_ranks r JOIN spy_products p ON p.id = r.product_id
       WHERE r.list = ? AND r.rank IS NOT NULL GROUP BY p.store_id)
     SELECT r.product_id, MIN(r.rank) AS rank
     FROM spy_ranks r JOIN spy_products p ON p.id = r.product_id
     JOIN latest l ON l.store_id = p.store_id AND l.run_id = r.run_id
     WHERE r.list = ? AND r.rank IS NOT NULL${only} GROUP BY r.product_id`,
    list, list, ...(ids || []),
  ).map((r) => [r.product_id, r.rank]));
}

export function storeProfiles(db) {
  return listStores(db).map((store) => ({
    slug: store.slug,
    name: store.name,
    market: store.market,
    currency: store.currency,
    currency_symbol: store.currency_symbol,
    quota: store.pick_quota || 100,
    lead_weeks: store.pick_lead_weeks ?? 12,
    daily_new: store.pick_daily_new ?? 30,
    finds_max: store.pick_finds_max ?? 5,
    departments: departmentsOf(store),
    categories: storeCategories(store),
    launch_active: Boolean(store.launch_cogs_pct) && String(store.launch_until || '') >= new Date().toISOString().slice(0, 10),
  }));
}

function gather(db, now = new Date()) {
  const spy = rows(
    db,
    `SELECT p.id, p.title, p.handle, p.product_url, p.price, p.compare_at_price, p.image_url,
      p.class_season AS season, p.class_season_source, p.class_department AS department, p.first_seen_at, p.available,
      p.price, p.store_id AS competitor_store_id, s.currency AS list_currency,
      s.baseline_at AS store_baseline_at, p.category_path, p.product_type, s.category AS store_category
     FROM spy_products p
     JOIN spy_stores s ON s.id = p.store_id
     WHERE p.status != 'skipped' AND s.cohort != 'own'`,
  ).filter((row) => !isJunkProduct(row)).map((row) => {
    // An item is "new" only when it was first seen AFTER the baseline crawl and within 21 days.
    // Items seen on or before the baseline crawl are not new — they were part of the initial seed.
    const firstSeen = Date.parse(row.first_seen_at || '');
    const baseline = Date.parse(row.store_baseline_at || '');
    const daysOld = Number.isFinite(firstSeen) ? (now.getTime() - firstSeen) / 86400000 : null;
    const afterBaseline = Number.isFinite(baseline) && Number.isFinite(firstSeen) ? firstSeen > baseline : !Number.isFinite(baseline);
    const is_new = daysOld != null && daysOld >= 0 && daysOld <= 21 && afterBaseline;
    return {
      source: 'spy',
      source_id: row.id,
      title: row.title,
      product_url: row.product_url,
      image_url: row.image_url,
      price: row.price,
      list_currency: row.list_currency || '',
      compare_at_price: row.compare_at_price,
      season: row.season || 'evergreen',
      season_source: row.class_season_source || '',
      department: row.department || 'misc',
      first_seen_at: row.first_seen_at,
      available: row.available,
      best_rank: null,
      cost_cny: 0,
      competitor_store_id: row.competitor_store_id,
      is_new,
      _cat: productCategory({
        department: row.department, category_path: row.category_path, product_type: row.product_type,
        title: row.title, store_category: row.store_category,
      }),
    };
  });
  // Current lists only: an old best seller from another season is not a best seller now.
  const rankOf = currentRanks(db, 'best');
  const newOf = currentRanks(db, 'new');
  for (const item of spy) {
    item.best_rank = rankOf.get(item.source_id) || null;
    item.new_rank = newOf.get(item.source_id) || null;
  }

  // 1688 Finds are promoted manually via promote_finds — never auto-filled here.
  return spy.map((item) => ({ ...item, family_key: familyKey(item) }));
}

export function ownKeys(db) {
  const map = new Map();

  // 1. Own-store spy products
  const owned = rows(
    db,
    `SELECT s.own_slug, p.title, p.image_url
     FROM spy_products p JOIN spy_stores s ON s.id = p.store_id
     WHERE s.cohort = 'own' AND s.own_slug != ''`,
  );
  for (const row of owned) {
    const key = familyKey({ title: row.title, image_url: row.image_url, source: 'own', source_id: 0 });
    const set = map.get(row.own_slug) || new Set();
    set.add(key);
    map.set(row.own_slug, set);
  }

  // 2. Shopify catalog from product_link_index
  const indexed = rows(db, `SELECT store_slug, title, image_url FROM product_link_index WHERE status != 'skipped'`);
  for (const row of indexed) {
    const key = familyKey({ title: row.title, image_url: row.image_url, source: 'lookup', source_id: 0 });
    const set = map.get(row.store_slug) || new Set();
    set.add(key);
    map.set(row.store_slug, set);
  }

  // 3. Already open pick items (already on shelf — prevents re-assignment in same call).
  //    Accepted items are excluded via the skipSet / exclusion set in ensureShelf.
  //    Expired rows are intentionally NOT blocked here so they can be revived.
  const inShelf = rows(db, `SELECT store_slug, family_key FROM pick_items WHERE status IN ('open', 'hidden')`);
  for (const row of inShelf) {
    const set = map.get(row.store_slug) || new Set();
    set.add(row.family_key);
    map.set(row.store_slug, set);
  }

  return map;
}

export function skipSet(db) {
  const set = new Set();
  for (const row of rows(db, 'SELECT store_slug, family_key FROM pick_skips')) {
    set.add(`${row.store_slug}|${row.family_key}`);
  }
  return set;
}

export function computeTags(item) {
  const tags = [];
  const hasBestRank = Number.isFinite(Number(item.best_rank)) && Number(item.best_rank) > 0;
  if (hasBestRank || item.own_best) tags.push('BEST SELLER');
  // is_new is pre-computed in gather() — only items seen after the store's baseline crawl.
  if (item.is_new) tags.push('NEW');
  return tags;
}

// Returns the number of rows that were actually opened (inserted fresh or revived from expired).
// `batchOf(slug)` → fill_batch tag for new rows (R95); default '' (untagged).
function persistAssigned(db, week, assigned, stamp, batchOf = () => '') {
  // Upsert: insert new rows as open; if an expired row exists for the same
  // (week, store_slug, source, source_id), revive it to open with fresh data.
  // For accepted/skipped rows do nothing (they should not reach here — see ensureShelf).
  const upsert = db.prepare(
    `INSERT INTO pick_items (
      week, store_slug, source, source_id, family_key, title, image_url, product_url, cost_cny,
      list_price, list_currency, score, reasons_json, season, season_source, department, rank, tags_json, status, candidate_id, created_at, fill_batch
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', '', ?, ?)
    ON CONFLICT(week, store_slug, source, source_id) DO UPDATE SET
      status      = CASE WHEN excluded.status = 'open' AND pick_items.status = 'expired'
                         THEN 'open' ELSE pick_items.status END,
      rank        = CASE WHEN pick_items.status = 'expired' THEN excluded.rank        ELSE pick_items.rank        END,
      score       = CASE WHEN pick_items.status = 'expired' THEN excluded.score       ELSE pick_items.score       END,
      reasons_json= CASE WHEN pick_items.status = 'expired' THEN excluded.reasons_json ELSE pick_items.reasons_json END,
      tags_json   = CASE WHEN pick_items.status = 'expired' THEN excluded.tags_json   ELSE pick_items.tags_json   END,
      season      = CASE WHEN pick_items.status = 'expired' THEN excluded.season      ELSE pick_items.season      END,
      season_source=CASE WHEN pick_items.status = 'expired' THEN excluded.season_source ELSE pick_items.season_source END,
      department  = CASE WHEN pick_items.status = 'expired' THEN excluded.department  ELSE pick_items.department  END,
      title       = CASE WHEN pick_items.status = 'expired' THEN excluded.title       ELSE pick_items.title       END,
      image_url   = CASE WHEN pick_items.status = 'expired' THEN excluded.image_url   ELSE pick_items.image_url   END,
      product_url = CASE WHEN pick_items.status = 'expired' THEN excluded.product_url ELSE pick_items.product_url END,
      list_price  = CASE WHEN pick_items.status = 'expired' THEN excluded.list_price  ELSE pick_items.list_price  END,
      list_currency=CASE WHEN pick_items.status = 'expired' THEN excluded.list_currency ELSE pick_items.list_currency END,
      cost_cny    = CASE WHEN pick_items.status = 'expired' THEN excluded.cost_cny    ELSE pick_items.cost_cny    END,
      candidate_id= CASE WHEN pick_items.status = 'expired' THEN ''                   ELSE pick_items.candidate_id END,
      created_at  = CASE WHEN pick_items.status = 'expired' THEN excluded.created_at  ELSE pick_items.created_at  END,
      fill_batch  = CASE WHEN pick_items.status = 'expired' THEN excluded.fill_batch  ELSE pick_items.fill_batch  END`,
  );
  const ensureWeekRow = db.prepare(
    `INSERT OR IGNORE INTO pick_weeks (week, store_slug, overflow, scorer_version, created_at) VALUES (?, ?, 0, ?, ?)`,
  );
  let opened = 0;
  for (const row of assigned) {
    ensureWeekRow.run(week, row.store_slug, SCORER_VERSION, stamp);
    const result = upsert.run(
      week,
      row.store_slug,
      row.item.source,
      row.item.source_id,
      row.item.family_key,
      row.item.title || '',
      row.item.image_url || '',
      row.item.product_url || '',
      row.item.cost_cny == null ? null : Number(row.item.cost_cny),
      row.item.price == null ? '' : String(row.item.price),
      row.item.list_currency || '',
      row.item.score,
      JSON.stringify(row.item.glyphs || []),
      row.item.season || '',
      row.item.season_source || '',
      row.item.department || '',
      row.rank,
      JSON.stringify(computeTags(row.item)),
      stamp,
      batchOf(row.store_slug) || '',
    );
    // changes = 1 for new insert or for a revived expired row; 0 for no-op
    if (result.changes > 0) opened++;
  }
  return opened;
}

const SHELF_WEEK = 'shelf';

// Count how many items were opened on a store's shelf today (Vancouver day).
export function openedTodayCount(db, storeSlug, todayVan) {
  const dayStartUtc = `${todayVan}T08:00:00.000Z`;
  const dayEndUtc = new Date(new Date(dayStartUtc).getTime() + 86400000).toISOString().slice(0, 19) + '.000Z';
  return one(
    db,
    `SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = ? AND status = 'open' AND created_at >= ? AND created_at < ?`,
    storeSlug, dayStartUtc, dayEndUtc,
  ).n;
}

// Rolling shelf: refills each store up to its quota (not overflow—overflow slots
// are reserved for requestMore with custom filters). Raw fill: automatic paths go
// through autoFillShelf (R95 3-day / 7-day rule), which calls this for due stores.
// opts.only = [slug] limits the fill; opts.ignoreDailyNew lets one batch pass daily_new;
// opts.batchOf(slug) tags new rows with their fill batch.
export function ensureShelf(db, now = new Date(), opts = {}) {
  const stamp = now.toISOString();
  const only = Array.isArray(opts.only) ? new Set(opts.only) : null;
  const allStores = storeProfiles(db);
  const stores = only ? allStores.filter((s) => only.has(s.slug)) : allStores;
  const todayVan = todayVancouver(now);

  // Count open items per store
  const openRows = rows(db, `SELECT store_slug, COUNT(*) AS n FROM pick_items WHERE status = 'open' GROUP BY store_slug`);
  const openCounts = Object.fromEntries(openRows.map((r) => [r.store_slug, r.n]));

  // Auto-fill only up to quota (not overflow); overflow is for requestMore.
  const needsRefill = stores.some((store) => (openCounts[store.slug] || 0) < (store.quota || 100));
  if (!needsRefill) {
    // Even if full, check for over-cap (quota reduced or overflow removed) and expire oldest.
    const overflowRows = rows(db, `SELECT store_slug, overflow FROM pick_weeks WHERE week = ?`, SHELF_WEEK);
    const overflow = Object.fromEntries(overflowRows.map((r) => [r.store_slug, r.overflow]));
    for (const store of stores) {
      const cap = (store.quota || 100) + (overflow[store.slug] || 0);
      if ((openCounts[store.slug] || 0) > cap) expireOverCap(db, store.slug, cap);
    }
    return SHELF_WEEK;
  }

  const skips = skipSet(db);

  // Exclude accepted and skipped pick_items from quota AND from ownKeys so they
  // never re-consume a slot. Expired rows are allowed to come back.
  const acceptedSkippedRows = rows(
    db,
    `SELECT store_slug, family_key FROM pick_items WHERE status IN ('accepted', 'skipped', 'hidden')`,
  );
  for (const row of acceptedSkippedRows) {
    skips.add(`${row.store_slug}|${row.family_key}`);
  }

  const own = ownKeys(db); // includes open pick items + catalog (not accepted — handled above)

  // Apply daily_new cap: skip stores that have already hit their new-items-per-day limit.
  const dailyNewPerStore = new Map();
  for (const store of stores) {
    dailyNewPerStore.set(store.slug, openedTodayCount(db, store.slug, todayVan));
  }
  const eligibleStores = stores.filter((store) => {
    const dailyNew = store.daily_new ?? 30;
    if (!opts.ignoreDailyNew && dailyNew > 0 && dailyNewPerStore.get(store.slug) >= dailyNew) {
      console.log(`shelf skip ${store.slug}: daily_new cap reached (${dailyNewPerStore.get(store.slug)}/${dailyNew})`);
      return false;
    }
    const open = openCounts[store.slug] || 0;
    const quota = store.quota || 100;
    if (open >= quota) {
      console.log(`shelf skip ${store.slug}: quota full (${open}/${quota})`);
      return false;
    }
    return true;
  });

  if (!eligibleStores.length) return SHELF_WEEK;

  const counts = Object.fromEntries(stores.map((s) => [s.slug, openCounts[s.slug] || 0]));

  // Build store profiles for allocate with effective quota capped by daily_new remaining.
  const storesForAllocation = eligibleStores.map((store) => {
    const open = counts[store.slug] || 0;
    const dailyNew = store.daily_new ?? 30;
    const dailyUsed = dailyNewPerStore.get(store.slug) || 0;
    const quota = store.quota || 100;
    if (!opts.ignoreDailyNew && dailyNew > 0) {
      const dailyRemaining = Math.max(0, dailyNew - dailyUsed);
      return { ...store, quota: Math.min(quota, open + dailyRemaining) };
    }
    return store;
  });

  const ranked = rankCandidates(gather(db, now), { now, leadWeeks: 12 });
  if (!ranked.length) {
    console.log('shelf refill: no ranked candidates — spy_products table may be empty');
  }
  // Pass overflow:{} so allocate caps at quota only (not quota+overflow).
  const assigned = allocate(ranked, storesForAllocation, { skips, ownKeys: own, counts, overflow: {} });

  if (!assigned.length && ranked.length > 0) {
    for (const store of eligibleStores) {
      const open = openCounts[store.slug] || 0;
      console.log(`shelf refill: 0 assigned to ${store.slug} (open=${open}, quota=${store.quota})`);
    }
  }

  let opened = 0;
  if (assigned.length) opened = persistAssigned(db, SHELF_WEEK, assigned, stamp, opts.batchOf);

  if (assigned.length > opened) {
    console.warn('shelf refill dropped', { assigned: assigned.length, opened });
  }

  // Expire oldest if any store is now over its actual cap (quota + overflow).
  const overflowRows = rows(db, `SELECT store_slug, overflow FROM pick_weeks WHERE week = ?`, SHELF_WEEK);
  const overflow = Object.fromEntries(overflowRows.map((r) => [r.store_slug, r.overflow]));
  for (const store of stores) {
    const cap = (store.quota || 100) + (overflow[store.slug] || 0);
    expireOverCap(db, store.slug, cap);
  }

  return SHELF_WEEK;
}

// ── R95 / R107 shelf refill rule ─────────────────────────────────────────────
// Per store: at most one fill every 3 days, and only when the shelf was worked:
//   - 3+ days and the last batch was cleared (none of its items still open), or
//   - 7+ days and less than half the shelf is still open (mostly cleared).
// A full or untouched shelf is never topped up automatically — "Ask for more"
// or "Refresh to full" add on request. A store never filled is filled once now.
const DAY_MS = 86400000;
export const SHELF_MIN_DAYS = 3;
export const SHELF_MAX_DAYS = 7;
const MORE_BATCH = 'more';

function lastFill(db, slug) {
  // R98: 'more' rows (Ask for more / Refresh to full) never move the R95 clock.
  return one(db, `SELECT filled_at, batch_id, kind FROM pick_shelf_fills WHERE store_slug = ? AND kind != 'more' ORDER BY filled_at DESC, id DESC LIMIT 1`, slug);
}

function openInBatch(db, slug, batchId) {
  return one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open' AND fill_batch = ?`, slug, batchId).n;
}

function openOnShelf(db, slug) {
  return one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open'`, slug).n;
}

/** { due, reason, last_filled_at, cleared, next_at } for one store. Pure read. */
export function shelfFillStatus(db, slug, now = new Date()) {
  const last = lastFill(db, slug);
  if (!last) return { due: true, reason: 'never_filled', last_filled_at: null, cleared: true, next_at: null };
  const at = Date.parse(last.filled_at);
  const age = now.getTime() - at;
  const cleared = openInBatch(db, slug, last.batch_id) === 0;
  const profile = storeProfiles(db).find((p) => p.slug === slug);
  const limit = profile?.quota || 100;
  const mostlyCleared = openOnShelf(db, slug) < limit / 2;
  const nextMs = at + (cleared ? SHELF_MIN_DAYS : SHELF_MAX_DAYS) * DAY_MS;
  // Not worked yet: no automatic date — it waits for the person (or "Ask for more").
  const next_at = cleared || mostlyCleared ? new Date(nextMs).toISOString() : null;
  if (age >= SHELF_MIN_DAYS * DAY_MS && cleared) return { due: true, reason: 'cleared', last_filled_at: last.filled_at, cleared, next_at };
  if (age >= SHELF_MAX_DAYS * DAY_MS && mostlyCleared) return { due: true, reason: 'mostly_cleared', last_filled_at: last.filled_at, cleared, next_at };
  return { due: false, reason: cleared || mostlyCleared ? 'too_soon' : 'not_cleared', last_filled_at: last.filled_at, cleared, next_at };
}

// Record a fill: leftover shelf items (not request-more) join the new batch so
// "cleared" always means the whole auto-filled shelf was reviewed.
function recordFill(db, slug, batchId, kind, now) {
  db.prepare(
    `UPDATE pick_items SET fill_batch = ? WHERE week = 'shelf' AND store_slug = ? AND status = 'open' AND fill_batch != ?`,
  ).run(batchId, slug, MORE_BATCH);
  const added = one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = ? AND fill_batch = ? AND created_at = ?`, slug, batchId, now.toISOString()).n;
  db.prepare('INSERT INTO pick_shelf_fills (store_slug, filled_at, batch_id, kind, added) VALUES (?, ?, ?, ?, ?)')
    .run(slug, now.toISOString(), batchId, kind, added);
  return added;
}

const batchIdFor = (slug, now) => `${now.toISOString()}|${slug}`;

/**
 * R107: Claude's add_to_shelf counts as a fill on the same clock, so the shelf is
 * not auto-topped-up again until the person has worked through it.
 */
export function recordClaudeFill(db, slug, now = new Date()) {
  return recordFill(db, slug, batchIdFor(slug, now), 'claude', now);
}

/** Automatic fill (scheduler, post-Spy, lazy list). Fills only stores that are due. */
export function autoFillShelf(db, now = new Date(), { only = null } = {}) {
  const slugs = storeProfiles(db).map((s) => s.slug).filter((slug) => !only || only.includes(slug));
  const due = slugs.filter((slug) => shelfFillStatus(db, slug, now).due);
  if (!due.length) return { filled: [] };
  const batchOf = (slug) => batchIdFor(slug, now);
  ensureShelf(db, now, { only: due, ignoreDailyNew: true, batchOf });
  const filled = due.map((slug) => ({ store: slug, added: recordFill(db, slug, batchOf(slug), 'auto', now) }));
  return { filled };
}

// Admin "Fill": fills this store now (counts as a fill, resets its clock).
// Returns how many items were added.
export function refillShelf(db, { store, fillToLimit = false, now = new Date() } = {}) {
  const profile = storeProfiles(db).find((p) => p.slug === store);
  if (!profile) throw new Error('Unknown shop.');
  const batch = batchIdFor(store, now);
  const batchOf = () => batch;

  ensureShelf(db, now, { only: [store], batchOf }); // normal fill first

  if (!fillToLimit) {
    const added = recordFill(db, store, batch, 'manual', now);
    return { store, added };
  }

  // fill_to_limit: ignore daily_new cap and fill right up to quota
  const stamp = now.toISOString();
  const skips = skipSet(db);
  const acceptedSkippedRows = rows(db, `SELECT store_slug, family_key FROM pick_items WHERE status IN ('accepted', 'skipped', 'hidden')`);
  for (const row of acceptedSkippedRows) skips.add(`${row.store_slug}|${row.family_key}`);

  const have = one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open'`, store).n;
  const quota = profile.quota || 100;
  if (have >= quota) { recordFill(db, store, batch, 'manual', now); return { store, added: 0, open: have }; }

  const ranked = rankCandidates(gather(db, now), { now, leadWeeks: profile.lead_weeks });
  const counts = { [store]: have };
  const assigned = allocate(ranked, [profile], { skips, ownKeys: ownKeys(db), counts, overflow: {} });
  let opened = 0;
  if (assigned.length) opened = persistAssigned(db, SHELF_WEEK, assigned, stamp, batchOf);
  recordFill(db, store, batch, 'manual', now);
  const finalOpen = one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open'`, store).n;
  return { store, added: opened, open: finalOpen };
}

function expireOverCap(db, storeSlug, cap) {
  const count = one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE status = 'open' AND store_slug = ?`, storeSlug).n;
  if (count <= cap) return;
  const excess = count - cap;
  const oldest = rows(
    db,
    `SELECT id FROM pick_items WHERE status = 'open' AND store_slug = ? ORDER BY created_at ASC, id ASC LIMIT ?`,
    storeSlug,
    excess,
  );
  const expire = db.prepare(`UPDATE pick_items SET status = 'expired' WHERE id = ?`);
  for (const row of oldest) expire.run(row.id);
}

// Thin wrapper — existing callers (addOverflow, requestMore, tests) keep working.
export function ensureWeek(db, now = new Date()) {
  return ensureShelf(db, now);
}

export function listPicks(db, { store, now = new Date() } = {}) {
  const profiles = storeProfiles(db);
  const chosen = store || profiles[0]?.slug || '';
  // Lazy fill: refills only when the R95 rule says this store is due (cheap when not).
  if (chosen) autoFillShelf(db, now, { only: [chosen] });

  const items = rows(
    db,
    `SELECT * FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status NOT IN ('skipped', 'expired', 'hidden') ORDER BY rank ASC, id ASC`,
    chosen,
  ).map((row) => presentItem(db, row));
  const counts = one(
    db,
    `SELECT
      SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
      SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open
     FROM pick_items WHERE week = 'shelf' AND store_slug = ?`,
    chosen,
  );
  const weekRow = one(db, `SELECT overflow FROM pick_weeks WHERE week = 'shelf' AND store_slug = ?`, chosen);
  const profile = profiles.find((item) => item.slug === chosen) || null;
  return {
    week: SHELF_WEEK,
    scorer_version: SCORER_VERSION,
    store: chosen,
    stores: profiles,
    quota: profile?.quota || 100,
    overflow: weekRow?.overflow || 0,
    accepted: counts?.accepted || 0,
    open: counts?.open || 0,
    items,
  };
}

// Shelf-facing list: open items only, newest first. Triggers lazy fill.
export function listShelf(db, { store, now = new Date(), season = 'auto' } = {}) {
  const profiles = storeProfiles(db);
  const chosen = store || profiles[0]?.slug || '';
  if (chosen) autoFillShelf(db, now, { only: [chosen] });

  const allItems = rows(
    db,
    `SELECT * FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open' ORDER BY created_at DESC, score DESC, id DESC`,
    chosen,
  ).map((row) => presentItem(db, row));

  const profile = profiles.find((p) => p.slug === chosen) || null;
  const hemisphere = hemisphereOf(profile?.market || '');
  const window = seasonWindow(now, profile?.lead_weeks ?? 12, hemisphere);
  const current_season = window.current;

  const facts = spyFacts(db, allItems.filter((item) => item.source === 'spy').map((item) => item.source_id), now);
  const allItemsWithSeason = allItems.map((item) => {
    const extra = item.source === 'spy' ? facts.get(item.source_id) || null : null;
    // Tags follow the competitor's current lists, not what was true when the pick was added.
    const tags = extra
      ? [...(item.tags || []).filter((t) => t !== 'BEST SELLER' && t !== 'NEW'), ...(extra.best_now ? ['BEST SELLER'] : []), ...(extra.is_new ? ['NEW'] : [])]
      : item.tags;
    return {
      ...item,
      ...(extra || {}),
      tags,
      season_fit: seasonFit(item.season, window),
      in_season: isInSeason(item.season, window),
    };
  });

  const hidden_off_season = season === 'auto'
    ? allItemsWithSeason.filter((i) => !i.in_season).length
    : 0;
  const items = season === 'auto'
    ? allItemsWithSeason.filter((i) => i.in_season)
    : allItemsWithSeason;

  const weekRow = one(db, `SELECT overflow FROM pick_weeks WHERE week = 'shelf' AND store_slug = ?`, chosen);
  const cap = dailyCapInfo(db, chosen, now);
  const todayVan = todayVancouver(now);
  const finds_open = one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open' AND source = 'find'`, chosen).n;
  const added_today = openedTodayCount(db, chosen, todayVan);
  const fill = chosen ? shelfFillStatus(db, chosen, now) : null;
  return {
    week: SHELF_WEEK,
    scorer_version: SCORER_VERSION,
    store: chosen,
    stores: profiles,
    quota: profile?.quota || 100,
    overflow: weekRow?.overflow || 0,
    open: allItems.length,
    accepted: 0,
    daily_cap: cap.daily_cap,
    daily_used: cap.daily_used,
    daily_remaining: cap.daily_remaining,
    hidden_off_season,
    season_filter: season,
    current_season,
    hemisphere,
    next_refill_at: fill && !fill.due ? fill.next_at : null,
    settings: {
      limit: profile?.quota || 100,
      daily_new: profile?.daily_new ?? 30,
      finds_max: profile?.finds_max ?? 5,
      finds_open,
      added_today,
      categories: profile?.categories || ['general'],
    },
    items,
  };
}

// R41 placeholder: returns own best-sellers to seed the scorer's own_best flag.
export function gatherOwnBest(db) {
  void db; // R41 will fill this with sales-based best-sellers
  return [];
}

/**
 * R107: facts shown on shelf cards for spy picks, read in a few batched queries:
 * competitor store, current best / new rank, how many competitor stores carry
 * the same product, first seen, and the original image URL (for AliPrice / Lens).
 */
export function spyFacts(db, productIds, now = new Date()) {
  const ids = [...new Set((productIds || []).map(Number).filter((n) => n > 0))];
  const out = new Map();
  if (!ids.length) return out;
  const marks = ids.map(() => '?').join(',');
  const base = rows(
    db,
    `SELECT p.id, p.image_url, p.title_signature, p.first_seen_at, p.price, p.compare_at_price, p.available,
            s.id AS store_id, s.name AS store_name, s.domain, s.baseline_at, s.currency
     FROM spy_products p JOIN spy_stores s ON s.id = p.store_id WHERE p.id IN (${marks})`,
    ...ids,
  );
  const best = currentRanks(db, 'best', ids);
  const fresh = currentRanks(db, 'new', ids);
  const sigs = [...new Set(base.map((r) => r.title_signature).filter((sig) => sig && sig.split(' ').length >= 2))];
  const spread = new Map();
  if (sigs.length) {
    for (const r of rows(
      db,
      `SELECT p.title_signature AS sig, COUNT(DISTINCT p.store_id) AS n FROM spy_products p JOIN spy_stores s ON s.id = p.store_id
       WHERE s.cohort != 'own' AND p.status != 'skipped' AND p.title_signature IN (${sigs.map(() => '?').join(',')}) GROUP BY p.title_signature`,
      ...sigs,
    )) spread.set(r.sig, r.n);
  }
  for (const r of base) {
    const firstSeen = Date.parse(r.first_seen_at || '');
    const baseline = Date.parse(r.baseline_at || '');
    const days = Number.isFinite(firstSeen) ? (now.getTime() - firstSeen) / 86400000 : null;
    out.set(r.id, {
      competitor: r.store_name || String(r.domain || '').replace(/^www\./, ''),
      competitor_id: r.store_id,
      remote_image_url: r.image_url || '',
      best_now: best.get(r.id) || null,
      new_now: fresh.get(r.id) || null,
      competitor_stores: spread.get(r.title_signature) || 1,
      first_seen: String(r.first_seen_at || '').slice(0, 10),
      is_new: days != null && days >= 0 && days <= 21 && (Number.isFinite(baseline) ? firstSeen > baseline : true),
      compare_at_price: r.compare_at_price || '',
      available: r.available !== 0,
    });
  }
  return out;
}

function presentItem(db, row) {
  const store = listStores(db).find((item) => item.slug === row.store_slug);
  const quote = row.cost_cny > 0 && store ? quoteOffer(row.cost_cny, store) : null;
  let glyphs = [];
  try { glyphs = JSON.parse(row.reasons_json || '[]'); } catch { glyphs = []; }
  let tags = [];
  try { tags = JSON.parse(row.tags_json || '[]'); } catch { tags = []; }
  return {
    id: row.id,
    week: row.week,
    store: row.store_slug,
    source: row.source,
    source_id: row.source_id,
    title: row.title,
    image_url: displayImageUrl(row.image_url),
    product_url: row.product_url,
    score: row.score,
    glyphs,
    tags,
    season: row.season,
    season_source: row.season_source || '',
    department: row.department,
    rank: row.rank,
    status: row.status,
    candidate_id: row.candidate_id || '',
    job_id: row.job_id || '',
    price: row.list_price || '',
    price_currency: row.list_currency || store?.currency || '',
    cogs: quote?.cogs ?? null,
    suggested_price: quote?.price ?? null,
    currency: store?.currency || '',
    currency_symbol: store?.currency_symbol || '',
    // Kept for the MCP get_shelf contract; the desk no longer shows it (R107).
    needs_1688: row.source !== 'find' || !row.product_url || row.product_url.includes('pending.sourcing.invalid'),
  };
}

export function addOverflow(db, slug, add = 50, now = new Date()) {
  const profile = storeProfiles(db).find((item) => item.slug === slug);
  if (!profile) throw new Error('Unknown shop.');
  db.prepare(
    `INSERT INTO pick_weeks (week, store_slug, overflow, scorer_version, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(week, store_slug) DO UPDATE SET overflow = overflow + excluded.overflow`,
  ).run(SHELF_WEEK, slug, Math.round(Number(add) || 50), SCORER_VERSION, now.toISOString());
  return listPicks(db, { store: slug, now });
}

// R98: manual "Ask for more" / "Refresh to full". Only adds into free slots
// (room = limit − open items; accepted/imported rows never eat room), never
// removes, replaces or reorders open picks, ignores daily_new and the R95
// waiting period, and is logged in pick_shelf_more (kind 'more' | 'full'), never
// in pick_shelf_fills, so the R95 clock is not moved.
// `max` = most to add (null = fill every free slot).
export function addMorePicks(db, { store, max = null, season, department, query, now = new Date() } = {}) {
  const profile = storeProfiles(db).find((item) => item.slug === store);
  if (!profile) throw new Error('Unknown shop.');
  const weekRow = one(db, `SELECT overflow FROM pick_weeks WHERE week = 'shelf' AND store_slug = ?`, store);
  const overflow = weekRow?.overflow || 0;
  const limit = (profile.quota || 100) + overflow;
  const openCount = () => one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open'`, store).n;
  const have = openCount();
  const room = Math.max(0, limit - have);
  if (!room) return { store, added: 0, open: have, limit, reason: 'Shelf is full' };
  const take = max == null ? room : Math.min(room, Math.max(1, Number(max) || 0));
  const needle = String(query || '').trim().toLowerCase();
  let ranked = rankCandidates(gather(db, now), { now, leadWeeks: profile.lead_weeks });
  if (season) ranked = ranked.filter((item) => item.season === season);
  if (department) ranked = ranked.filter((item) => item.department === department);
  if (needle) ranked = ranked.filter((item) => String(item.title || '').toLowerCase().includes(needle));
  const skips = skipSet(db);
  for (const row of rows(db, `SELECT store_slug, family_key FROM pick_items WHERE status IN ('accepted', 'skipped', 'hidden')`)) {
    skips.add(`${row.store_slug}|${row.family_key}`);
  }
  const assigned = allocate(ranked, [profile], {
    skips,
    ownKeys: ownKeys(db),
    counts: { [store]: have },
    overflow: { [store]: overflow },
  }).slice(0, take);
  const stamp = now.toISOString();
  const added = assigned.length ? persistAssigned(db, SHELF_WEEK, assigned, stamp, () => MORE_BATCH) : 0;
  if (added > 0) {
    // Logged apart from pick_shelf_fills so the R95 clock never sees it.
    db.prepare('INSERT INTO pick_shelf_more (store_slug, filled_at, kind, added) VALUES (?, ?, ?, ?)')
      .run(store, stamp, max == null ? 'full' : 'more', added);
  }
  return { store, added, open: openCount(), limit, reason: added ? '' : 'No more matching products' };
}

export function requestMore(db, { store, season, department, query, limit = 24, now = new Date() } = {}) {
  autoFillShelf(db, now); // only stores due under the R95 rule
  const max = Math.max(1, Math.min(80, Number(limit) || 24));
  const result = addMorePicks(db, { store, max, season, department, query, now });
  return { ...listPicks(db, { store, now }), ...result };
}

function loadItem(db, id) {
  const row = one(db, 'SELECT * FROM pick_items WHERE id = ?', id);
  if (!row) throw new Error('Pick not found.');
  return row;
}

export function acceptPicks(db, ids, now = new Date()) {
  const stamp = now.toISOString();
  const todayVan = todayVancouver(now);
  const dayStartUtc = `${todayVan}T08:00:00.000Z`;
  const dayEndUtc = new Date(new Date(dayStartUtc).getTime() + 86400000).toISOString().slice(0, 19) + '.000Z';

  // Per-store cap tracking; loaded lazily.
  const storeCapUsed = new Map(); // storeSlug -> { shop, cap, used }
  function capFor(storeSlug) {
    if (!storeCapUsed.has(storeSlug)) {
      const shop = listStores(db).find((s) => s.slug === storeSlug);
      if (!shop) throw new Error('Unknown shop.');
      const cap = shop.daily_import_cap ?? 30;
      const used = one(db,
        `SELECT COUNT(*) AS n FROM pick_items WHERE store_slug = ? AND status = 'accepted' AND accepted_at >= ? AND accepted_at < ?`,
        storeSlug, dayStartUtc, dayEndUtc,
      ).n;
      storeCapUsed.set(storeSlug, { shop, cap, used });
    }
    return storeCapUsed.get(storeSlug);
  }

  const accepted = [];
  const heldBack = [];
  let firstCapHit = null;

  for (const id of ids) {
    const row = loadItem(db, id);
    if (row.status === 'accepted' && row.job_id) {
      accepted.push({ id: row.id, job_id: row.job_id, candidate_id: row.candidate_id || '', idempotent: true });
      continue;
    }
    if (row.status === 'accepted' && row.candidate_id) {
      // Backfill accepted_at if missing.
      if (!row.accepted_at) {
        db.prepare(`UPDATE pick_items SET accepted_at = ? WHERE id = ? AND (accepted_at IS NULL OR accepted_at = '')`).run(stamp, row.id);
      }
      accepted.push({ id: row.id, candidate_id: row.candidate_id, idempotent: true });
      continue;
    }
    const info = capFor(row.store_slug);
    if (info.used >= info.cap) {
      heldBack.push(id);
      if (!firstCapHit) firstCapHit = info;
      continue;
    }
    const supplier = row.source === 'find'
      ? row.product_url
      : `https://pending.sourcing.invalid/spy/${row.source_id}`;
    let pickTags = [];
    try { pickTags = JSON.parse(row.tags_json || '[]'); } catch { pickTags = []; }
    const { candidate } = putCandidate(db, {
      store: info.shop.slug,
      supplier_url: supplier,
      supplier_image_url: row.image_url,
      supplier_images: row.image_url ? [row.image_url] : [],
      cost_cny: row.cost_cny || 0,
      cost_currency: 'CNY',
      keyword_title: (row.title || 'AI pick').slice(0, 300),
      variant_map: {},
      size_chart_url: '',
      aspect_ratio: '4:5',
      margin_pct: 55,
      keyword_volume: null,
      trend_score: null,
      notes: `AI pick ${row.week}. Not published.`,
      category: row.department === 'home' ? 'Home' : 'Apparel',
      competitor_url: row.source === 'spy' ? row.product_url : '',
      competitor_price: null,
      category_path: row.department === 'women' ? 'WOMEN>CLOTHING' : row.department === 'men' ? 'MEN>CLOTHING' : row.department === 'home' ? 'MISC>ALL' : '',
      week_tag: row.week,
      generate_images: false,
      background_key: '',
      variant_stock: [],
      pick_tags: pickTags,
    });
    // Record never-return for this store (other stores may still see it).
    db.prepare(
      `INSERT INTO pick_skips (store_slug, family_key, source, source_id, skipped_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(store_slug, family_key) DO UPDATE SET skipped_at = excluded.skipped_at`,
    ).run(row.store_slug, row.family_key, row.source, row.source_id, stamp);
    db.prepare(`UPDATE pick_items SET status = 'accepted', candidate_id = ?, accepted_at = ? WHERE id = ?`).run(candidate.id, stamp, row.id);
    info.used++;
    accepted.push({ id: row.id, candidate_id: candidate.id, idempotent: false });
  }

  // All items blocked by cap → 409.
  if (accepted.length === 0 && heldBack.length > 0) {
    const { shop, cap } = firstCapHit;
    const err = new Error(`Daily cap reached for ${shop.name} (${cap}/${cap}). Try again tomorrow.`);
    err.code = 'CAP_REACHED';
    err.status = 409;
    throw err;
  }

  const result = { accepted, at: stamp };
  if (heldBack.length > 0) {
    const { shop, cap, used } = firstCapHit;
    result.heldBack = heldBack;
    result.capMessage = `${heldBack.length} item(s) held back — daily cap reached for ${shop.name} (${used}/${cap}). Try again tomorrow.`;
  }
  return result;
}

export function undoAccept(db, ids) {
  const undone = [];
  for (const id of ids) {
    const row = one(db, 'SELECT * FROM pick_items WHERE id = ?', id);
    if (!row || row.status !== 'accepted') continue;
    const candidate = row.candidate_id ? one(db, 'SELECT id, status FROM candidates WHERE id = ?', row.candidate_id) : null;
    if (candidate && candidate.status === 'candidate') {
      const job = one(db, 'SELECT id FROM jobs WHERE candidate_id = ? LIMIT 1', candidate.id);
      if (!job) db.prepare('DELETE FROM candidates WHERE id = ?').run(candidate.id);
    }
    db.prepare(`UPDATE pick_items SET status = 'open', candidate_id = '' WHERE id = ?`).run(row.id);
    undone.push(row.id);
  }
  return { undone };
}

export function skipPick(db, id) {
  const row = loadItem(db, id);
  db.prepare(
    `INSERT INTO pick_skips (store_slug, family_key, source, source_id, skipped_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(store_slug, family_key) DO UPDATE SET skipped_at = excluded.skipped_at`,
  ).run(row.store_slug, row.family_key, row.source, row.source_id, nowIso());
  db.prepare(`UPDATE pick_items SET status = 'skipped' WHERE id = ?`).run(row.id);
  return { id: row.id, skipped: true };
}

// R98: undo a dismissal from the shelf toast. Only rows that are still
// 'skipped' come back as open; the store's never-return record for that
// family is removed. A family that is open again elsewhere stays dismissed.
export function undoDismiss(db, ids) {
  const restored = [];
  for (const id of ids) {
    const row = one(db, 'SELECT * FROM pick_items WHERE id = ?', id);
    if (!row || row.status !== 'skipped') continue;
    const clash = one(db, `SELECT id FROM pick_items WHERE store_slug = ? AND family_key = ? AND status = 'open'`, row.store_slug, row.family_key);
    if (clash) continue;
    db.prepare('DELETE FROM pick_skips WHERE store_slug = ? AND family_key = ?').run(row.store_slug, row.family_key);
    db.prepare(`UPDATE pick_items SET status = 'open' WHERE id = ?`).run(row.id);
    restored.push(row.id);
  }
  return { restored };
}

export function reassignPick(db, id, storeSlug) {
  const row = loadItem(db, id);
  const target = storeProfiles(db).find((item) => item.slug === storeSlug);
  if (!target) throw new Error('Unknown shop.');
  if (skipSet(db).has(`${storeSlug}|${row.family_key}`)) throw new Error('That shop already skipped this product.');
  const clash = one(
    db,
    `SELECT id FROM pick_items WHERE week = ? AND store_slug = ? AND family_key = ? AND id != ? AND status != 'skipped'`,
    row.week,
    storeSlug,
    row.family_key,
    row.id,
  );
  if (clash) throw new Error('That shop already has this product this week.');
  db.prepare('UPDATE pick_items SET store_slug = ? WHERE id = ?').run(storeSlug, row.id);
  return presentItem(db, loadItem(db, id));
}

export function listOwnFeed(db, slug) {
  const own = rows(db, `SELECT s.id, s.domain, s.own_slug, s.health, s.health_detail, s.last_fetch_at,
      (SELECT COUNT(*) FROM spy_products p WHERE p.store_id = s.id AND p.status != 'skipped') AS products
    FROM spy_stores s WHERE s.cohort = 'own' AND s.enabled = 1`);
  const shops = listStores(db).map((store) => {
    const feed = own.find((row) => row.own_slug === store.slug) || null;
    return {
      slug: store.slug,
      name: store.name,
      domain: feed?.domain || store.feed_domain || store.shopify_domain || '',
      market: store.market,
      spy_store_id: feed?.id || null,
      products: feed?.products || 0,
      health: feed?.health || '',
      last_fetch_at: feed?.last_fetch_at || '',
    };
  });
  const where = [`s.cohort = 'own'`];
  const params = [];
  if (slug) {
    where.push('s.own_slug = ?');
    params.push(slug);
  }
  const rawProducts = rows(
    db,
    `SELECT p.*, s.domain, s.name AS store_name, s.own_slug, s.currency, s.market AS store_market
     FROM spy_products p JOIN spy_stores s ON s.id = p.store_id
     WHERE ${where.join(' AND ')} AND p.status != 'skipped'
     ORDER BY p.first_seen_at DESC, p.id DESC
     LIMIT 2000`,
    ...params,
  );

  // Batch-enrich: best_rank, has_1688, cloned_to (avoid per-row queries on 2000 rows)
  const productIds = rawProducts.map((r) => r.id);
  const handlesByStore = new Map(); // "store_slug|handle" -> true

  // best_rank: latest run per product
  const rankMap = new Map();
  if (productIds.length) {
    const ph = productIds.map(() => '?').join(',');
    const rankRows = db.prepare(
      `SELECT r.product_id, r.rank, r.run_id FROM spy_ranks r
       WHERE r.product_id IN (${ph}) AND r.list = 'best'
       ORDER BY r.id DESC`
    ).all(...productIds);
    // Only the latest best-seller run per store counts: a product that dropped off
    // the list must not keep an old rank.
    const storeOf = new Map(rawProducts.map((r) => [r.id, r.store_id]));
    const latestRun = new Map();
    for (const r of rankRows) {
      const sid = storeOf.get(r.product_id);
      if ((latestRun.get(sid) || 0) < r.run_id) latestRun.set(sid, r.run_id);
    }
    for (const r of rankRows) {
      if (r.run_id !== latestRun.get(storeOf.get(r.product_id))) continue;
      if (!rankMap.has(r.product_id)) rankMap.set(r.product_id, r.rank);
    }
  }

  // has_1688: product_link_index with a supplier link, keyed by "own_slug|handle"
  const pliMap = new Map(); // "own_slug|handle" -> bool
  const ownSlugsSet = new Set(rawProducts.map((r) => r.own_slug).filter(Boolean));
  for (const os of ownSlugsSet) {
    try {
      const pliRows = db.prepare(
        `SELECT handle, supplier_url, offer_id FROM product_link_index
         WHERE store_slug = ? AND (supplier_url != '' OR offer_id != '')`
      ).all(os);
      for (const r of pliRows) {
        pliMap.set(`${os}|${r.handle}`, Boolean(r.supplier_url || r.offer_id));
      }
    } catch { /* table may not exist on fresh DB */ }
  }

  // cloned_to: feed_clone_log queued rows, keyed by source_spy_product_id -> [dest_store]
  const clonedToMap = new Map();
  if (productIds.length) {
    try {
      const ph = productIds.map(() => '?').join(',');
      const cloneRows = db.prepare(
        `SELECT source_spy_product_id, dest_store FROM feed_clone_log
         WHERE source_spy_product_id IN (${ph}) AND status = 'queued'`
      ).all(...productIds);
      for (const r of cloneRows) {
        if (!clonedToMap.has(r.source_spy_product_id)) clonedToMap.set(r.source_spy_product_id, []);
        clonedToMap.get(r.source_spy_product_id).push(r.dest_store);
      }
    } catch { /* feed_clone_log may not exist */ }
  }

  // Sales over the last 30 days from the order ledger (units, Google units, revenue).
  const sales = feedSales(db, [...new Set(rawProducts.map((r) => r.own_slug).filter(Boolean))]);
  const salesOf = (row) => {
    const entry = sales.get(row.own_slug);
    if (!entry?.ready) return null;
    return entry.byHandle.get(row.handle) || entry.byTitle.get(titleKey(row.title)) || { units: 0, google: 0, revenue: 0, orders: 0 };
  };

  const products = rawProducts.map((row) => ({
    id: row.id,
    title: row.title,
    product_url: row.product_url,
    image_url: displayImageUrl(row.image_url),
    price: row.price,
    compare_at_price: row.compare_at_price,
    currency: row.currency || '',
    store: row.own_slug,
    store_name: row.store_name,
    best_rank: rankMap.has(row.id) ? rankMap.get(row.id) : null,
    published_at: row.published_at || row.created_at_shop || row.first_seen_at || '',
    first_seen_at: row.first_seen_at || '',
    product_type: row.product_type || '',
    department: row.class_department || '',
    ...(() => {
      const s = salesOf(row);
      return { sold_30d: s ? s.units : null, google_30d: s ? s.google : null, revenue_30d: s ? s.revenue : null, orders_30d: s ? s.orders : null };
    })(),
    has_1688: pliMap.has(`${row.own_slug}|${row.handle}`) ? pliMap.get(`${row.own_slug}|${row.handle}`) : false,
    cloned_to: clonedToMap.get(row.id) || [],
  }));

  // Best-selling rank per store: real units sold (30 days) when the ledger has orders,
  // else the storefront best-seller rank. Top 10% = best-selling tenth of the catalog.
  for (const shop of shops) {
    const mine = products.filter((p) => p.store === shop.slug);
    const ready = Boolean(sales.get(shop.slug)?.ready);
    shop.sales_ready = ready;
    if (!ready) continue;
    const ranked = mine.filter((p) => p.sold_30d > 0).sort((a, b) => b.sold_30d - a.sold_30d || b.revenue_30d - a.revenue_30d);
    for (const p of mine) p.best_rank = null;
    ranked.forEach((p, i) => { p.best_rank = i + 1; });
    const n = topShare(mine.length);
    ranked.slice(0, n).forEach((p) => { p.top10 = true; });
    const top = ranked.slice(0, n);
    shop.top10_count = top.length;
    shop.top10_size = n;
    shop.sold_30d = ranked.reduce((sum, p) => sum + p.sold_30d, 0);
    shop.top10_sold = top.reduce((sum, p) => sum + p.sold_30d, 0);
    shop.top10_google = top.reduce((sum, p) => sum + (p.google_30d || 0), 0);
  }

  return {
    products,
    shops,
    stores: rows(db, `SELECT id, name, domain, own_slug FROM spy_stores WHERE cohort = 'own' AND enabled = 1 ORDER BY name`),
  };
}

// Add specific 1688 Finds to a store's AI Picks shelf. Respects pick_finds_max.
// Finds appear on shelf as source='find'; they go through browser/plugin import when accepted.
export function promoteFinds(db, { store, find_ids }) {
  if (!store) throw new Error('store is required.');
  const profile = storeProfiles(db).find((p) => p.slug === store);
  if (!profile) throw new Error(`Unknown store: ${store}.`);
  const ids = (Array.isArray(find_ids) ? find_ids : []).map(Number).filter((n) => n > 0);
  if (!ids.length) throw new Error('find_ids must be a non-empty array of find ids.');

  const findsMax = profile.finds_max ?? 5;
  const stamp = nowIso();

  const openFinds = one(
    db,
    `SELECT COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open' AND source = 'find'`,
    store,
  ).n;
  const room = findsMax > 0 ? Math.max(0, findsMax - openFinds) : ids.length;
  if (room === 0) throw new Error(`finds_max (${findsMax}) already reached for ${store}.`);

  const toPromote = ids.slice(0, room);
  const promoted = [];
  const errors = [];

  for (const findId of toPromote) {
    const find = db.prepare(`SELECT * FROM spy_finds WHERE id = ? AND status = 'new'`).get(findId);
    if (!find) { errors.push({ id: findId, error: 'Find not found or not status=new.' }); continue; }
    const fk = `find:${find.offer_url || findId}`;
    try {
      db.prepare(
        `INSERT INTO pick_items (
          week, store_slug, source, source_id, family_key, title, image_url, product_url, cost_cny,
          list_price, list_currency, score, reasons_json, season, department, rank, tags_json, status, candidate_id, created_at
        ) VALUES ('shelf', ?, 'find', ?, ?, ?, ?, ?, ?, '', '', 0, '[]', ?, ?, 0, '["1688 FIND"]', 'open', '', ?)
        ON CONFLICT(week, store_slug, source, source_id) DO UPDATE SET
          status = CASE WHEN pick_items.status = 'expired' THEN 'open' ELSE pick_items.status END`,
      ).run(
        store, find.id, fk,
        (find.title || '').slice(0, 300),
        find.image_url || '',
        find.offer_url || '',
        find.price_cny ?? null,
        find.season || 'evergreen',
        find.department || 'misc',
        stamp,
      );
      promoted.push(findId);
    } catch (e) {
      errors.push({ id: findId, error: e.message });
    }
  }

  return { promoted, errors, finds_open: openFinds + promoted.length };
}
