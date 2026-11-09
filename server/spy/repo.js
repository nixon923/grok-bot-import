import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { putCandidate, listStores } from '../db.js';
import { dataDirectory } from '../media.js';
import { crawlPool, crawlStore, spyLimits } from './crawl.js';
import { normalizeDomain } from './parse.js';
import { imageFilename, sameProduct, titleSignature } from './signals.js';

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
        category_path, available, first_seen_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        season = excluded.season,
        audience = excluded.audience,
        category_path = excluded.category_path,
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
    `UPDATE spy_stores SET health = ?, health_detail = ?, best_sellers = ?, last_fetch_at = ?, last_duration_ms = ?, last_request_count = ?, updated_at = ? WHERE id = ?`,
  ).run(result.health, result.health_detail, result.best_sellers, stamp, result.duration_ms, result.request_count, stamp, store.id);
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

export function listSpyFeed(db, query = {}) {
  const where = ['p.status != ?'];
  const params = ['skipped'];
  if (query.includeSkipped) {
    where.length = 0;
    params.length = 0;
  }
  if (query.store) {
    where.push('s.id = ?');
    params.push(Number(query.store));
  }
  if (query.cohort) {
    where.push('s.cohort = ?');
    params.push(query.cohort);
  }
  if (query.audience) {
    where.push('p.audience = ?');
    params.push(query.audience);
  }
  if (query.season === 'fw') {
    where.push(`p.season IN ('fw', 'all')`);
  } else if (query.season && query.season !== 'all-seasons') {
    where.push('p.season = ?');
    params.push(query.season);
  }
  if (query.from) {
    where.push('COALESCE(sig.detected_at, p.first_seen_at) >= ?');
    params.push(query.from);
  }
  if (query.to) {
    where.push('COALESCE(sig.detected_at, p.first_seen_at) <= ?');
    params.push(query.to);
  }
  if (query.signal) {
    where.push('sig.kind = ?');
    params.push(query.signal);
  }
  if (query.week) {
    where.push('sig.detected_at >= ?');
    params.push(`${mondayOf()}T00:00:00.000Z`);
  }
  const sql = `
    SELECT p.*, s.domain, s.name AS store_name, s.cohort, s.category AS store_category, s.market AS store_market,
      s.health, s.best_sellers,
      (SELECT rank FROM spy_ranks r JOIN spy_runs run ON run.id = r.run_id
        WHERE r.product_id = p.id AND r.list = 'best' ORDER BY run.id DESC LIMIT 1) AS best_rank,
      (SELECT kind FROM spy_signals sg WHERE sg.product_id = p.id ORDER BY sg.score DESC, sg.id DESC LIMIT 1) AS signal_kind,
      (SELECT score FROM spy_signals sg WHERE sg.product_id = p.id ORDER BY sg.score DESC, sg.id DESC LIMIT 1) AS signal_score,
      (SELECT detail FROM spy_signals sg WHERE sg.product_id = p.id ORDER BY sg.score DESC, sg.id DESC LIMIT 1) AS signal_detail,
      (SELECT detected_at FROM spy_signals sg WHERE sg.product_id = p.id ORDER BY sg.score DESC, sg.id DESC LIMIT 1) AS signal_at
    FROM spy_products p
    JOIN spy_stores s ON s.id = p.store_id
    LEFT JOIN spy_signals sig ON sig.id = (
      SELECT id FROM spy_signals WHERE product_id = p.id ORDER BY score DESC, id DESC LIMIT 1
    )
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY COALESCE(sig.score, 0) DESC, COALESCE(best_rank, 9999), p.first_seen_at DESC
    LIMIT 300`;
  return rows(db, sql, ...params).map(publicProduct);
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
    image_url: row.thumb_token ? `/spy-img/${row.thumb_token}` : row.image_url,
    remote_image_url: row.image_url,
    season: row.season,
    audience: row.audience,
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
