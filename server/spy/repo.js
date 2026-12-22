import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { putCandidate, listStores } from '../db.js';
import { dataDirectory } from '../media.js';
import { crawlPool, crawlStore, spyLimits } from './crawl.js';
import { crawlOwnAdmin } from './ownAdmin.js';
import { shopifyConfigured } from '../shopifyAuth.js';
import { normalizeDomain } from './parse.js';
import { CLASSIFIER_VERSION, imageFilename, sameProduct, titleSignature } from './signals.js';
import { canonicalSupplierUrl } from '../supplier.js';
import { cleanVariantMap, cleanVariantStock } from '../validate.js';

function nowIso() {
  return new Date().toISOString();
}

function rows(db, sql, ...params) {
  return db.prepare(sql).all(...params).map((row) => ({ ...row }));
}

function one(db, sql, ...params) {
  const row = db.prepare(sql).get(...params);
  return row ? { ...row } : null;
}

export function listSpyStores(db) {
  return rows(db, 'SELECT * FROM spy_stores ORDER BY cohort, name COLLATE NOCASE');
}

export function getSpyStore(db, id) {
  return one(db, 'SELECT * FROM spy_stores WHERE id = ?', id);
}

export function addSpyStores(db, input) {
  const list = Array.isArray(input) ? input : [input];
  const stamp = nowIso();
  const ids = [];
  for (const row of list) {
    const domain = normalizeDomain(row.domain);
    db.prepare(
      `INSERT INTO spy_stores (
        domain, name, cohort, category, market, trustpilot_reviews, own_slug, enabled,
        health, health_detail, best_sellers, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, '', '', '', ?, ?)
      ON CONFLICT(domain) DO UPDATE SET
        name = excluded.name,
        cohort = excluded.cohort,
        category = excluded.category,
        market = excluded.market,
        trustpilot_reviews = excluded.trustpilot_reviews,
        own_slug = CASE WHEN excluded.own_slug != '' THEN excluded.own_slug ELSE spy_stores.own_slug END,
        enabled = 1,
        updated_at = excluded.updated_at`,
    ).run(
      domain,
      String(row.name || domain).slice(0, 120),
      String(row.cohort || '').slice(0, 40),
      String(row.category || '').slice(0, 80),
      String(row.market || '').slice(0, 40),
      row.trustpilot_reviews == null || row.trustpilot_reviews === '' ? null : Number(row.trustpilot_reviews),
      String(row.own_slug || ''),
      stamp,
      stamp,
    );
    ids.push(one(db, 'SELECT id FROM spy_stores WHERE domain = ?', domain).id);
  }
  return ids;
}

export function setOwnStores(db, enabled) {
  const stamp = nowIso();
  if (!enabled) {
    db.prepare(`UPDATE spy_stores SET enabled = 0, updated_at = ? WHERE cohort = 'own'`).run(stamp);
    return listSpyStores(db).filter((store) => store.cohort === 'own');
  }
  for (const shop of listStores(db)) {
    const source = shop.feed_domain || shop.shopify_domain;
    if (!source) continue;
    let domain;
    try { domain = normalizeDomain(source); } catch { continue; }
    addSpyStores(db, [{
      domain,
      name: shop.name,
      cohort: 'own',
      category: shop.niche || '',
      market: shop.market || '',
      own_slug: shop.slug,
    }]);
  }
  return listSpyStores(db).filter((store) => store.cohort === 'own');
}

function previousSnapshot(db, storeId) {
  const run = one(db, 'SELECT id FROM spy_runs WHERE store_id = ? AND health = ? ORDER BY id DESC LIMIT 1', storeId, 'ok');
  if (!run) return null;
  const handles = new Set(rows(db, `SELECT p.handle FROM spy_ranks r JOIN spy_products p ON p.id = r.product_id WHERE r.run_id = ?`, run.id).map((row) => row.handle));
  const best = new Map();
  for (const row of rows(db, `SELECT p.handle, r.rank FROM spy_ranks r JOIN spy_products p ON p.id = r.product_id WHERE r.run_id = ? AND r.list = 'best'`, run.id)) {
    best.set(row.handle, row.rank);
  }
  return { handles, best };
}

