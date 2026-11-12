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
  return map;
}

function skipSet(db) {
  const set = new Set();
  for (const row of rows(db, 'SELECT store_slug, family_key FROM pick_skips')) {
    set.add(`${row.store_slug}|${row.family_key}`);
  }
  return set;
}

function persistAssigned(db, week, assigned, stamp) {
  const insert = db.prepare(
    `INSERT OR IGNORE INTO pick_items (
      week, store_slug, source, source_id, family_key, title, image_url, product_url, cost_cny,
      list_price, list_currency, score, reasons_json, season, department, rank, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  );
  const ensureWeek = db.prepare(
    `INSERT OR IGNORE INTO pick_weeks (week, store_slug, overflow, scorer_version, created_at) VALUES (?, ?, 0, ?, ?)`,
  );
  for (const row of assigned) {
    ensureWeek.run(week, row.store_slug, SCORER_VERSION, stamp);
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
      stamp,
    );
  }
}

export function ensureWeek(db, now = new Date()) {
  const week = isoWeek(now);
  const stores = storeProfiles(db);
  const existing = one(db, 'SELECT COUNT(*) AS n FROM pick_items WHERE week = ?', week).n;
  if (existing > 0) return week;
  const ranked = rankCandidates(gather(db), { now, leadWeeks: 12 });
  const overflow = {};
  for (const row of rows(db, 'SELECT store_slug, overflow FROM pick_weeks WHERE week = ?', week)) overflow[row.store_slug] = row.overflow;
  const assigned = allocate(ranked, stores, { skips: skipSet(db), ownKeys: ownKeys(db), overflow });
  persistAssigned(db, week, assigned, now.toISOString());
  return week;
}

export function listPicks(db, { store, week, now = new Date() } = {}) {
  const stamp = week || ensureWeek(db, now);
  const profiles = storeProfiles(db);
  const chosen = store || profiles[0]?.slug || '';
  const items = rows(
    db,
    `SELECT * FROM pick_items WHERE week = ? AND store_slug = ? AND status != 'skipped' ORDER BY rank ASC, id ASC`,
    stamp,
    chosen,
  ).map((row) => presentItem(db, row));
  const counts = one(
    db,
    `SELECT
      SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted,
      SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open
     FROM pick_items WHERE week = ? AND store_slug = ?`,
    stamp,
    chosen,
  );
  const weekRow = one(db, 'SELECT overflow FROM pick_weeks WHERE week = ? AND store_slug = ?', stamp, chosen);
  const profile = profiles.find((item) => item.slug === chosen) || null;
  return {
    week: stamp,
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

function presentItem(db, row) {
  const store = listStores(db).find((item) => item.slug === row.store_slug);
  const quote = row.cost_cny > 0 && store ? quoteOffer(row.cost_cny, store) : null;
  let glyphs = [];
  try { glyphs = JSON.parse(row.reasons_json || '[]'); } catch { glyphs = []; }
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
  };
}

export function addOverflow(db, slug, add = 50, now = new Date()) {
  const week = ensureWeek(db, now);
  const profile = storeProfiles(db).find((item) => item.slug === slug);
  if (!profile) throw new Error('Unknown shop.');
  db.prepare(
    `INSERT INTO pick_weeks (week, store_slug, overflow, scorer_version, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(week, store_slug) DO UPDATE SET overflow = overflow + excluded.overflow`,
  ).run(week, slug, Math.round(Number(add) || 50), SCORER_VERSION, now.toISOString());
  return listPicks(db, { store: slug, week, now });
}

export function requestMore(db, { store, season, department, query, limit = 24, now = new Date() } = {}) {
  const week = ensureWeek(db, now);
  const profile = storeProfiles(db).find((item) => item.slug === store);
  if (!profile) throw new Error('Unknown shop.');
  const weekRow = one(db, 'SELECT overflow FROM pick_weeks WHERE week = ? AND store_slug = ?', week, store);
  const cap = profile.quota + (weekRow?.overflow || 0);
  const have = one(db, `SELECT COUNT(*) AS n FROM pick_items WHERE week = ? AND store_slug = ? AND status != 'skipped'`, week, store).n;
  const room = Math.max(0, cap - have);
  const take = Math.min(room, Math.max(1, Math.min(80, Number(limit) || 24)));
  if (!room) return { ...listPicks(db, { store, week, now }), added: 0 };
  const held = new Set(rows(db, 'SELECT source, source_id FROM pick_items WHERE week = ?', week).map((row) => `${row.source}:${row.source_id}`));
  const needle = String(query || '').trim().toLowerCase();
  let ranked = rankCandidates(gather(db), { now, leadWeeks: profile.lead_weeks }).filter((item) => !held.has(`${item.source}:${item.source_id}`));
  if (season) ranked = ranked.filter((item) => item.season === season);
  if (department) ranked = ranked.filter((item) => item.department === department);
  if (needle) ranked = ranked.filter((item) => String(item.title || '').toLowerCase().includes(needle));
  const counts = {};
  for (const row of rows(db, `SELECT store_slug, COUNT(*) AS n FROM pick_items WHERE week = ? AND status != 'skipped' GROUP BY store_slug`, week)) {
    counts[row.store_slug] = row.n;
  }
  const usedFamilies = rows(
    db,
    `SELECT i.family_key, s.market FROM pick_items i JOIN stores s ON s.slug = i.store_slug
     WHERE i.week = ? AND i.status != 'skipped'`,
    week,
  ).map((row) => `${row.market}|${row.family_key}`);
  const assigned = allocate(ranked, [profile], {
    skips: skipSet(db),
    ownKeys: ownKeys(db),
    counts,
    overflow: { [store]: weekRow?.overflow || 0 },
    usedFamilies,
  }).slice(0, take);
  persistAssigned(db, week, assigned, now.toISOString());
  return { ...listPicks(db, { store, week, now }), added: assigned.length };
}

function loadItem(db, id) {
  const row = one(db, 'SELECT * FROM pick_items WHERE id = ?', id);
  if (!row) throw new Error('Pick not found.');
  return row;
}

export function acceptPicks(db, ids, now = new Date()) {
  const accepted = [];
  for (const id of ids) {
    const row = loadItem(db, id);
    if (row.status === 'accepted' && row.candidate_id) {
      accepted.push({ id: row.id, candidate_id: row.candidate_id, idempotent: true });
      continue;
    }
    const shop = listStores(db).find((item) => item.slug === row.store_slug);
    if (!shop) throw new Error('Unknown shop.');
    const supplier = row.source === 'find'
      ? row.product_url
      : `https://pending.sourcing.invalid/spy/${row.source_id}`;
    const { candidate } = putCandidate(db, {
      store: shop.slug,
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
    });
    db.prepare(`UPDATE pick_items SET status = 'accepted', candidate_id = ? WHERE id = ?`).run(candidate.id, row.id);
    accepted.push({ id: row.id, candidate_id: candidate.id, idempotent: false });
  }
  return { accepted, at: now.toISOString() };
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
  const products = rows(
    db,
    `SELECT p.*, s.domain, s.name AS store_name, s.own_slug, s.currency, s.market AS store_market
     FROM spy_products p JOIN spy_stores s ON s.id = p.store_id
     WHERE ${where.join(' AND ')} AND p.status != 'skipped'
     ORDER BY p.first_seen_at DESC, p.id DESC
     LIMIT 2000`,
    ...params,
  ).map((row) => ({
    id: row.id,
    title: row.title,
    product_url: row.product_url,
    image_url: displayImageUrl(row.image_url),
    price: row.price,
    compare_at_price: row.compare_at_price,
    currency: row.currency || '',
    store: row.own_slug,
    store_name: row.store_name,
  }));
  return {
    products,
    shops,
    stores: rows(db, `SELECT id, name, domain, own_slug FROM spy_stores WHERE cohort = 'own' AND enabled = 1 ORDER BY name`),
  };
}
