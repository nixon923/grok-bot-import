/**
 * Claude-fill shelf tools (shelf_status, list_spy_candidates, add_to_shelf,
 * hide_from_shelf, unhide_on_shelf). Pure (db, args) → result.
 *
 * Claude does the judging (gender, category, fit). The app only exposes data
 * and enforces limits. No AI call here. Never imports, publishes, or touches
 * price / compare-at / COGS.
 */
import { listStores } from '../db.js';
import { writePushLog } from '../importv2/shopifyPush.js';
import { familyKey } from './engine.js';
import { storeProfiles, ownKeys, skipSet, computeTags, openedTodayCount, todayVancouver, dailyCapInfo, shelfFillStatus, currentRanks, recordClaudeFill, SHELF_MIN_DAYS } from './repo.js';
import { seasonWindow, hemisphereOf, seasonFit } from './season.js';
import { productCategory, categoryAllowed, normalizeCategories, isJunkProduct, PICK_CATEGORIES } from './categories.js';

export const MAX_ADD_REFS = 50;
const SHELF_WEEK = 'shelf';

function rows(db, sql, ...params) {
  return db.prepare(sql).all(...params).map((r) => ({ ...r }));
}
function one(db, sql, ...params) {
  const r = db.prepare(sql).get(...params);
  return r ? { ...r } : null;
}

function profileOf(db, store) {
  const p = storeProfiles(db).find((s) => s.slug === store);
  if (!p) throw new Error(`Unknown store "${store}". Known: ${listStores(db).map((s) => s.slug).join(', ')}`);
  return p;
}

function log(db, store, mode, status, note) {
  writePushLog(db, { jobId: '', storeSlug: store || '', mode, actor: 'mcp', status, note: String(note).slice(0, 1000) });
}

