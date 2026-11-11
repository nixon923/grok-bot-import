import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { putCandidate, listStores } from '../db.js';
import { dataDirectory } from '../media.js';
import { crawlPool, crawlStore, spyLimits } from './crawl.js';
import { normalizeDomain } from './parse.js';
import { CLASSIFIER_VERSION, imageFilename, sameProduct, titleSignature } from './signals.js';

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
    if (!shop.shopify_domain) continue;
    let domain;
    try { domain = normalizeDomain(shop.shopify_domain); } catch { continue; }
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
  const previous = previousSnapshot(db, store.id);
  const result = await crawlStore(store, { ...options, previous, priceSignals: options.priceSignals === true });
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
        class_season, class_department, class_confidence, class_version
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
  db.prepare(
    `UPDATE spy_stores SET health = ?, health_detail = ?, best_sellers = ?, last_fetch_at = ?, last_duration_ms = ?, last_request_count = ?, updated_at = ?,
      currency = CASE WHEN ? != '' THEN ? ELSE currency END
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
    store.id,
  );
  pruneRuns(db, store.id);
  return { store: getSpyStore(db, store.id), run_id: runId, products: result.products.length, signals: result.signals.length };
}

function pruneRuns(db, storeId) {
  const keep = rows(db, 'SELECT id FROM spy_runs WHERE store_id = ? ORDER BY id DESC LIMIT 14', storeId).map((row) => row.id);
  if (keep.length < 14) return;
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
  const total = one(db, `SELECT COUNT(*) AS n FROM spy_products WHERE status != 'skipped'`).n;
  const select = `SELECT p.*, s.domain, s.name AS store_name, s.cohort, s.category AS store_category,
      s.market AS store_market, s.currency, s.health, s.best_sellers`;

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
  const note = String(input.note || '').slice(0, 500);
  db.prepare(
    `INSERT INTO spy_suppliers (shop_url, host, note, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(shop_url) DO UPDATE SET note = excluded.note, host = excluded.host`,
  ).run(shop, host, note, nowIso());
  return one(db, 'SELECT * FROM spy_suppliers WHERE shop_url = ?', shop);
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

export function addSpyFind(db, input = {}) {
  let offer;
  try { offer = new URL(String(input.offer_url || input.supplier_offer_url || '').trim()); } catch {
    throw new Error('Offer URL is not a valid URL.');
  }
  if (offer.protocol !== 'https:' && offer.protocol !== 'http:') throw new Error('Offer URL must be http or https.');
  const imageRaw = String(input.image_url || '').trim();
  if (imageRaw) {
    let image;
    try { image = new URL(imageRaw); } catch { throw new Error('Image URL is not a valid URL.'); }
    if (image.protocol !== 'https:' && image.protocol !== 'http:') throw new Error('Image URL must be http or https.');
  }
  const supplier = resolveSupplier(db, { supplier_ref: input.supplier_ref, offer_url: offer.toString() });
  if (!supplier) throw new Error('Find must belong to a saved supplier. Add the shop first, then pass its id or host as supplier_ref.');
  const listing = classFromFind(input);
  const price = input.price_cny == null || input.price_cny === '' ? null : Number(input.price_cny);
  if (price != null && !Number.isFinite(price)) throw new Error('price_cny must be a number.');
  const title = String(input.title || '').slice(0, 300);
  const ref = String(input.supplier_ref || supplier.host).slice(0, 200);
  db.prepare(
    `INSERT INTO spy_finds (
      supplier_id, offer_url, image_url, price_cny, title, season, department, confidence, supplier_ref, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?)
    ON CONFLICT(offer_url) DO UPDATE SET
      image_url = excluded.image_url,
      price_cny = excluded.price_cny,
      title = excluded.title,
      season = excluded.season,
      department = excluded.department,
      confidence = excluded.confidence,
      supplier_ref = excluded.supplier_ref`,
  ).run(supplier.id, offer.toString(), imageRaw, price, title, listing.season, listing.department, listing.confidence, ref, nowIso());
  return one(
    db,
    `SELECT f.*, s.shop_url, s.host, s.note
     FROM spy_finds f JOIN spy_suppliers s ON s.id = f.supplier_id
     WHERE f.offer_url = ?`,
    offer.toString(),
  );
}

export function listSpyFinds(db) {
  return rows(
    db,
    `SELECT f.*, s.shop_url, s.host, s.note
     FROM spy_finds f JOIN spy_suppliers s ON s.id = f.supplier_id
     ORDER BY f.created_at DESC, f.id DESC
     LIMIT 200`,
  );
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
  const { candidate, created } = putCandidate(db, {
    store: shop.slug,
    supplier_url: find.offer_url,
    supplier_image_url: find.image_url,
    supplier_images: find.image_url ? [find.image_url] : [],
    cost_cny: find.price_cny || 0,
    cost_currency: 'CNY',
    keyword_title: (find.title || '1688 find').slice(0, 300),
    variant_map: {},
    size_chart_url: '',
    aspect_ratio: '4:5',
    margin_pct: 55,
    keyword_volume: null,
    trend_score: null,
    notes: `Weekly 1688 find from ${find.shop_url}.${find.note ? ` ${find.note}` : ''}`,
    category: find.department === 'home' ? 'Home' : 'Apparel',
    competitor_url: '',
    competitor_price: null,
    category_path: path,
    week_tag: isoWeek(new Date()),
    generate_images: false,
    background_key: '',
    variant_stock: [],
  });
  db.prepare(`UPDATE spy_finds SET status = 'imported', candidate_id = ? WHERE id = ?`).run(candidate.id, find.id);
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
