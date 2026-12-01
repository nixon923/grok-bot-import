/**
 * Lookup search: FTS5 (with BM25 ranking) or LIKE fallback.
 * Also handles reverse lookup: Shopify URL, handle, SKU, offer ID.
 */

import { hasFts } from './schema.js';

// ── Reverse-lookup pattern detectors ─────────────────────────────────────────

function parseShopifyProductId(q) {
  // gid://shopify/Product/123 or plain numeric
  if (/^gid:\/\/shopify\/Product\/(\d+)/.test(q)) return q.match(/\/Product\/(\d+)/)[1];
  if (/^\d{8,}$/.test(q)) return q;
  // Admin URL: /admin/products/123 or domain/admin/products/123
  const m = q.match(/\/products\/(\d+)/);
  return m ? m[1] : null;
}

function parseHandle(q) {
  // Storefront URL: .myshopify.com/products/<handle> or just a slug-like string
  const m = q.match(/\/products\/([a-z0-9-]+)/i);
  if (m) return m[1];
  // Looks like a handle (lowercase slug, no spaces, has hyphens)
  if (/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(q) && q.includes('-')) return q;
  return null;
}

function parse1688OfferId(q) {
  // 1688 URL or bare offer id
  const m = q.match(/\/offer\/(\d{6,})/);
  if (m) return m[1];
  if (/^\d{8,}$/.test(q)) return q;
  return null;
}

function parseOfferIdFromQuery(q) {
  // Bare 1688 offer ID (long numeric only — avoids collisions with Shopify IDs)
  if (/^\d{10,}$/.test(q)) return q;
  return parse1688OfferId(q);
}

// ── Core search ───────────────────────────────────────────────────────────────

/**
 * Build FTS5 match expression from a query string.
 * Splits into words and adds prefix matching ("word*") per term.
 */
function toFtsMatch(q) {
  const terms = q.trim().split(/\s+/).filter(Boolean);
  if (!terms.length) return '';
  return terms.map((t) => `"${t.replace(/"/g, '')}"*`).join(' ');
}

/**
 * Search the product link index.
 *
 * @param {object} db
 * @param {object} opts
 *   q        - search query string (empty = all)
 *   store    - store_slug filter (empty = all)
 *   status   - 'ACTIVE'|'DRAFT'|'ARCHIVED' (empty = all)
 *   has1688  - boolean; true = only products with a supplier URL
 *   limit    - max results (default 50)
 */
export function searchProducts(db, { q = '', store = '', status = '', has1688 = false, limit = 50 } = {}) {
  const cleanQ = String(q || '').trim();
  const cleanStore = String(store || '').trim();
  const cleanStatus = String(status || '').trim().toUpperCase();
  const maxLimit = Math.min(Number(limit) || 50, 500);

  // ── Reverse lookup shortcuts ──────────────────────────────────────────────
  const productId = parseShopifyProductId(cleanQ);
  if (productId) {
    return queryByProductId(db, productId, cleanStore);
  }

  const offerId = parseOfferIdFromQuery(cleanQ);
  if (offerId && cleanQ.length >= 10) {
    const rows = queryByOfferId(db, offerId, cleanStore);
    if (rows.length) return rows;
  }

  const handle = parseHandle(cleanQ);
  if (handle && cleanStore) {
    const rows = queryByHandle(db, handle, cleanStore);
    if (rows.length) return rows;
  }

  // ── Build filters ─────────────────────────────────────────────────────────
  const whereClauses = [];
  const params = [];

  if (cleanStore) {
    whereClauses.push('p.store_slug = ?');
    params.push(cleanStore);
  }
  if (cleanStatus) {
    whereClauses.push('p.status = ?');
    params.push(cleanStatus);
  }
  if (has1688) {
    whereClauses.push("p.supplier_url != ''");
  }

  const whereStr = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';

  // ── FTS path ──────────────────────────────────────────────────────────────
  if (cleanQ && hasFts(db)) {
    const matchExpr = toFtsMatch(cleanQ);
    if (!matchExpr) return [];
    try {
      const ftsWhere = whereClauses.length
        ? `WHERE product_link_fts MATCH ? AND ${whereClauses.map((c) => c.replace('p.', '')).join(' AND ')}`
        : 'WHERE product_link_fts MATCH ?';
      const sql = `
        SELECT p.*, bm25(product_link_fts) AS _score
        FROM product_link_index p
        JOIN product_link_fts ON product_link_fts.rowid = p.rowid
        ${ftsWhere}
        ORDER BY _score
        LIMIT ?
      `;
      return db.prepare(sql).all(matchExpr, ...params, maxLimit).map(publicRow);
    } catch {
      // FTS failed (index out of sync?) — fall through to LIKE
    }
  }

  // ── LIKE fallback ─────────────────────────────────────────────────────────
  if (cleanQ) {
    const like = `%${cleanQ.replace(/%/g, '\\%').replace(/_/g, '\\_')}%`;
    const likeOr = `(p.title LIKE ? ESCAPE '\\' OR p.handle LIKE ? ESCAPE '\\' OR p.skus LIKE ? ESCAPE '\\')`;
    const allWhere = [...whereClauses, likeOr].join(' AND ');
    const sql = `
      SELECT p.*
      FROM product_link_index p
      WHERE ${allWhere}
      ORDER BY p.title COLLATE NOCASE
      LIMIT ?
    `;
    return db.prepare(sql).all(...params, like, like, like, maxLimit).map(publicRow);
  }

  // ── No query: return most recent ──────────────────────────────────────────
  const sql = `
    SELECT p.* FROM product_link_index p
    ${whereStr}
    ORDER BY p.indexed_at DESC
    LIMIT ?
  `;
  return db.prepare(sql).all(...params, maxLimit).map(publicRow);
}

function queryByProductId(db, productId, store) {
  const where = store ? 'store_slug = ? AND shopify_product_id = ?' : 'shopify_product_id = ?';
  const args = store ? [store, productId] : [productId];
  return db.prepare(`SELECT * FROM product_link_index WHERE ${where}`).all(...args).map(publicRow);
}

function queryByOfferId(db, offerId, store) {
  const where = store ? 'offer_id = ? AND store_slug = ?' : 'offer_id = ?';
  const args = store ? [offerId, store] : [offerId];
  return db.prepare(`SELECT * FROM product_link_index WHERE ${where}`).all(...args).map(publicRow);
}

function queryByHandle(db, handle, store) {
  const where = store ? 'handle = ? AND store_slug = ?' : 'handle = ?';
  const args = store ? [handle, store] : [handle];
  return db.prepare(`SELECT * FROM product_link_index WHERE ${where}`).all(...args).map(publicRow);
}

/** Strip internal columns from a row before sending to the client. */
function publicRow(row) {
  if (!row) return null;
  return {
    store_slug: row.store_slug,
    shopify_product_id: row.shopify_product_id,
    handle: row.handle || '',
    title: row.title || '',
    status: row.status || '',
    image_url: row.image_url || '',
    vendor: row.vendor || '',
    supplier_url: row.supplier_url || '',
    offer_id: row.offer_id || '',
    source_url: row.source_url || '',
    skus: row.skus || '',
    shopify_updated_at: row.shopify_updated_at || '',
    indexed_at: row.indexed_at || '',
  };
}