export async function refreshSpyStore(db, storeId, options = {}) {
  const store = getSpyStore(db, storeId);
  if (!store) throw new Error('Spy store not found.');
  db.prepare('UPDATE spy_stores SET last_attempt_at = ? WHERE id = ?').run(nowIso(), store.id);
  options.onStart?.(store.id);
  const previous = previousSnapshot(db, store.id);
  const ownShop = store.cohort === 'own' && store.own_slug
    ? listStores(db).find((shop) => shop.slug === store.own_slug)
    : null;
  const viaAdmin = ownShop && !options.publicOnly && shopifyConfigured(ownShop);
  const result = viaAdmin
    ? await crawlOwnAdmin(db, store, ownShop, { fetchImpl: options.adminFetch || options.fetchImpl })
    : await crawlStore(store, { ...options, previous, priceSignals: options.priceSignals === true });
  const stamp = nowIso();
  const run = db.prepare(
    `INSERT INTO spy_runs (store_id, started_at, finished_at, health, best_sellers, request_count, duration_ms, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(store.id, stamp, stamp, result.health, result.best_sellers, result.request_count, result.duration_ms, result.error || '');
  const runId = Number(run.lastInsertRowid);
  const productIds = new Map();
  for (const product of result.products) {
    db.prepare(
      `INSERT INTO spy_products (
        store_id, handle, title, product_url, price, compare_at_price, vendor, product_type, tags_json,
        created_at_shop, published_at, image_url, image_filename, title_signature, season, audience,
        category_path, available, first_seen_at, updated_at,
        class_season, class_department, class_confidence, class_version, class_season_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(store_id, handle) DO UPDATE SET
        title = excluded.title,
        product_url = excluded.product_url,
        price = excluded.price,
        compare_at_price = excluded.compare_at_price,
        vendor = excluded.vendor,
        product_type = excluded.product_type,
        tags_json = excluded.tags_json,
        created_at_shop = excluded.created_at_shop,
        published_at = excluded.published_at,
        image_url = excluded.image_url,
        image_filename = excluded.image_filename,
        title_signature = excluded.title_signature,
        season = CASE WHEN spy_products.class_manual = 1 THEN spy_products.season ELSE excluded.season END,
        audience = CASE WHEN spy_products.class_manual = 1 THEN spy_products.audience ELSE excluded.audience END,
        category_path = CASE WHEN spy_products.class_manual = 1 THEN spy_products.category_path ELSE excluded.category_path END,
        class_season = CASE WHEN spy_products.class_manual = 1 THEN spy_products.class_season ELSE excluded.class_season END,
        class_department = CASE WHEN spy_products.class_manual = 1 THEN spy_products.class_department ELSE excluded.class_department END,
        class_confidence = CASE WHEN spy_products.class_manual = 1 THEN spy_products.class_confidence ELSE excluded.class_confidence END,
        class_version = CASE WHEN spy_products.class_manual = 1 THEN spy_products.class_version ELSE excluded.class_version END,
        class_season_source = CASE WHEN spy_products.class_manual = 1 THEN spy_products.class_season_source ELSE excluded.class_season_source END,
        available = excluded.available,
        updated_at = excluded.updated_at`,
    ).run(
      store.id,
      product.handle,
      product.title,
      product.product_url,
      product.price || '',
      product.compare_at_price || '',
      product.vendor || '',
      product.product_type || '',
      JSON.stringify(product.tags || []),
      product.created_at_shop || '',
      product.published_at || '',
      product.image_url || '',
      product.image_filename || imageFilename(product.image_url),
      product.title_signature || titleSignature(product.title),
      product.season || 'all',
      product.audience || 'general',
      product.category_path || '',
      product.available === false ? 0 : 1,
      stamp,
      stamp,
      product.class_season || 'evergreen',
      product.class_department || 'misc',
      product.class_confidence || 'low',
      product.class_version || 1,
      product.class_season_source || '',
    );
    const saved = one(db, 'SELECT id FROM spy_products WHERE store_id = ? AND handle = ?', store.id, product.handle);
    productIds.set(product.handle, saved.id);
    if (product.bestRank) {
      db.prepare('INSERT INTO spy_ranks (run_id, product_id, list, rank) VALUES (?, ?, ?, ?)').run(runId, saved.id, 'best', product.bestRank);
    }
    if (product.newestRank) {
      db.prepare('INSERT INTO spy_ranks (run_id, product_id, list, rank) VALUES (?, ?, ?, ?)').run(runId, saved.id, 'new', product.newestRank);
    }
  }
  for (const signal of result.signals) {
    const productId = productIds.get(signal.handle);
    if (!productId) continue;
    db.prepare(
      `INSERT INTO spy_signals (product_id, store_id, run_id, kind, score, detail, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(productId, store.id, runId, signal.kind, signal.score, signal.detail, stamp);
  }
  for (const product of result.products) {
    const productId = productIds.get(product.handle);
    if (!productId) continue;
    if (!product.image_filename && !product.title_signature) continue;
    const others = rows(
      db,
      `SELECT id, store_id, title, image_url, title_signature, image_filename FROM spy_products
       WHERE store_id != ?
         AND ((? != '' AND image_filename = ?) OR (? != '' AND title_signature = ?))
       LIMIT 20`,
      store.id,
      product.image_filename || '',
      product.image_filename || '',
      product.title_signature || '',
      product.title_signature || '',
    );
    if (!others.some((other) => sameProduct(product, other))) continue;
    const already = one(db, `SELECT id FROM spy_signals WHERE product_id = ? AND kind = 'cross_store' AND run_id = ?`, productId, runId);
    if (already) continue;
    db.prepare(
      `INSERT INTO spy_signals (product_id, store_id, run_id, kind, score, detail, detected_at) VALUES (?, ?, ?, 'cross_store', 60, ?, ?)`,
    ).run(productId, store.id, runId, 'Same product seen on another watched store.', stamp);
  }
  const catalogued = result.health === 'ok' ? 1 : 0;
  db.prepare(
    `UPDATE spy_stores SET health = ?, health_detail = ?, best_sellers = ?, last_fetch_at = ?, last_duration_ms = ?, last_request_count = ?, updated_at = ?,
      currency = CASE WHEN ? != '' THEN ? ELSE currency END,
      baseline_at = CASE WHEN ? = 1 AND (baseline_at IS NULL OR baseline_at = '') THEN ? ELSE baseline_at END,
      catalog_fetches = catalog_fetches + ?
     WHERE id = ?`,
  ).run(
    result.health,
    result.health_detail,
    result.best_sellers,
    stamp,
    result.duration_ms,
    result.request_count,
    stamp,
    result.currency || '',
    result.currency || '',
    catalogued,
    stamp,
    catalogued,
    store.id,
  );
  pruneRuns(db, store.id);
  return { store: getSpyStore(db, store.id), run_id: runId, products: result.products.length, signals: result.signals.length };
}

// R107: small landscape DB — keep the last 6 runs' ranks per store (current lists
// + ~6 weeks of trend) and 120 days of signals. Products themselves are kept.
export const KEEP_RUNS = 6;
const SIGNAL_DAYS = 120;

export function pruneRuns(db, storeId, now = new Date()) {
  const cutoff = new Date(now.getTime() - SIGNAL_DAYS * 86400000).toISOString();
  db.prepare('DELETE FROM spy_signals WHERE store_id = ? AND detected_at < ?').run(storeId, cutoff);
  const keep = rows(db, `SELECT id FROM spy_runs WHERE store_id = ? ORDER BY id DESC LIMIT ${KEEP_RUNS}`, storeId).map((row) => row.id);
  if (keep.length < KEEP_RUNS) return;
  const placeholders = keep.map(() => '?').join(',');
  db.prepare(`DELETE FROM spy_ranks WHERE run_id IN (SELECT id FROM spy_runs WHERE store_id = ? AND id NOT IN (${placeholders}))`).run(storeId, ...keep);
  db.prepare(`DELETE FROM spy_runs WHERE store_id = ? AND id NOT IN (${placeholders})`).run(storeId, ...keep);
}

let chain = Promise.resolve();

export function enqueueSpyRefresh(db, storeId, options) {
  const job = chain.then(() => refreshSpyStore(db, storeId, options));
  chain = job.catch(() => {});
  return job;
}

export async function refreshUncrawledStores(db, options = {}) {
  const stores = rows(db, `SELECT * FROM spy_stores WHERE enabled = 1 AND cohort != 'own' AND (last_fetch_at IS NULL OR last_fetch_at = '') ORDER BY id`);
  return crawlPool(stores, (store) => refreshSpyStore(db, store.id, options).catch((error) => ({
    store_id: store.id,
    error: String(error.message || error),
  })), options.concurrency ?? 1);
}

export async function refreshEnabledStores(db, options = {}) {
  const stores = rows(db, 'SELECT * FROM spy_stores WHERE enabled = 1 ORDER BY id');
  const limits = spyLimits();
  return crawlPool(stores, (store) => refreshSpyStore(db, store.id, options).catch((error) => ({
    store_id: store.id,
    error: String(error.message || error),
  })), options.concurrency || limits.concurrency);
}

export function mondayOf(date = new Date()) {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() - day + 1);
  return utc.toISOString().slice(0, 10);
}

const MARKET_CURRENCY = {
  US: 'USD', USA: 'USD', GB: 'GBP', UK: 'GBP', DE: 'EUR', AU: 'AUD', NL: 'EUR', CH: 'CHF', CA: 'CAD', EU: 'EUR',
};

export function currencyForMarket(market) {
  const token = String(market || '').toUpperCase().split(/[^A-Z]+/).find(Boolean) || '';
  return MARKET_CURRENCY[token] || '';
}

export function displayImageUrl(url) {
  const value = String(url || '').trim();
  if (!/^https?:\/\//i.test(value)) return value;
  try {
    const parsed = new URL(value);
    const shopify = /(^|\.)cdn\.shopify\.com$/i.test(parsed.hostname) || parsed.pathname.includes('/cdn/shop/');
    if (!shopify) return value;
    parsed.searchParams.set('width', '480');
    return parsed.toString();
  } catch {
    return value;
  }
}

function feedWhere(query, { dropClass = false } = {}) {
  const where = [];
  const params = [];
  if (!query.includeSkipped) where.push(`p.status != 'skipped'`);
  if (!query.includeOwn) where.push(`s.cohort != 'own'`);
  if (query.store) {
    where.push('s.id = ?');
    params.push(Number(query.store));
  }
  if (query.cohort) {
    where.push('s.cohort = ?');
    params.push(query.cohort);
  }
  if (!dropClass && query.department) {
    where.push('p.class_department = ?');
    params.push(query.department);
  } else if (!dropClass && query.audience) {
    where.push('p.audience = ?');
    params.push(query.audience);
  }
  const season = String(query.season || '');
  if (!dropClass && (season === 'winter' || season === 'summer' || season === 'evergreen')) {
    where.push('p.class_season = ?');
    params.push(season);
  } else if (!dropClass && season === 'fw') {
    where.push(`(p.class_season IN ('winter', 'evergreen') OR (p.class_season = '' AND p.season IN ('fw', 'all')))`);
  } else if (!dropClass && season === 'ss') {
    where.push(`(p.class_season = 'summer' OR (p.class_season = '' AND p.season = 'ss'))`);
  } else if (!dropClass && season && season !== 'all-seasons') {
    where.push('p.season = ?');
    params.push(season);
  }
  if (query.from) {
    where.push('p.first_seen_at >= ?');
    params.push(query.from);
  }
  if (query.to) {
    where.push('p.first_seen_at <= ?');
    params.push(query.to);
  }
  if (query.signal) {
    where.push('EXISTS (SELECT 1 FROM spy_signals sg WHERE sg.product_id = p.id AND sg.kind = ?)');
    params.push(query.signal);
  }
  if (query.week) {
    where.push('p.first_seen_at >= ?');
    params.push(`${mondayOf()}T00:00:00.000Z`);
  }
  return { whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

function facetCounts(db, tab, whereSql, params) {
  const fromSql = 'FROM spy_products p JOIN spy_stores s ON s.id = p.store_id';
  const ranked = tab === 'bestsellers'
    ? `WITH latest AS (SELECT store_id, MAX(id) AS run_id FROM spy_runs GROUP BY store_id)
       SELECT __COL__ AS k, COUNT(*) AS n ${fromSql}
       JOIN spy_ranks r ON r.product_id = p.id AND r.list = 'best'
       JOIN latest ON latest.run_id = r.run_id AND latest.store_id = p.store_id
       ${whereSql} GROUP BY __COL__`
    : `SELECT __COL__ AS k, COUNT(*) AS n ${fromSql} ${whereSql} GROUP BY __COL__`;
  const season = { winter: 0, summer: 0, evergreen: 0 };
  const department = { women: 0, men: 0, home: 0, misc: 0 };
  for (const row of rows(db, ranked.replaceAll('__COL__', 'p.class_season'), ...params)) {
    if (row.k in season) season[row.k] = row.n;
  }
  for (const row of rows(db, ranked.replaceAll('__COL__', 'p.class_department'), ...params)) {
    if (row.k in department) department[row.k] = row.n;
  }
  return { season, department };
}

export function listSpyFeed(db, query = {}) {
  const tab = ['bestsellers', 'recent', 'all'].includes(query.tab) ? query.tab : 'all';
  const limit = Math.min(60, Math.max(1, Number(query.limit) || 48));
  const page = Math.max(1, Number(query.page) || 1);
  const { whereSql, params } = feedWhere(query);
  const facets = facetCounts(db, tab, feedWhere(query, { dropClass: true }).whereSql, feedWhere(query, { dropClass: true }).params);
  const fromSql = 'FROM spy_products p JOIN spy_stores s ON s.id = p.store_id';
  // In a store, "total" is that store's feed size, not the whole Spy feed.
  const total = query.store
    ? one(db, `SELECT COUNT(*) AS n FROM spy_products WHERE status != 'skipped' AND store_id = ?`, Number(query.store)).n
    : one(db, `SELECT COUNT(*) AS n FROM spy_products WHERE status != 'skipped'`).n;
  const select = `SELECT p.*, s.domain, s.name AS store_name, s.cohort, s.category AS store_category,
      s.market AS store_market, s.currency, s.health, s.best_sellers, s.baseline_at, s.catalog_fetches`;

  if (tab === 'bestsellers') {
    const ranked = `
      WITH latest AS (SELECT store_id, MAX(id) AS run_id FROM spy_runs GROUP BY store_id)
      ${select}, r.rank AS best_rank
      ${fromSql}
      JOIN spy_ranks r ON r.product_id = p.id AND r.list = 'best'
      JOIN latest ON latest.run_id = r.run_id AND latest.store_id = p.store_id
      ${whereSql}
      ORDER BY r.rank ASC, p.id ASC
      LIMIT 200`;
    const products = rows(db, ranked, ...params).map(publicProduct);
    const filtered = one(
      db,
      `WITH latest AS (SELECT store_id, MAX(id) AS run_id FROM spy_runs GROUP BY store_id)
       SELECT COUNT(*) AS n ${fromSql}
       JOIN spy_ranks r ON r.product_id = p.id AND r.list = 'best'
       JOIN latest ON latest.run_id = r.run_id AND latest.store_id = p.store_id
       ${whereSql}`,
      ...params,
    ).n;
    return { products, total, filtered, page: 1, pages: 1, limit: 200, tab, facets };
  }

  if (tab === 'recent') {
    const products = rows(
      db,
      `${select},
        (SELECT rank FROM spy_ranks r WHERE r.product_id = p.id AND r.list = 'best' ORDER BY r.id DESC LIMIT 1) AS best_rank
       ${fromSql} ${whereSql}
       ORDER BY p.created_at_shop DESC, p.id DESC
       LIMIT 200`,
      ...params,
    ).map(publicProduct);
    const filtered = one(db, `SELECT COUNT(*) AS n ${fromSql} ${whereSql}`, ...params).n;
    return { products, total, filtered, page: 1, pages: 1, limit: 200, tab, facets };
  }

  const filtered = one(db, `SELECT COUNT(*) AS n ${fromSql} ${whereSql}`, ...params).n;
  const pages = Math.max(1, Math.ceil(filtered / limit));
  const safePage = Math.min(page, pages);
  const products = rows(
    db,
    `${select},
      (SELECT rank FROM spy_ranks r WHERE r.product_id = p.id AND r.list = 'best' ORDER BY r.id DESC LIMIT 1) AS best_rank
     ${fromSql} ${whereSql}
     ORDER BY p.first_seen_at DESC, p.id DESC
     LIMIT ? OFFSET ?`,
    ...params,
    limit,
    (safePage - 1) * limit,
  ).map(publicProduct);
  return { products, total, filtered, page: safePage, pages, limit, tab, facets };
}

export function listSpySignals(db, query = {}) {
  const where = [];
  const params = [];
  if (query.since) {
    where.push('sg.detected_at >= ?');
    params.push(query.since);
  }
  if (query.cohort) {
    where.push('s.cohort = ?');
    params.push(query.cohort);
  }
  if (query.season === 'fw') where.push(`p.season IN ('fw', 'all')`);
  else if (query.season) {
    where.push('p.season = ?');
    params.push(query.season);
  }
  const sql = `
    SELECT sg.*, p.title, p.handle, p.product_url, p.price, p.compare_at_price, p.image_url, p.season,
      p.audience, p.category_path, p.thumb_token, s.domain, s.name AS store_name, s.cohort
    FROM spy_signals sg
    JOIN spy_products p ON p.id = sg.product_id
    JOIN spy_stores s ON s.id = sg.store_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY sg.score DESC, sg.detected_at DESC
    LIMIT 300`;
  return rows(db, sql, ...params);
}

// R96: new = first seen after the store's baseline crawl, within the last 7 days.
function isNewProduct(row) {
  if (!(Number(row.catalog_fetches) >= 2) || !row.first_seen_at) return false;
  if (row.first_seen_at <= String(row.baseline_at || '')) return false;
  return Date.parse(row.first_seen_at) >= Date.now() - 7 * 24 * 60 * 60 * 1000;
}

function publicProduct(row) {
  return {
    id: row.id,
    store_id: row.store_id,
    domain: row.domain,
    store_name: row.store_name,
    cohort: row.cohort,
    health: row.health,
    best_sellers: row.best_sellers,
    handle: row.handle,
    title: row.title,
    product_url: row.product_url,
    price: row.price,
    compare_at_price: row.compare_at_price,
    vendor: row.vendor,
    product_type: row.product_type,
    tags: JSON.parse(row.tags_json || '[]'),
    created_at_shop: row.created_at_shop,
    published_at: row.published_at,
    image_url: displayImageUrl(row.image_url),
    remote_image_url: row.image_url,
    currency: row.currency || currencyForMarket(row.store_market),
    season: row.season,
    audience: row.audience,
    class_season: row.class_season || (row.season === 'fw' ? 'winter' : row.season === 'ss' ? 'summer' : 'evergreen'),
    class_department: row.class_department || (row.audience === 'women' || row.audience === 'men' || row.audience === 'home' ? row.audience : 'misc'),
    class_confidence: row.class_confidence || 'low',
    class_manual: Boolean(row.class_manual),
    category_path: row.category_path,
    starred: Boolean(row.starred),
    status: row.status,
    best_rank: row.best_rank,
    signal_kind: row.signal_kind,
    signal_score: row.signal_score,
    signal_detail: row.signal_detail,
    signal_at: row.signal_at,
    first_seen_at: row.first_seen_at,
    is_new: isNewProduct(row),
  };
}

export function setSpyProductStatus(db, id, status) {
  if (!['new', 'approved', 'skipped'].includes(status)) throw new Error('Status must be new, approved, or skipped.');
  db.prepare('UPDATE spy_products SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), id);
  return one(db, 'SELECT * FROM spy_products WHERE id = ?', id);
}

export async function cacheSpyThumbnail(db, product) {
  if (product.thumb_token) return product.thumb_token;
  if (!product.image_url) return '';
  const response = await fetch(product.image_url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) return '';
  const bytes = Buffer.from(await response.arrayBuffer());
  let quality = 55;
  let webp = await sharp(bytes, { failOn: 'none' }).resize(320, 320, { fit: 'cover' }).webp({ quality }).toBuffer();
  while (webp.length > 20 * 1024 && quality > 25) {
    quality -= 10;
    webp = await sharp(bytes, { failOn: 'none' }).resize(280, 280, { fit: 'cover' }).webp({ quality }).toBuffer();
  }
  const token = randomBytes(12).toString('hex');
  const dir = path.join(dataDirectory(), 'spy-thumbs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${token}.webp`), webp);
  db.prepare('UPDATE spy_products SET thumb_token = ?, updated_at = ? WHERE id = ?').run(token, nowIso(), product.id);
  return token;
}

export function spyThumbPath(token) {
  if (!/^[a-f0-9]{24}$/.test(String(token || ''))) return '';
  const file = path.join(dataDirectory(), 'spy-thumbs', `${token}.webp`);
  return fs.existsSync(file) ? file : '';
}

export async function approveSpyProduct(db, productId, shopSlug) {
  const product = one(db, 'SELECT p.*, s.name AS store_name, s.domain FROM spy_products p JOIN spy_stores s ON s.id = p.store_id WHERE p.id = ?', productId);
  if (!product) throw new Error('Spy product not found.');
  const shop = listStores(db).find((store) => store.slug === shopSlug);
  if (!shop) throw new Error(`Unknown shop "${shopSlug}".`);
  let token = '';
  try { token = await cacheSpyThumbnail(db, product); } catch { token = ''; }
  const image = token ? `/spy-img/${token}` : product.image_url;
  const { candidate, created } = putCandidate(db, {
    store: shop.slug,
    supplier_url: `https://pending.sourcing.invalid/spy/${product.id}`,
    supplier_image_url: image,
    supplier_images: image ? [image] : [],
    cost_cny: 0,
    cost_currency: 'CNY',
    keyword_title: product.title.slice(0, 300),
    variant_map: {},
    size_chart_url: '',
    aspect_ratio: '4:5',
    margin_pct: 55,
    keyword_volume: null,
    trend_score: null,
    notes: `Approved from Spy (${product.store_name}). Supplier still needs a 1688 link.`,
    category: product.audience === 'home' ? 'Home' : 'Apparel',
    competitor_url: product.product_url,
    competitor_price: Number(product.price) || null,
    category_path: product.category_path || '',
    week_tag: isoWeek(new Date()),
    generate_images: false,
    background_key: '',
    variant_stock: [],
  });
  db.prepare(`UPDATE spy_products SET status = 'approved', updated_at = ? WHERE id = ?`).run(nowIso(), product.id);
  return { candidate, created, product_id: product.id };
}

function isoWeek(date) {
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((utc - yearStart) / 86400000) + 1) / 7);
  return `${utc.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

const SEASONS = new Set(['winter', 'summer', 'evergreen']);
const DEPARTMENTS = new Set(['women', 'men', 'home', 'misc']);

export function overrideSpyClass(db, id, input = {}) {
  const season = String(input.season || '');
  const department = String(input.department || '');
  if (!SEASONS.has(season) || !DEPARTMENTS.has(department)) {
    throw new Error('Season must be winter, summer, or evergreen. Department must be women, men, home, or misc.');
  }
  const product = one(db, 'SELECT id FROM spy_products WHERE id = ?', id);
  if (!product) throw new Error('Spy product not found.');
  const audience = department === 'misc' ? 'general' : department;
  const legacy = season === 'winter' ? 'fw' : season === 'summer' ? 'ss' : 'all';
  const category = department === 'women' ? 'WOMEN>CLOTHING' : department === 'men' ? 'MEN>CLOTHING' : department === 'home' ? 'MISC>ALL' : '';
  db.prepare(
    `UPDATE spy_products
     SET class_season = ?, class_department = ?, class_confidence = 'high', class_manual = 1, class_version = ?,
         season = ?, audience = ?, category_path = ?, updated_at = ?
     WHERE id = ?`,
  ).run(season, department, CLASSIFIER_VERSION, legacy, audience, category, nowIso(), id);
  return one(db, 'SELECT * FROM spy_products WHERE id = ?', id);
}

function hostOf(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return raw.replace(/^www\./, '').toLowerCase();
  }
}

export function addSpySupplier(db, input = {}) {
  let url;
  try { url = new URL(String(input.shop_url || '').trim()); } catch { throw new Error('Supplier shop URL is not a valid URL.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Supplier shop URL must be http or https.');
  const shop = `${url.origin}${url.pathname}`.replace(/\/$/, '') || url.origin;
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  const note = input.note == null ? null : String(input.note).slice(0, 500);
  const category = input.category == null ? null : String(input.category).slice(0, 80);
  const existing = one(db, 'SELECT * FROM spy_suppliers WHERE host = ?', host);
  if (existing) {
    db.prepare('UPDATE spy_suppliers SET note = ?, category = ? WHERE id = ?').run(
      note == null ? existing.note : note,
      category == null ? existing.category || '' : category,
      existing.id,
    );
    return { ...one(db, 'SELECT * FROM spy_suppliers WHERE id = ?', existing.id), created: false };
  }
  db.prepare(
    `INSERT INTO spy_suppliers (shop_url, host, note, category, created_at) VALUES (?, ?, ?, ?, ?)`,
  ).run(shop, host, note || '', category || '', nowIso());
  return { ...one(db, 'SELECT * FROM spy_suppliers WHERE host = ?', host), created: true };
}

export function addSpySuppliers(db, inputs) {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  if (!list.length) throw new Error('Send a shop_url or an array of suppliers.');
  if (list.length > 200) throw new Error('At most 200 suppliers per request.');
  db.exec('BEGIN');
  try {
    const suppliers = list.map((input) => addSpySupplier(db, input || {}));
    db.exec('COMMIT');
    return suppliers;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function removeSpySupplier(db, id) {
  const row = one(db, 'SELECT * FROM spy_suppliers WHERE id = ?', id);
  if (!row) throw new Error('Supplier not found.');
  db.prepare('DELETE FROM spy_finds WHERE supplier_id = ? AND status = ?').run(id, 'new');
  db.prepare('DELETE FROM spy_suppliers WHERE id = ?').run(id);
  return { ok: true };
}

export function listSpySuppliers(db) {
  return rows(db, 'SELECT * FROM spy_suppliers ORDER BY created_at DESC, id DESC');
}

function resolveSupplier(db, { supplier_ref, offer_url }) {
  const ref = String(supplier_ref || '').trim();
  if (/^\d+$/.test(ref)) {
    const byId = one(db, 'SELECT * FROM spy_suppliers WHERE id = ?', Number(ref));
    if (byId) return byId;
  }
  if (ref) {
    const host = hostOf(ref);
    const byHost = one(db, 'SELECT * FROM spy_suppliers WHERE host = ? OR shop_url = ?', host, ref.replace(/\/$/, ''));
    if (byHost) return byHost;
  }
  const offerHost = hostOf(offer_url);
  if (!offerHost) return null;
  return one(db, 'SELECT * FROM spy_suppliers WHERE host = ?', offerHost);
}

function classFromFind(input) {
  const seasonRaw = String(input.season || '').toLowerCase();
  const deptRaw = String(input.department || '').toLowerCase();
  const season = seasonRaw === 'fw' ? 'winter' : seasonRaw === 'ss' ? 'summer' : seasonRaw === 'all' ? 'evergreen' : seasonRaw;
  const department = deptRaw === 'general' ? 'misc' : deptRaw;
  const seasonHit = SEASONS.has(season) && seasonRaw !== '';
  const deptHit = DEPARTMENTS.has(department) && deptRaw !== '' && deptRaw !== 'general';
  return {
    season: SEASONS.has(season) ? season : 'evergreen',
    department: DEPARTMENTS.has(department) ? department : 'misc',
    confidence: seasonHit && deptHit ? 'high' : 'low',
  };
}

function jsonOr(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value;
}

function cleanSizeTable(input) {
  if (input == null || input === '') return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('size_table must be an object.');
  const unitRaw = String(input.unit || 'cm').toLowerCase();
  const unit = unitRaw === 'inch' || unitRaw === 'inches' ? 'in' : unitRaw;
  if (unit !== 'cm' && unit !== 'in') throw new Error('size_table.unit must be cm or in.');
  if (!Array.isArray(input.rows)) throw new Error('size_table.rows must be an array.');
  if (input.rows.length > 40) throw new Error('size_table.rows supports at most 40 sizes.');
  const rows = input.rows.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`size_table.rows[${index}] must be an object.`);
    const out = {};
    for (const [key, value] of Object.entries(row)) {
      const name = String(key).trim().slice(0, 24);
      if (!name) continue;
      out[name] = typeof value === 'number' && Number.isFinite(value) ? value : String(value ?? '').slice(0, 40);
    }
    return out;
  });
  return { unit, rows };
}

function optionalUrl(value, label) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let url;
  try { url = new URL(raw); } catch { throw new Error(`${label} is not a valid URL.`); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`${label} must be http or https.`);
  return raw.slice(0, 2000);
}

function presentFind(row) {
  if (!row) return null;
  return {
    id: row.id,
    supplier_id: row.supplier_id,
    offer_url: row.offer_url,
    image_url: row.image_url,
    price_cny: row.price_cny,
    title: row.title,
    season: row.season,
    department: row.department,
    confidence: row.confidence,
    supplier_ref: row.supplier_ref,
    status: row.status,
    candidate_id: row.candidate_id,
    created_at: row.created_at,
    shop_url: row.shop_url,
    host: row.host,
    note: row.note,
    sort_source: row.sort_source || '',
    sales_30d: row.sales_30d,
    sales_30d_label: 'supplier-reported',
    variant_map: jsonOr(row.variant_map_json, {}),
    variant_stock: jsonOr(row.variant_stock_json, []),
    size_chart_image_url: row.size_chart_image_url || '',
    size_table: jsonOr(row.size_table_json, null),
    sizing_ok: Boolean(row.sizing_ok),
    sizing_note: row.sizing_note || '',
    min_order: row.min_order,
    ship_hours: row.ship_hours,
    tokens_used: row.tokens_used,
    notes: row.notes || '',
  };
}

export function addSpyFind(db, input = {}) {
  if (!String(input.supplier_ref || '').trim()) throw new Error('supplier_ref is required.');
  let offerUrl;
  try { offerUrl = canonicalSupplierUrl(input.offer_url || input.supplier_offer_url || ''); } catch {
    throw new Error('Offer URL is not a valid URL.');
  }
  const preExisting = one(db, 'SELECT id FROM spy_finds WHERE offer_url = ?', offerUrl);
  const imageRaw = optionalUrl(input.image_url, 'Image URL');
  const chartRaw = optionalUrl(input.size_chart_image_url, 'size_chart_image_url');
  const supplier = resolveSupplier(db, { supplier_ref: input.supplier_ref, offer_url: offerUrl });
  if (!supplier) throw new Error('Find must belong to a saved supplier. Add the shop first, then pass its id or host as supplier_ref.');
  const listing = classFromFind(input);
  const price = input.price_cny == null || input.price_cny === '' ? null : Number(input.price_cny);
  if (price != null && !Number.isFinite(price)) throw new Error('price_cny must be a number.');
  const sales = input.sales_30d == null || input.sales_30d === '' ? null : Number(input.sales_30d);
  if (sales != null && !Number.isFinite(sales)) throw new Error('sales_30d must be a number. It is supplier-reported.');
  const sort = String(input.sort_source || '').toLowerCase();
  if (sort && !['comprehensive', 'sales', 'newest'].includes(sort)) {
    throw new Error('sort_source must be comprehensive, sales, or newest.');
  }
  const variantMap = cleanVariantMap(input.variant_map);
  const variantStock = cleanVariantStock(input.variant_stock);
  const sizeTable = cleanSizeTable(input.size_table);
  const minOrder = input.min_order == null || input.min_order === '' ? null : Math.round(Number(input.min_order));
  if (minOrder != null && !Number.isFinite(minOrder)) throw new Error('min_order must be a number.');
  const shipHours = input.ship_hours == null || input.ship_hours === '' ? null : Math.round(Number(input.ship_hours));
  if (shipHours != null && !Number.isFinite(shipHours)) throw new Error('ship_hours must be a number.');
  const tokens = input.tokens_used == null || input.tokens_used === '' ? null : Math.round(Number(input.tokens_used));
  if (tokens != null && !Number.isFinite(tokens)) throw new Error('tokens_used must be an integer.');
  const title = String(input.title || '').slice(0, 300);
  const ref = String(input.supplier_ref).slice(0, 200);
  const sizingOk = input.sizing_ok === true || input.sizing_ok === 1 || input.sizing_ok === '1' || input.sizing_ok === 'true';
  db.prepare(
    `INSERT INTO spy_finds (
      supplier_id, offer_url, image_url, price_cny, title, season, department, confidence, supplier_ref, status, created_at,
      sort_source, sales_30d, variant_map_json, variant_stock_json, size_chart_image_url, size_table_json,
      sizing_ok, sizing_note, min_order, ship_hours, tokens_used, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(offer_url) DO UPDATE SET
      image_url = excluded.image_url,
      price_cny = excluded.price_cny,
      title = excluded.title,
      season = excluded.season,
      department = excluded.department,
      confidence = excluded.confidence,
      supplier_ref = excluded.supplier_ref,
      sort_source = excluded.sort_source,
      sales_30d = excluded.sales_30d,
      variant_map_json = excluded.variant_map_json,
      variant_stock_json = excluded.variant_stock_json,
      size_chart_image_url = excluded.size_chart_image_url,
      size_table_json = excluded.size_table_json,
      sizing_ok = excluded.sizing_ok,
      sizing_note = excluded.sizing_note,
      min_order = excluded.min_order,
      ship_hours = excluded.ship_hours,
      tokens_used = excluded.tokens_used,
      notes = excluded.notes`,
  ).run(
    supplier.id,
    offerUrl,
    imageRaw,
    price,
    title,
    listing.season,
    listing.department,
    listing.confidence,
    ref,
    nowIso(),
    sort,
    sales,
    JSON.stringify(variantMap),
    JSON.stringify(variantStock),
    chartRaw,
    sizeTable ? JSON.stringify(sizeTable) : '',
    sizingOk ? 1 : 0,
    String(input.sizing_note || '').slice(0, 500),
    minOrder,
    shipHours,
    tokens,
    String(input.notes || '').slice(0, 1000),
  );
  const find = presentFind(one(
    db,
    `SELECT f.*, s.shop_url, s.host, s.note
     FROM spy_finds f JOIN spy_suppliers s ON s.id = f.supplier_id
     WHERE f.offer_url = ?`,
    offerUrl,
  ));
  find.created = !preExisting;
  return find;
}

export function addSpyFinds(db, inputs) {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  if (!list.length) throw new Error('Send an offer_url or an array of finds.');
  if (list.length > 200) throw new Error('At most 200 finds per request.');
  db.exec('BEGIN');
  try {
    const finds = list.map((input) => addSpyFind(db, input || {}));
    db.exec('COMMIT');
    const added = finds.filter((f) => f.created).length;
    const updated = finds.filter((f) => !f.created).length;
    return { finds, added, updated };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function listSpyFinds(db, query = {}) {
  const where = [];
  const params = [];
  const status = String(query.status || '');
  if (status && status !== 'all') {
    where.push('f.status = ?');
    params.push(status);
  }
  const sortSource = String(query.sort_source || '');
  if (sortSource === 'newest') {
    where.push("f.sort_source = 'newest'");
  } else if (sortSource === 'sales') {
    where.push("f.sort_source = 'sales'");
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return rows(
    db,
    `SELECT f.*, s.shop_url, s.host, s.note
     FROM spy_finds f JOIN spy_suppliers s ON s.id = f.supplier_id
     ${whereSql}
     ORDER BY f.created_at DESC, f.id DESC
     LIMIT 200`,
    ...params,
  ).map(presentFind);
}

export function setFindStatus(db, id, status) {
  if (!['new', 'imported', 'dismissed'].includes(status)) throw new Error('Status must be new, imported, or dismissed.');
  const info = db.prepare('UPDATE spy_finds SET status = ? WHERE id = ?').run(status, id);
  if (!info.changes) throw new Error('Find not found.');
  // Fix 5: when a find is imported or dismissed, mark any open pick_items row that
  // references this find (source='find', source_id=id) as skipped so it never
  // reappears on the shelf.
  if (status === 'imported' || status === 'dismissed') {
    db.prepare(
      `UPDATE pick_items SET status = 'skipped' WHERE source = 'find' AND source_id = ? AND status = 'open'`,
    ).run(id);
  }
  return one(db, `SELECT f.*, s.shop_url, s.host, s.note FROM spy_finds f JOIN spy_suppliers s ON s.id = f.supplier_id WHERE f.id = ?`, id);
}

export function importSpyFind(db, id, shopSlug) {
  const find = one(
    db,
    `SELECT f.*, s.shop_url, s.note FROM spy_finds f JOIN spy_suppliers s ON s.id = f.supplier_id WHERE f.id = ?`,
    id,
  );
  if (!find) throw new Error('Find not found.');
  const shop = listStores(db).find((store) => store.slug === shopSlug);
  if (!shop) throw new Error(`Unknown shop "${shopSlug}".`);
  const path = find.department === 'women' ? 'WOMEN>CLOTHING' : find.department === 'men' ? 'MEN>CLOTHING' : find.department === 'home' ? 'MISC>ALL' : '';
  const variantMap = cleanVariantMap(jsonOr(find.variant_map_json, {}));
  const variantStock = cleanVariantStock(jsonOr(find.variant_stock_json, [])).filter((row) => !row.oos && row.qty !== 0);
  const sizeTable = jsonOr(find.size_table_json, null);
  const noteBits = [
    `Weekly 1688 find from ${find.shop_url}.`,
    find.note ? find.note : '',
    find.notes || '',
    find.sizing_note || '',
  ].filter(Boolean);
  const { candidate, created } = putCandidate(db, {
    store: shop.slug,
    supplier_url: find.offer_url,
    supplier_image_url: find.image_url,
    supplier_images: find.image_url ? [find.image_url] : [],
    cost_cny: find.price_cny || 0,
    cost_currency: 'CNY',
    keyword_title: (find.title || '1688 find').slice(0, 300),
    variant_map: variantMap,
    size_chart_url: find.size_chart_image_url || '',
    aspect_ratio: '4:5',
    margin_pct: 55,
    keyword_volume: null,
    trend_score: null,
    notes: noteBits.join(' '),
    category: find.department === 'home' ? 'Home' : 'Apparel',
    competitor_url: '',
    competitor_price: null,
    category_path: path,
    week_tag: isoWeek(new Date()),
    generate_images: false,
    background_key: '',
    variant_stock: variantStock,
  });
  if (sizeTable) {
    db.prepare('UPDATE candidates SET size_table_json = ? WHERE id = ?').run(JSON.stringify(sizeTable), candidate.id);
  }
  db.prepare(`UPDATE spy_finds SET status = 'imported', candidate_id = ? WHERE id = ?`).run(candidate.id, find.id);
  // Fix 5: also skip the open pick_items row for this find so it doesn't reappear.
  db.prepare(
    `UPDATE pick_items SET status = 'skipped' WHERE source = 'find' AND source_id = ? AND status = 'open'`,
  ).run(find.id);
  return { candidate, created, find_id: find.id };
}

export function parseStoreCsv(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const start = /^cohort,/i.test(lines[0] || '') ? 1 : 0;
  return lines.slice(start).map((line) => {
    const cells = splitCsv(line);
    return {
      cohort: cells[0] || '',
      domain: cells[1] || '',
      name: cells[2] || '',
      category: cells[3] || '',
      market: cells[4] || '',
      trustpilot_reviews: cells[5] === undefined || cells[5] === '' ? null : Number(cells[5]),
    };
  }).filter((row) => row.domain);
}

function splitCsv(line) {
  const cells = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      quoted = !quoted;
    } else if (char === ',' && !quoted) {
      cells.push(current.trim());
      current = '';
    } else current += char;
  }
  cells.push(current.trim());
  return cells;
}
