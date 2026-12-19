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
import { storeProfiles, ownKeys, skipSet, computeTags, openedTodayCount, todayVancouver, dailyCapInfo } from './repo.js';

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
  return {
    store,
    open,
    limit,
    daily_new: dailyNew,
    added_today,
    slots_available,
    finds_reserved,
    spy_slots_available: Math.max(0, slots_available - finds_reserved),
    by_source: { spy: bySource.spy || 0, find: findsOpen },
    hidden: one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = ? AND store_slug = ? AND status = 'hidden'`, SHELF_WEEK, store).n,
    daily_import_cap: cap.daily_cap,
    daily_import_used: cap.daily_used,
  };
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

function loadSpy(db) {
  const ranks = new Map(rows(db, `SELECT product_id, MIN(rank) AS rank FROM spy_ranks WHERE list = 'best' AND rank IS NOT NULL GROUP BY product_id`).map((r) => [r.product_id, r.rank]));
  return rows(
    db,
    `SELECT p.id, p.title, p.price, p.image_url, p.product_url, p.first_seen_at, p.store_id,
            p.class_season AS season, p.class_department AS department, p.class_season_source AS season_source,
            s.currency AS currency, s.baseline_at
     FROM spy_products p JOIN spy_stores s ON s.id = p.store_id
     WHERE p.status != 'skipped' AND s.cohort != 'own'`,
  ).map((r) => ({
    ...r,
    best_rank: ranks.get(r.id) || null,
    family_key: familyKey({ title: r.title, image_url: r.image_url, source: 'spy', source_id: r.id }),
  }));
}

/** One entry per product family, sorted best_rank asc, competitor_stores desc, first_seen desc. */
function candidatePool(db, store, { since } = {}) {
  const { blockedIds, blockedFamilies } = blockedFor(db, store);
  const families = new Map();
  for (const r of loadSpy(db)) {
    const g = families.get(r.family_key) || { stores: new Set(), items: [] };
    g.stores.add(r.store_id);
    g.items.push(r);
    families.set(r.family_key, g);
  }
  const out = [];
  for (const [fk, g] of families) {
    if (blockedFamilies.has(fk)) continue;
    // Representative: best-ranked, then earliest-seen member not already blocked by id.
    const members = g.items.filter((m) => !blockedIds.has(m.id));
    if (!members.length) continue;
    members.sort((a, b) => (a.best_rank ?? Infinity) - (b.best_rank ?? Infinity) || String(b.first_seen_at).localeCompare(String(a.first_seen_at)));
    const rep = members[0];
    const bestRank = g.items.reduce((m, x) => (x.best_rank != null && (m == null || x.best_rank < m) ? x.best_rank : m), null);
    if (since && String(rep.first_seen_at) < String(since)) continue;
    out.push({ rep, competitor_stores: g.stores.size, best_rank: bestRank });
  }
  out.sort((a, b) =>
    (a.best_rank ?? Infinity) - (b.best_rank ?? Infinity)
    || b.competitor_stores - a.competitor_stores
    || String(b.rep.first_seen_at).localeCompare(String(a.rep.first_seen_at))
    || a.rep.id - b.rep.id);
  return out;
}

// ─── list_spy_candidates ───────────────────────────────────────────────────────
export function listSpyCandidates(db, { store, limit = 100, offset = 0, since }, now = new Date()) {
  profileOf(db, store);
  const lim = Math.min(200, Math.max(1, Number(limit) || 100));
  const off = Math.max(0, Number(offset) || 0);
  const pool = candidatePool(db, store, { since });
  const items = pool.slice(off, off + lim).map(({ rep, competitor_stores, best_rank }) => {
    const firstSeen = Date.parse(rep.first_seen_at || '');
    const baseline = Date.parse(rep.baseline_at || '');
    const days = Number.isFinite(firstSeen) ? (now.getTime() - firstSeen) / 86400000 : null;
    const is_new = days != null && days >= 0 && days <= 21 && (Number.isFinite(baseline) ? firstSeen > baseline : true);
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
    };
  });
  log(db, store, 'list_spy_candidates', 'done', `limit=${lim} offset=${off} since=${since || ''} returned=${items.length}`);
  return { store, total_remaining: pool.length, offset: off, limit: lim, items };
}

// ─── add_to_shelf ──────────────────────────────────────────────────────────────
export function addToShelf(db, { store, refs, dry_run = false }, now = new Date()) {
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
                s.currency AS currency, s.cohort, s.baseline_at
         FROM spy_products p JOIN spy_stores s ON s.id = p.store_id WHERE p.id = ?`, id);
      if (!prod || prod.cohort === 'own') { rejected.push({ ref, reason: 'not_found' }); continue; }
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
  log(db, args.store, 'shelf_status', 'done', `open=${out.open}/${out.limit} slots=${out.slots_available}`);
  return out;
}
