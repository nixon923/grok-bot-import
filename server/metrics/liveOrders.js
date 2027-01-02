// Live order top-up, shared by Command Center and Live Pulse. Zero API calls.
//
// The daily snapshot holds Shopify's own count and net sales for a store-day, but it is
// only as fresh as its last Shopify read, and Shopify's day totals can lag a few minutes.
// Paid orders also reach us one by one (orders/paid webhook, tracking, P&L ledger).
// For any store-day we take the snapshot and add the paid orders it cannot have seen:
//   1. every order placed after the Shopify read, and
//   2. when we hold more orders up to that read than the snapshot counts, the newest
//      of those (Shopify had not counted them yet).
// Orders are counted once, whichever source saw them.

function tableExists(db, name) {
  try { return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name); } catch { return false; }
}

/** Shopify order ids come as "123" or "gid://shopify/Order/123". */
export function orderKey(id) {
  const digits = String(id ?? '').replace(/\D/g, '');
  return digits || String(id ?? '');
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * Every paid, non-test, non-cancelled order we hold for `slug` with order time in
 * [fromMs, toMs), oldest first. `value` is the net (pre-tax) value in the order's
 * shop currency when known: tracking (same basis as the snapshot) → P&L ledger → webhook total.
 */
export function knownOrders(db, slug, fromMs, toMs) {
  const byId = new Map();
  const put = (id, ts, value, currency, rank, extra = {}) => {
    const key = orderKey(id);
    if (!key || !Number.isFinite(ts) || ts < fromMs || ts >= toMs) return;
    const prev = byId.get(key);
    if (!prev) { byId.set(key, { id: key, ts, value, currency, rank, ...extra }); return; }
    // Better value source wins; keep the richest extras (city, item) from any source.
    const merged = { ...extra, ...prev };
    if (rank < prev.rank) Object.assign(merged, { ts, value, currency, rank });
    byId.set(key, merged);
  };
  if (tableExists(db, 'tracking_order_attribution')) {
    try {
      for (const r of db.prepare('SELECT order_id, order_name, order_ts, value, currency FROM tracking_order_attribution WHERE store_slug = ? AND order_ts >= ? AND order_ts < ?').all(slug, fromMs, toMs)) {
        put(r.order_id, Number(r.order_ts), num(r.value), r.currency || '', 0, { name: r.order_name || '' });
      }
    } catch { /* column drift */ }
  }
  if (tableExists(db, 'pnl_orders')) {
    try {
      // created_at is ISO text (offsets can differ): a loose ±1 day text filter, exact time below.
      const a = new Date(fromMs - 86400000).toISOString();
      const b = new Date(toMs + 86400000).toISOString();
      for (const r of db.prepare(`SELECT order_id, name, created_at, net FROM pnl_orders
        WHERE store_slug = ? AND test = 0 AND cancelled_at = '' AND created_at >= ? AND created_at < ?`).all(slug, a.slice(0, 10), `${b.slice(0, 10)}~`)) {
        put(r.order_id, Date.parse(r.created_at), num(r.net), '', 1, { name: r.name || '' });
      }
    } catch { /* older schema */ }
  }
  if (tableExists(db, 'pulse_orders')) {
    try {
      for (const r of db.prepare('SELECT order_id, order_name, order_ts, total, currency FROM pulse_orders WHERE store_slug = ? AND order_ts >= ? AND order_ts < ?').all(slug, fromMs, toMs)) {
        put(r.order_id, Number(r.order_ts), num(r.total), r.currency || '', 2, { name: r.order_name || '' });
      }
    } catch { /* not created yet */ }
  }
  return [...byId.values()].sort((x, y) => x.ts - y.ts);
}

/**
 * The orders a snapshot is missing. `known` = knownOrders for the whole store-day (oldest
 * first), `snapOrders` = the snapshot's order count (null = do not trust it for lag),
 * `readMs` = when Shopify was last read for that day.
 */
export function missingFromSnapshot(known, snapOrders, readMs) {
  const since = Number.isFinite(readMs) ? readMs : Infinity;
  const after = known.filter((o) => o.ts > since);
  if (snapOrders == null) return after;
  const before = known.filter((o) => o.ts <= since);
  const lag = Math.max(0, before.length - Math.max(0, Number(snapOrders) || 0));
  return lag ? [...before.slice(-lag), ...after] : after;
}

/**
 * When a day's Shopify numbers were last read. The snapshot can be rebuilt from an older
 * Shopify read, so orders between that read and the snapshot must still count as live.
 * `row` = the snapshot row: it says itself when it was read. Older rows are looked up.
 */
export function shopReadAt(db, slug, day, syncedAt, row = null) {
  let fetched = row?.shop_read_at || null;
  if (!fetched && !row?.tz) try { fetched = db.prepare('SELECT fetched_at FROM metrics_shop_daily WHERE store_slug = ? AND date = ?').get(slug, day)?.fetched_at || null; } catch { /* none */ }
  if (fetched && syncedAt) return Date.parse(fetched) < Date.parse(syncedAt) ? fetched : syncedAt;
  return syncedAt || null;
}