// ─── shelf_status ──────────────────────────────────────────────────────────────
export function shelfStatus(db, { store }, now = new Date()) {
  const p = profileOf(db, store);
  const bySource = Object.fromEntries(
    rows(db, `SELECT source, COUNT(*) AS n FROM pick_items WHERE week = ? AND store_slug = ? AND status = 'open' GROUP BY source`, SHELF_WEEK, store)
      .map((r) => [r.source, r.n]),
  );
  const open = Object.values(bySource).reduce((a, n) => a + n, 0);
  const limit = p.quota || 100;
  const dailyNew = p.daily_new ?? 30; // 0 = no daily limit (same as ensureShelf)
  const added_today = openedTodayCount(db, store, todayVancouver(now));
  const free = Math.max(0, limit - open);
  const dailyLeft = dailyNew > 0 ? Math.max(0, dailyNew - added_today) : Infinity;
  const slots_available = Math.min(free, dailyLeft);
  // 1688 finds keep priority: hold back room for pending finds (up to finds_max on the shelf).
  const findsOpen = bySource.find || 0;
  let pendingFinds = 0;
  try { pendingFinds = one(db, `SELECT COUNT(*) AS n FROM spy_finds WHERE status = 'new'`)?.n || 0; } catch { /* table optional */ }
  const finds_reserved = Math.min(Math.max(0, (p.finds_max ?? 5) - findsOpen), pendingFinds);
  const cap = dailyCapInfo(db, store, now);
  const fill = shelfFillStatus(db, store, now);
  const spySlots = Math.max(0, slots_available - finds_reserved);
  // R107: the scheduled routine fills only a shelf the person has worked through.
  // A full or untouched shelf is left alone (saves usage); asked-for adds still work.
  const stop_reason = spySlots <= 0 ? (free <= 0 ? 'shelf_full' : 'no_slots_today')
    : !fill.due ? (now.getTime() - Date.parse(fill.last_filled_at || 0) < SHELF_MIN_DAYS * 86400000 ? 'refilled_recently' : 'not_reviewed_yet')
      : '';
  return {
    store,
    should_fill: !stop_reason,
    stop_reason,
    open,
    limit,
    daily_new: dailyNew,
    added_today,
    slots_available,
    finds_reserved,
    spy_slots_available: spySlots,
    by_source: { spy: bySource.spy || 0, find: findsOpen },
    hidden: one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = ? AND store_slug = ? AND status = 'hidden'`, SHELF_WEEK, store).n,
    daily_import_cap: cap.daily_cap,
    daily_import_used: cap.daily_used,
    categories: p.categories,
    next_refill_at: fill.due ? null : fill.next_at,
    season: (() => { const w = seasonWindow(now, p.lead_weeks ?? 12, hemisphereOf(p.market)); return { current: w.current, ahead: w.ahead }; })(),
  };
}

/** R98: candidate families still available for this store, by product category. */
export function candidateCounts(db, store) {
  const counts = Object.fromEntries([...PICK_CATEGORIES.filter((c) => c !== 'general'), 'fashion', 'misc'].map((c) => [c, 0]));
  for (const { rep: r } of candidatePool(db, store)) counts[r.cat] = (counts[r.cat] || 0) + 1;
  return counts;
}

// ─── candidate pool ────────────────────────────────────────────────────────────
function blockedFor(db, store) {
  const blockedIds = new Set(); // spy ids with a non-expired row for this store
  for (const r of rows(db, `SELECT source_id FROM pick_items WHERE store_slug = ? AND source = 'spy' AND status IN ('open','accepted','skipped','hidden')`, store)) {
    blockedIds.add(r.source_id);
  }
  const blockedFamilies = new Set();
  for (const k of skipSet(db)) { const [s, f] = k.split('|'); if (s === store) blockedFamilies.add(f); }
  for (const f of ownKeys(db).get(store) || []) blockedFamilies.add(f);
  for (const r of rows(db, `SELECT family_key FROM pick_items WHERE store_slug = ? AND status IN ('open','accepted','skipped','hidden')`, store)) {
    blockedFamilies.add(r.family_key);
  }
  return { blockedIds, blockedFamilies };
}

// R98: the spy pool (~150k rows) is loaded once per change, not on every call.
// Cache key = cheap aggregates over spy_products / spy_ranks; nothing stored.
let spyCache = { key: '', rows: [] };

function spyStamp(db) {
  const p = one(db, 'SELECT COUNT(*) AS n, MAX(id) AS m, MAX(updated_at) AS u FROM spy_products');
  const r = one(db, 'SELECT COUNT(*) AS n, MAX(id) AS m FROM spy_ranks');
  const s = one(db, 'SELECT MAX(updated_at) AS u FROM spy_stores');
  return `${p?.n}|${p?.m}|${p?.u}|${r?.n}|${r?.m}|${s?.u}`;
}

function loadSpy(db) {
  const key = spyStamp(db);
  if (spyCache.key === key) return spyCache.rows;
  // R107: current lists only — an old (other-season) best seller is not ranked now.
  const bestNow = currentRanks(db, 'best');
  const newNow = currentRanks(db, 'new');
  const ranks = bestNow;
  const out = rows(
    db,
    `SELECT p.id, p.title, p.price, p.image_url, p.product_url, p.first_seen_at, p.store_id, p.product_type,
            p.class_season AS season, p.class_department AS department, p.class_season_source AS season_source,
            p.category_path, s.category AS store_category, s.currency AS currency, s.baseline_at
     FROM spy_products p JOIN spy_stores s ON s.id = p.store_id
     WHERE p.status != 'skipped' AND s.cohort != 'own'`,
  ).map((r) => ({
    ...r,
    best_rank: ranks.get(r.id) || null,
    best_now: bestNow.get(r.id) || null,
    new_now: newNow.get(r.id) || null,
    junk: isJunkProduct(r),
    cat: productCategory(r),
    family_key: familyKey({ title: r.title, image_url: r.image_url, source: 'spy', source_id: r.id }),
  }));
  spyCache = { key, rows: out };
  return out;
}

/** Test hook: forget the cached pool. */
export function resetSpyPoolCache() { spyCache = { key: '', rows: [] }; }

/**
 * One entry per product family, sorted best_rank asc, competitor_stores desc, first_seen desc.
 * opts: since, categories (null = no filter), junk (true = keep junk), storeIds (Set).
 */
function candidatePool(db, store, { since, categories = null, junk = false, storeIds = null, window = null } = {}) {
  const { blockedIds, blockedFamilies } = blockedFor(db, store);
  const families = new Map();
  for (const r of loadSpy(db)) {
    if (!junk && r.junk) continue;
    if (storeIds && !storeIds.has(r.store_id)) continue;
    const g = families.get(r.family_key) || { stores: new Set(), items: [] };
    g.stores.add(r.store_id);
    g.items.push(r);
    families.set(r.family_key, g);
  }
  const out = [];
  const minOf = (items, k) => items.reduce((m, x) => (x[k] != null && (m == null || x[k] < m) ? x[k] : m), null);
  for (const [fk, g] of families) {
    if (blockedFamilies.has(fk)) continue;
    // Representative: best-ranked, then earliest-seen member not already blocked by id.
    const members = g.items.filter((m) => !blockedIds.has(m.id));
    if (!members.length) continue;
    members.sort((a, b) => (a.best_rank ?? Infinity) - (b.best_rank ?? Infinity) || String(b.first_seen_at).localeCompare(String(a.first_seen_at)));
    const rep = members[0];
    if (categories && !categoryAllowed({ _cat: rep.cat }, categories)) continue;
    // R107: off-season products (e.g. summer best sellers in December) are left out.
    if (window && seasonFit(rep.season, window) === 'off') continue;
    const bestRank = minOf(g.items, 'best_rank');
    if (since && String(rep.first_seen_at) < String(since)) continue;
    out.push({ rep, competitor_stores: g.stores.size, best_rank: bestRank, best_now: minOf(g.items, 'best_now'), new_now: minOf(g.items, 'new_now') });
  }
  out.sort((a, b) =>
    (a.best_rank ?? Infinity) - (b.best_rank ?? Infinity)
    || b.competitor_stores - a.competitor_stores
    || String(b.rep.first_seen_at).localeCompare(String(a.rep.first_seen_at))
    || a.rep.id - b.rep.id);
  return out;
}

/**
 * R98 ordering. mix: 2 best sellers : 1 newest : 1 feed, no duplicates — a
 * competitor without best-seller ranks shows up through its newest ranks, and
 * one with neither through the feed (first seen desc). best / new / feed: that
 * list first, then the rest. Each entry gets src = 'best' | 'new' | 'feed'.
 */
function orderPool(pool, mode) {
  const byRank = (k) => pool.filter((e) => e[k] != null).sort((a, b) =>
    a[k] - b[k] || b.competitor_stores - a.competitor_stores || String(b.rep.first_seen_at).localeCompare(String(a.rep.first_seen_at)) || a.rep.id - b.rep.id);
  const feed = [...pool].sort((a, b) => String(b.rep.first_seen_at).localeCompare(String(a.rep.first_seen_at)) || a.rep.id - b.rep.id);
  const best = byRank('best_now').map((e) => ({ ...e, src: 'best' }));
  const fresh = byRank('new_now').map((e) => ({ ...e, src: 'new' }));
  const tail = feed.map((e) => ({ ...e, src: 'feed' }));
  const lists = mode === 'best' ? [best, fresh, tail]
    : mode === 'new' ? [fresh, best, tail]
      : mode === 'feed' ? [tail]
        : null;
  const seen = new Set();
  const out = [];
  const push = (e) => { if (!seen.has(e.rep.family_key)) { seen.add(e.rep.family_key); out.push(e); } };
  if (lists) { for (const list of lists) for (const e of list) push(e); return out; }
  // mix: feed slot only takes products with no rank at all (rankless competitors + long tail).
  const unranked = tail.filter((e) => e.best_now == null && e.new_now == null);
  const queues = { best, new: fresh, feed: unranked };
  const at = { best: 0, new: 0, feed: 0 };
  const pattern = ['best', 'best', 'new', 'feed'];
  const next = (k) => {
    const q = queues[k];
    while (at[k] < q.length) { const e = q[at[k]++]; if (!seen.has(e.rep.family_key)) return e; }
    return null;
  };
  for (let i = 0; out.length < pool.length; i++) {
    let e = next(pattern[i % pattern.length]);
    if (!e) e = next('best') || next('new') || next('feed');
    if (!e) break;
    push(e);
  }
  for (const e of tail) push(e); // anything left (ranked elsewhere but already-seen lists exhausted)
  return out;
}

// ─── list_spy_candidates ───────────────────────────────────────────────────────
// Without `mode` the call keeps the original contract (rank order, full fields);
// the MCP tool defaults to mode 'mix' + compact payload (R98).
export function listSpyCandidates(db, {
  store, limit, offset = 0, since, mode, categories, competitor_store_ids, include_image = false,
  compact, include_junk = false, all_categories = false, season,
}, now = new Date()) {
  const p = profileOf(db, store);
  const legacy = !mode;
  // R107: MCP calls (mode set) default to in-season + ahead + evergreen. season: 'all' turns it off.
  const window = seasonWindow(now, p.lead_weeks ?? 12, hemisphereOf(p.market));
  const seasonOn = legacy ? season === 'in' : season !== 'all';
  const useCompact = compact ?? !legacy;
  const max = legacy ? 200 : 100;
  const lim = Math.min(max, Math.max(1, Number(limit) || (legacy ? 100 : 40)));
  const off = Math.max(0, Number(offset) || 0);
  const cats = all_categories ? null : (normalizeCategories(categories).length ? normalizeCategories(categories) : p.categories);
  const storeIds = Array.isArray(competitor_store_ids) && competitor_store_ids.length ? new Set(competitor_store_ids.map(Number)) : null;
  const base = candidatePool(db, store, { since, categories: cats, junk: include_junk, storeIds, window: seasonOn ? window : null });
  const pool = legacy ? base : orderPool(base, ['mix', 'best', 'new', 'feed'].includes(mode) ? mode : 'mix');
  const items = pool.slice(off, off + lim).map((entry) => {
    const { rep, competitor_stores, best_rank } = entry;
    const firstSeen = Date.parse(rep.first_seen_at || '');
    const baseline = Date.parse(rep.baseline_at || '');
    const days = Number.isFinite(firstSeen) ? (now.getTime() - firstSeen) / 86400000 : null;
    const is_new = days != null && days >= 0 && days <= 21 && (Number.isFinite(baseline) ? firstSeen > baseline : true);
    if (useCompact) {
      const out = {
        ref: `spy:${rep.id}`,
        title: (rep.title || '').slice(0, 80),
        price: rep.price || '',
        cur: rep.currency || '',
        cat: rep.cat,
        dept: rep.department || 'misc',
        best: entry.best_now ?? null,
        new: entry.new_now ?? null,
        stores: competitor_stores,
        src: entry.src || (best_rank != null ? 'best' : 'feed'),
        sea: seasonFit(rep.season, window),
        seen: String(rep.first_seen_at || '').slice(0, 10),
      };
      if (is_new) out.is_new = true;
      if (include_image) { out.img = rep.image_url || ''; out.url = rep.product_url || ''; }
      return out;
    }
    return {
      ref: `spy:${rep.id}`,
      title: (rep.title || '').slice(0, 160),
      price: rep.price || '',
      currency: rep.currency || '',
      badges: computeTags({ best_rank: best_rank, is_new }),
      competitor_stores,
      best_rank,
      first_seen: rep.first_seen_at || '',
      competitor_url: rep.product_url || '',
      image_url: rep.image_url || '',
      season: rep.season || '',
      category: rep.cat,
      ...(entry.src ? { rank_source: entry.src } : {}),
    };
  });
  log(db, store, 'list_spy_candidates', 'done', `mode=${mode || 'legacy'} limit=${lim} offset=${off} since=${since || ''} cats=${cats ? cats.join('+') : 'all'} season=${seasonOn ? 'in' : 'all'} returned=${items.length}`);
  return {
    store, mode: mode || 'rank', categories: cats || ['all'],
    season: seasonOn ? { filter: 'in', current: window.current, ahead: window.ahead } : { filter: 'all', current: window.current, ahead: window.ahead },
    total_remaining: pool.length, offset: off, limit: lim, items,
  };
}

/** R98: compact shelf status for every store in one call. */
export function listStoresShelfStatus(db, now = new Date()) {
  return {
    stores: storeProfiles(db).map((p) => {
      const st = shelfStatus(db, { store: p.slug }, now);
      return {
        store: p.slug, name: p.name, market: p.market, categories: st.categories,
        should_fill: st.should_fill, stop_reason: st.stop_reason,
        open: st.open, limit: st.limit, spy_slots_available: st.spy_slots_available,
        daily_import_used: st.daily_import_used, daily_import_cap: st.daily_import_cap, next_refill_at: st.next_refill_at,
      };
    }),
  };
}

// ─── add_to_shelf ──────────────────────────────────────────────────────────────
export function addToShelf(db, { store, refs, dry_run = false, allow_off_category = false }, now = new Date()) {
  const p = profileOf(db, store);
  const list = Array.isArray(refs) ? refs : [];
  if (!list.length) throw new Error('refs is empty.');
  if (list.length > MAX_ADD_REFS) throw new Error(`Max ${MAX_ADD_REFS} refs per call (got ${list.length}).`);

  const status0 = shelfStatus(db, { store }, now);
  let room = status0.spy_slots_available; // enforced live: limit, daily_new, finds reserve
  const stamp = now.toISOString();
  const { blockedIds, blockedFamilies } = blockedFor(db, store);
  const added = [];
  const rejected = [];
  const seen = new Set();

  const insert = db.prepare(
    `INSERT INTO pick_items (
       week, store_slug, source, source_id, family_key, title, image_url, product_url, cost_cny,
       list_price, list_currency, score, reasons_json, season, season_source, department, rank,
       tags_json, status, candidate_id, created_at, fill_batch, added_by
     ) VALUES (?, ?, 'spy', ?, ?, ?, ?, ?, NULL, ?, ?, 0, '[]', ?, ?, ?, ?, ?, 'open', '', ?, 'claude', 'claude')
     ON CONFLICT(week, store_slug, source, source_id) DO UPDATE SET
       status = 'open', added_by = 'claude', fill_batch = 'claude', created_at = excluded.created_at,
       title = excluded.title, image_url = excluded.image_url, product_url = excluded.product_url,
       list_price = excluded.list_price, list_currency = excluded.list_currency, tags_json = excluded.tags_json,
       candidate_id = ''
     WHERE pick_items.status = 'expired'`,
  );
  let rank = one(db, `SELECT COALESCE(MAX(rank), 0) AS r FROM pick_items WHERE week = ? AND store_slug = ?`, SHELF_WEEK, store).r;

  if (!dry_run) db.exec('BEGIN');
  try {
    for (const raw of list) {
      const ref = String(raw || '').trim();
      const m = /^spy:(\d+)$/.exec(ref);
      if (!m) { rejected.push({ ref, reason: 'bad_ref' }); continue; }
      if (seen.has(ref)) { rejected.push({ ref, reason: 'duplicate_in_call' }); continue; }
      seen.add(ref);
      const id = Number(m[1]);
      const prod = one(db,
        `SELECT p.id, p.title, p.price, p.image_url, p.product_url, p.status, p.class_season AS season,
                p.class_season_source AS season_source, p.class_department AS department, p.first_seen_at,
                p.category_path, p.product_type, s.category AS store_category,
                s.currency AS currency, s.cohort, s.baseline_at
         FROM spy_products p JOIN spy_stores s ON s.id = p.store_id WHERE p.id = ?`, id);
      if (!prod || prod.cohort === 'own') { rejected.push({ ref, reason: 'not_found' }); continue; }
      if (!allow_off_category && !categoryAllowed(prod, p.categories)) { rejected.push({ ref, reason: 'category_mismatch' }); continue; }
      const fk = familyKey({ title: prod.title, image_url: prod.image_url, source: 'spy', source_id: id });
      const existing = one(db, `SELECT status FROM pick_items WHERE week = ? AND store_slug = ? AND source = 'spy' AND source_id = ?`, SHELF_WEEK, store, id);
      if (existing?.status === 'open') { rejected.push({ ref, reason: 'already_on_shelf' }); continue; }
      if (existing?.status === 'accepted') { rejected.push({ ref, reason: 'already_imported' }); continue; }
      if (existing?.status === 'skipped') { rejected.push({ ref, reason: 'dismissed' }); continue; }
      if (existing?.status === 'hidden') { rejected.push({ ref, reason: 'hidden' }); continue; }
      if (prod.status === 'skipped') { rejected.push({ ref, reason: 'dismissed' }); continue; }
      if (blockedFamilies.has(fk) || blockedIds.has(id)) {
        const why = one(db, `SELECT status FROM pick_items WHERE store_slug = ? AND family_key = ? AND status IN ('open','accepted','skipped','hidden') LIMIT 1`, store, fk)?.status;
        const reason = why === 'accepted' ? 'already_imported' : why === 'skipped' ? 'dismissed' : why === 'hidden' ? 'hidden' : why === 'open' ? 'already_on_shelf' : 'dismissed_or_in_catalog';
        rejected.push({ ref, reason });
        continue;
      }
      if (room <= 0) {
        const dailyHit = p.daily_new > 0 && status0.added_today + added.length >= p.daily_new;
        const full = status0.open + added.length >= status0.limit;
        rejected.push({ ref, reason: full ? 'shelf_full' : dailyHit ? 'daily_new_reached' : 'reserved_for_finds' });
        continue;
      }
      room -= 1;
      blockedFamilies.add(fk); // same family twice in one call
      const firstSeen = Date.parse(prod.first_seen_at || '');
      const baseline = Date.parse(prod.baseline_at || '');
      const days = Number.isFinite(firstSeen) ? (now.getTime() - firstSeen) / 86400000 : null;
      const is_new = days != null && days >= 0 && days <= 21 && (Number.isFinite(baseline) ? firstSeen > baseline : true);
      const bestRank = one(db, `SELECT MIN(rank) AS r FROM spy_ranks WHERE product_id = ? AND list = 'best' AND rank IS NOT NULL`, id)?.r || null;
      if (!dry_run) {
        rank += 1;
        insert.run(
          SHELF_WEEK, store, id, fk, prod.title || '', prod.image_url || '', prod.product_url || '',
          prod.price == null ? '' : String(prod.price), prod.currency || '',
          prod.season || 'evergreen', prod.season_source || '', prod.department || 'misc', rank,
          JSON.stringify(computeTags({ best_rank: bestRank, is_new })), stamp,
        );
      }
      added.push(ref);
    }
    if (!dry_run) db.exec('COMMIT');
    if (!dry_run && added.length) recordClaudeFill(db, store, now);
  } catch (e) {
    if (!dry_run) db.exec('ROLLBACK');
    throw e;
  }

  const shelf_status = shelfStatus(db, { store }, now);
  const note = `${dry_run ? 'DRY RUN ' : ''}added=${added.length} rejected=${rejected.length} refs=${list.slice(0, 50).join(',')}`;
  log(db, store, 'add_to_shelf', dry_run ? 'dry_run' : 'done', note);
  return { store, dry_run: Boolean(dry_run), added, rejected, shelf_status };
}

// ─── hide_from_shelf / unhide_on_shelf ─────────────────────────────────────────
// Reversible "ineligible" status: unlike dismiss, no pick_skips row is written.
export function hideFromShelf(db, { store, ids }, now = new Date()) {
  profileOf(db, store);
  const list = (Array.isArray(ids) ? ids : []).slice(0, 50).map(Number).filter((n) => n > 0);
  if (!list.length) throw new Error('No valid ids.');
  const hidden = [];
  const rejected = [];
  for (const id of list) {
    const row = one(db, 'SELECT store_slug, status FROM pick_items WHERE id = ?', id);
    if (!row || row.store_slug !== store) { rejected.push({ id, reason: 'not_found' }); continue; }
    if (row.status === 'hidden') { rejected.push({ id, reason: 'already_hidden' }); continue; }
    if (row.status !== 'open') { rejected.push({ id, reason: `not_open (${row.status})` }); continue; }
    db.prepare(`UPDATE pick_items SET status = 'hidden' WHERE id = ?`).run(id);
    hidden.push(id);
  }
  log(db, store, 'hide_from_shelf', 'done', `hidden=${hidden.join(',')} rejected=${rejected.length}`);
  return { store, hidden, rejected, shelf_status: shelfStatus(db, { store }, now) };
}

export function unhideOnShelf(db, { store, ids }, now = new Date()) {
  const p = profileOf(db, store);
  const list = (Array.isArray(ids) ? ids : []).slice(0, 50).map(Number).filter((n) => n > 0);
  if (!list.length) throw new Error('No valid ids.');
  const restored = [];
  const rejected = [];
  let open = shelfStatus(db, { store }, now).open;
  const limit = p.quota || 100;
  for (const id of list) {
    const row = one(db, 'SELECT store_slug, status FROM pick_items WHERE id = ?', id);
    if (!row || row.store_slug !== store) { rejected.push({ id, reason: 'not_found' }); continue; }
    if (row.status !== 'hidden') { rejected.push({ id, reason: `not_hidden (${row.status})` }); continue; }
    if (open >= limit) { rejected.push({ id, reason: 'shelf_full' }); continue; }
    db.prepare(`UPDATE pick_items SET status = 'open' WHERE id = ?`).run(id);
    open += 1;
    restored.push(id);
  }
  log(db, store, 'unhide_on_shelf', 'done', `restored=${restored.join(',')} rejected=${rejected.length}`);
  return { store, restored, rejected, shelf_status: shelfStatus(db, { store }, now) };
}

/** MCP entry for shelf_status: same data, plus a push_log row. */
export function shelfStatusLogged(db, args, now = new Date()) {
  const out = shelfStatus(db, args, now);
  try { out.candidates_by_category = candidateCounts(db, args.store); } catch { /* counts are a hint */ }
  log(db, args.store, 'shelf_status', 'done', `open=${out.open}/${out.limit} slots=${out.slots_available}`);
  return out;
}
