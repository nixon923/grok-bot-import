// My Feeds sales: units sold per own-shop product over the last N days, from the
// P&L order ledger (pnl_orders + pnl_order_lines). Google units come from the
// order attribution table (last paid channel). SQLite only, no external calls.

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

/** gid://shopify/Product/123 or 123 → "123". */
export function numericId(id) {
  const m = /(\d+)\s*$/.exec(String(id || ''));
  return m ? m[1] : '';
}

export function titleKey(title) {
  return String(title || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function orderKey(name) {
  return String(name || '').toUpperCase().replace(/[#\s]/g, '');
}

function sinceDay(days, now) {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/**
 * Per store: { ready, byHandle: Map(handle → stats), byTitle: Map(titleKey → stats) }.
 * stats = { units, google, revenue, orders }.
 * `ready` is true when the ledger has any order for that store (so 0 sold means 0 sold).
 */
export function feedSales(db, slugs, { days = 30, now = Date.now() } = {}) {
  const out = new Map();
  if (!hasTable(db, 'pnl_orders') || !hasTable(db, 'pnl_order_lines')) return out;
  const since = sinceDay(days, now);
  const hasAttr = hasTable(db, 'tracking_order_attribution');
  const hasCatalog = hasTable(db, 'pnl_products');
  const hasIndex = hasTable(db, 'product_link_index');
  for (const slug of slugs) {
    const ready = Boolean(db.prepare('SELECT 1 FROM pnl_orders WHERE store_slug = ? LIMIT 1').get(slug));
    const entry = { ready, byHandle: new Map(), byTitle: new Map() };
    out.set(slug, entry);
    if (!ready) continue;

    // Shopify product id → handle (P&L catalog first, then the lookup index).
    const handleOf = new Map();
    if (hasIndex) {
      for (const r of db.prepare("SELECT shopify_product_id id, handle FROM product_link_index WHERE store_slug = ? AND handle != ''").all(slug)) {
        handleOf.set(numericId(r.id), r.handle);
      }
    }
    if (hasCatalog) {
      for (const r of db.prepare("SELECT product_id id, handle FROM pnl_products WHERE store_slug = ? AND handle != ''").all(slug)) {
        handleOf.set(numericId(r.id), r.handle);
      }
    }

    const google = new Set();
    if (hasAttr) {
      for (const r of db.prepare("SELECT order_name FROM tracking_order_attribution WHERE store_slug = ? AND lower(last_paid_channel) = 'google'").all(slug)) {
        google.add(orderKey(r.order_name));
      }
    }

    const lines = db.prepare(
      `SELECT l.product_id, l.product_title, l.qty, l.gross, o.order_id, o.name, o.name_key
       FROM pnl_order_lines l JOIN pnl_orders o ON o.store_slug = l.store_slug AND o.order_id = l.order_id
       WHERE l.store_slug = ? AND o.day >= ? AND o.cancelled_at = '' AND o.test = 0`,
    ).all(slug, since);

    const byProduct = new Map(); // numeric id or title key → stats
    for (const l of lines) {
      const qty = Number(l.qty) || 0;
      if (qty <= 0) continue;
      const pid = numericId(l.product_id);
      const key = pid ? `id:${pid}` : `t:${titleKey(l.product_title)}`;
      let s = byProduct.get(key);
      if (!s) {
        s = { pid, title: l.product_title || '', units: 0, google: 0, revenue: 0, orders: new Set() };
        byProduct.set(key, s);
      }
      s.units += qty;
      s.revenue += Number(l.gross) || 0;
      s.orders.add(l.order_id);
      if (google.has(l.name_key || orderKey(l.name))) s.google += qty;
    }

    const add = (map, key, s) => {
      if (!key) return;
      const cur = map.get(key) || { units: 0, google: 0, revenue: 0, orders: 0 };
      cur.units += s.units;
      cur.google += s.google;
      cur.revenue = Math.round((cur.revenue + s.revenue) * 100) / 100;
      cur.orders += s.orders.size;
      map.set(key, cur);
    };
    for (const s of byProduct.values()) {
      const handle = s.pid ? handleOf.get(s.pid) : '';
      if (handle) add(entry.byHandle, handle, s);
      else add(entry.byTitle, titleKey(s.title), s);
    }
  }
  return out;
}

/** How many products make the top 10% of a catalog of `count` (at least 1). */
export function topShare(count, share = 0.1) {
  return count > 0 ? Math.max(1, Math.ceil(count * share)) : 0;
}
