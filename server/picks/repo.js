import { putCandidate, listStores } from '../db.js';
import { displayImageUrl } from '../spy/repo.js';
import { quoteOffer } from '../pricing.js';
import { allocate, familyKey, isoWeek, rankCandidates, SCORER_VERSION } from './engine.js';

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
function todayVancouver(now) {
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

export function storeProfiles(db) {
  return listStores(db).map((store) => ({
    slug: store.slug,
    name: store.name,
    market: store.market,
    currency: store.currency,
    currency_symbol: store.currency_symbol,
    quota: store.pick_quota || 100,
    lead_weeks: store.pick_lead_weeks ?? 12,
    departments: departmentsOf(store),
    launch_active: Boolean(store.launch_cogs_pct) && String(store.launch_until || '') >= new Date().toISOString().slice(0, 10),
  }));
}

function gather(db) {
  const spy = rows(
    db,
    `SELECT p.id, p.title, p.handle, p.product_url, p.price, p.compare_at_price, p.image_url,
      p.class_season AS season, p.class_department AS department, p.first_seen_at, p.available,
      p.price, p.store_id AS competitor_store_id, s.currency AS list_currency
     FROM spy_products p
     JOIN spy_stores s ON s.id = p.store_id
     WHERE p.status != 'skipped' AND s.cohort != 'own'`,
  ).map((row) => ({
    source: 'spy',
    source_id: row.id,
    title: row.title,
    product_url: row.product_url,
    image_url: row.image_url,
    price: row.price,
    list_currency: row.list_currency || '',
    compare_at_price: row.compare_at_price,
    season: row.season || 'evergreen',
    department: row.department || 'misc',
    first_seen_at: row.first_seen_at,
    available: row.available,
    best_rank: null,
    cost_cny: 0,
    competitor_store_id: row.competitor_store_id,
  }));
  const ranks = rows(db, `SELECT product_id, MIN(rank) AS rank FROM spy_ranks WHERE list = 'best' AND rank IS NOT NULL GROUP BY product_id`);
  const rankOf = new Map(ranks.map((row) => [row.product_id, row.rank]));
  for (const item of spy) item.best_rank = rankOf.get(item.source_id) || null;

  const finds = rows(db, 'SELECT id, title, offer_url, image_url, price_cny, season, department, created_at FROM spy_finds').map((row) => ({
    source: 'find',
    source_id: row.id,
    title: row.title,
    product_url: row.offer_url,
    image_url: row.image_url,
    season: row.season || 'evergreen',
    department: row.department || 'misc',
    first_seen_at: row.created_at,
    available: 1,
    best_rank: null,
    cost_cny: row.price_cny,
    competitor_store_id: `find-${row.id}`,
  }));
  return [...spy, ...finds].map((item) => ({ ...item, family_key: familyKey(item) }));
}

function ownKeys(db) {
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

  // 3. Already open or accepted pick items (open = already on shelf; accepted = never-return belt-and-suspenders)
  const inShelf = rows(db, `SELECT store_slug, family_key FROM pick_items WHERE status IN ('open', 'accepted')`);
  for (const row of inShelf) {
    const set = map.get(row.store_slug) || new Set();
    set.add(row.family_key);
    map.set(row.store_slug, set);
  }

  return map;
}

function skipSet(db) {
  const set = new Set();
  for (const row of rows(db, 'SELECT store_slug, family_key FROM pick_skips')) {
    set.add(`${row.store_slug}|${row.family_key}`);
  }
  return set;
}

function computeTags(item, now) {
  const tags = [];
  const hasBestRank = Number.isFinite(Number(item.best_rank)) && Number(item.best_rank) > 0;
  if (hasBestRank || item.own_best) tags.push('BEST SELLER');
  const then = Date.parse(item.first_seen_at || '');
  if (Number.isFinite(then)) {
    const days = (now.getTime() - then) / 86400000;
    if (days >= 0 && days <= 21) tags.push('NEW');
  }
  return tags;
}

function persistAssigned(db, week, assigned, stamp) {
  const now = new Date(stamp);
  const insert = db.prepare(
    `INSERT OR IGNORE INTO pick_items (
      week, store_slug, source, source_id, family_key, title, image_url, product_url, cost_cny,
      list_price, list_currency, score, reasons_json, season, department, rank, tags_json, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  );
  const ensureWeekRow = db.prepare(
    `INSERT OR IGNORE INTO pick_weeks (week, store_slug, overflow, scorer_version, created_at) VALUES (?, ?, 0, ?, ?)`,
  );
  for (const row of assigned) {
    ensureWeekRow.run(week, row.store_slug, SCORER_VERSION, stamp);
    insert.run(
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
      row.item.department || '',
      row.rank,
      JSON.stringify(computeTags(row.item, now)),
      stamp,
    );
  }
}

const SHELF_WEEK = 'shelf';

// Rolling shelf: refills each store up to its quota (not overflow—overflow slots
// are reserved for requestMore with custom filters). Called daily by the scheduler
// and lazily on first list per store.
export function ensureShelf(db, now = new Date()) {
  const stamp = now.toISOString();
  const stores = storeProfiles(db);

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
  const own = ownKeys(db); // includes open/accepted pick items + catalog
  const counts = Object.fromEntries(stores.map((s) => [s.slug, openCounts[s.slug] || 0]));

  const ranked = rankCandidates(gather(db), { now, leadWeeks: 12 });
  // Pass overflow:{} so allocate caps at quota only (not quota+overflow).
  const assigned = allocate(ranked, stores, { skips, ownKeys: own, counts, overflow: {} });

  if (assigned.length) persistAssigned(db, SHELF_WEEK, assigned, stamp);

  // Expire oldest if any store is now over its actual cap (quota + overflow).
  const overflowRows = rows(db, `SELECT store_slug, overflow FROM pick_weeks WHERE week = ?`, SHELF_WEEK);
  const overflow = Object.fromEntries(overflowRows.map((r) => [r.store_slug, r.overflow]));
  for (const store of stores) {
    const cap = (store.quota || 100) + (overflow[store.slug] || 0);
    expireOverCap(db, store.slug, cap);
  }

  return SHELF_WEEK;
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
  // Lazy first-fill: if shelf has no open items for this store, seed it now.
  const hasOpen = one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open'`, chosen).n;
  if (!hasOpen) ensureShelf(db, now);

  const items = rows(
    db,
    `SELECT * FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status NOT IN ('skipped', 'expired') ORDER BY rank ASC, id ASC`,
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
export function listShelf(db, { store, now = new Date() } = {}) {
  const profiles = storeProfiles(db);
  const chosen = store || profiles[0]?.slug || '';
  const hasOpen = one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open'`, chosen).n;
  if (!hasOpen) ensureShelf(db, now);

  const items = rows(
    db,
    `SELECT * FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status = 'open' ORDER BY created_at DESC, score DESC, id DESC`,
    chosen,
  ).map((row) => presentItem(db, row));
  const weekRow = one(db, `SELECT overflow FROM pick_weeks WHERE week = 'shelf' AND store_slug = ?`, chosen);
  const profile = profiles.find((p) => p.slug === chosen) || null;
  const cap = dailyCapInfo(db, chosen, now);
  return {
    week: SHELF_WEEK,
    scorer_version: SCORER_VERSION,
    store: chosen,
    stores: profiles,
    quota: profile?.quota || 100,
    overflow: weekRow?.overflow || 0,
    open: items.length,
    accepted: 0,
    daily_cap: cap.daily_cap,
    daily_used: cap.daily_used,
    daily_remaining: cap.daily_remaining,
    items,
  };
}

// R41 placeholder: returns own best-sellers to seed the scorer's own_best flag.
export function gatherOwnBest(db) {
  void db; // R41 will fill this with sales-based best-sellers
  return [];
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
    department: row.department,
    rank: row.rank,
    status: row.status,
    candidate_id: row.candidate_id || '',
    price: row.list_price || '',
    price_currency: row.list_currency || store?.currency || '',
    cogs: quote?.cogs ?? null,
    suggested_price: quote?.price ?? null,
    currency: store?.currency || '',
    currency_symbol: store?.currency_symbol || '',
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

export function requestMore(db, { store, season, department, query, limit = 24, now = new Date() } = {}) {
  ensureShelf(db, now); // idempotent; fills up to quota; overflow slots remain for us to fill
  const profile = storeProfiles(db).find((item) => item.slug === store);
  if (!profile) throw new Error('Unknown shop.');
  const weekRow = one(db, `SELECT overflow FROM pick_weeks WHERE week = 'shelf' AND store_slug = ?`, store);
  const cap = profile.quota + (weekRow?.overflow || 0);
  const have = one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND store_slug = ? AND status NOT IN ('skipped', 'expired')`, store).n;
  const room = Math.max(0, cap - have);
  const take = Math.min(room, Math.max(1, Math.min(80, Number(limit) || 24)));
  if (!room) return { ...listPicks(db, { store, now }), added: 0 };
  const needle = String(query || '').trim().toLowerCase();
  let ranked = rankCandidates(gather(db), { now, leadWeeks: profile.lead_weeks });
  if (season) ranked = ranked.filter((item) => item.season === season);
  if (department) ranked = ranked.filter((item) => item.department === department);
  if (needle) ranked = ranked.filter((item) => String(item.title || '').toLowerCase().includes(needle));
  const counts = {};
  for (const row of rows(db, `SELECT store_slug, COUNT(*) AS n FROM pick_items WHERE week = 'shelf' AND status NOT IN ('skipped', 'expired') GROUP BY store_slug`)) {
    counts[row.store_slug] = row.n;
  }
  const assigned = allocate(ranked, [profile], {
    skips: skipSet(db),
    ownKeys: ownKeys(db),
    counts,
    overflow: { [store]: weekRow?.overflow || 0 },
  }).slice(0, take);
  persistAssigned(db, SHELF_WEEK, assigned, now.toISOString());
  return { ...listPicks(db, { store, now }), added: assigned.length };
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
      `SELECT r.product_id, r.rank FROM spy_ranks r
       WHERE r.product_id IN (${ph}) AND r.list = 'best'
       ORDER BY r.id DESC`
    ).all(...productIds);
    for (const r of rankRows) {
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
    has_1688: pliMap.has(`${row.own_slug}|${row.handle}`) ? pliMap.get(`${row.own_slug}|${row.handle}`) : false,
    cloned_to: clonedToMap.get(row.id) || [],
  }));

  return {
    products,
    shops,
    stores: rows(db, `SELECT id, name, domain, own_slug FROM spy_stores WHERE cohort = 'own' AND enabled = 1 ORDER BY name`),
  };
}
