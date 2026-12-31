// Desk v4 Summary: why customers write, which products cause problems and refunds,
// and how fast we answer. Pure reads over tickets, order facts and desk refunds.
import { realItems } from './items.js';
import { CATEGORIES, categoryOf } from './desk.js';
import { computeDeskMetrics } from './deskMetrics.js';
import { INTENT_PLAIN } from './steps.js';
import { listCsStores, storeDisplayName } from './schema.js';

const DAY = 86400000;

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

const productKey = (title) => String(title || '').trim().toLowerCase().replace(/\s+/g, ' ');

export function deskSummary(db, { days = 30, store = null, now = Date.now() } = {}) {
  const span = Math.min(180, Math.max(1, Math.floor(Number(days)) || 30));
  const since = new Date(now - span * DAY).toISOString();
  const args = [since, ...(store ? [store] : [])];
  const tickets = db.prepare(`SELECT id, store_slug, intent, risk, status, order_number, order_facts_json, created_at, last_inbound_at
      FROM cs_tickets WHERE created_at >= ? AND status != 'spam' AND COALESCE(intent, '') != 'NOISE' ${store ? 'AND store_slug = ?' : ''}`).all(...args);
  const refunds = db.prepare(`SELECT ticket_id, kind, amount, currency FROM cs_refunds WHERE status = 'done' AND created_at >= ? ${store ? 'AND store_slug = ?' : ''}`).all(...args);
  const refundsByTicket = new Map();
  for (const r of refunds) {
    const list = refundsByTicket.get(r.ticket_id) || [];
    list.push(r);
    refundsByTicket.set(r.ticket_id, list);
  }

  const categories = Object.fromEntries(CATEGORIES.map((c) => [c.key, 0]));
  const reasons = new Map();
  const products = new Map();
  const daysMap = new Map();
  for (const t of tickets) {
    const cat = categoryOf(t);
    categories[cat] = (categories[cat] || 0) + 1;
    const intent = String(t.intent || 'OTHER').toUpperCase();
    reasons.set(intent, (reasons.get(intent) || 0) + 1);
    const dayKey = String(t.created_at || '').slice(0, 10);
    daysMap.set(dayKey, (daysMap.get(dayKey) || 0) + 1);

    const facts = safeJson(t.order_facts_json);
    if (!facts?.found) continue;
    const items = realItems(facts);
    const deskRefunds = refundsByTicket.get(t.id) || [];
    const shopRefunds = (facts.refunds || []).filter((r) => Number(r.amount) > 0);
    for (const item of items) {
      const key = productKey(item.title);
      const row = products.get(key) || { title: item.title, image: item.image || '', tickets: 0, orders: new Set(), by_category: {}, refunds: 0, refunded: {}, store_slugs: new Set() };
      if (!row.image && item.image) row.image = item.image;
      row.tickets += 1;
      row.orders.add(facts.order_number || t.order_number || t.id);
      row.by_category[cat] = (row.by_category[cat] || 0) + 1;
      row.store_slugs.add(t.store_slug);
      // Refunds: desk refunds split over the order's items; Shopify refunds name their items when they can.
      const share = items.length || 1;
      for (const r of deskRefunds) {
        row.refunds += 1 / share;
        row.refunded[r.currency || facts.currency || ''] = (row.refunded[r.currency || facts.currency || ''] || 0) + Number(r.amount || 0) / share;
      }
      if (!deskRefunds.length) {
        for (const r of shopRefunds) {
          const named = (r.items || []).length;
          if (named && !(r.items || []).includes(item.title)) continue;
          const part = named ? 1 : 1 / share;
          row.refunds += part;
          row.refunded[facts.currency || ''] = (row.refunded[facts.currency || ''] || 0) + Number(r.amount || 0) * part;
        }
      }
      products.set(key, row);
    }
  }

  const productRows = [...products.values()].map((p) => {
    const problems = (p.by_category.problem || 0) + (p.by_category.returns || 0);
    return {
      title: p.title,
      image: p.image,
      tickets: p.tickets,
      orders: p.orders.size,
      by_category: p.by_category,
      refunds: Math.round(p.refunds * 10) / 10,
      refunded: Object.fromEntries(Object.entries(p.refunded).map(([k, v]) => [k, Math.round(v * 100) / 100])),
      stores: [...p.store_slugs],
      // Watch it when several customers complain about quality/fit, or refunds pile up.
      watch: problems >= 3 || p.refunds >= 2,
      problems,
    };
  }).sort((a, b) => (b.problems - a.problems) || (b.tickets - a.tickets)).slice(0, 50);

  const series = [];
  for (let i = span - 1; i >= 0; i -= 1) {
    const key = new Date(now - i * DAY).toISOString().slice(0, 10);
    series.push({ day: key, tickets: daysMap.get(key) || 0 });
  }

  return {
    days: span,
    store: store || null,
    stores: listCsStores(db).map((s) => ({ store_slug: s.store_slug, name: storeDisplayName(s) })),
    tickets: tickets.length,
    categories: CATEGORIES.map((c) => ({ key: c.key, label: c.label, count: categories[c.key] || 0 })),
    reasons: [...reasons.entries()].map(([intent, count]) => ({ intent, label: INTENT_PLAIN[intent] || intent, count })).sort((a, b) => b.count - a.count).slice(0, 10),
    products: productRows,
    watch: productRows.filter((p) => p.watch).slice(0, 8),
    series: span <= 90 ? series : [],
    metrics: computeDeskMetrics(db, { days: Math.min(90, span), store, now }),
    // v5: one tile per store (My Feeds style) and the few things that need a person.
    store_tiles: store ? [] : listCsStores(db).filter((s) => s.enabled).map((s) => storeTile(db, s, { span, now })),
    order_checks: orderCheckCounts(db, { since: new Date(now - span * DAY).toISOString(), store }),
    autopilot_sent: db.prepare(`SELECT COUNT(*) AS n FROM cs_events WHERE kind = 'auto_sent' AND created_at >= ?${store ? ' AND store_slug = ?' : ''}`)
      .get(new Date(now - span * DAY).toISOString(), ...(store ? [store] : [])).n,
  };
}

function storeTile(db, s, { span, now }) {
  const since = new Date(now - span * DAY).toISOString();
  const today = new Date(now).toISOString().slice(0, 10);
  // Same rule as the totals line (new conversations by created_at), so the numbers agree.
  const rows = db.prepare(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM cs_tickets
    WHERE store_slug = ? AND COALESCE(intent, '') != 'NOISE' AND status != 'spam' AND created_at >= ? GROUP BY day`).all(s.store_slug, since);
  const byDay = new Map(rows.map((r) => [r.day, r.n]));
  const series = [];
  for (let i = Math.min(span, 30) - 1; i >= 0; i -= 1) {
    const key = new Date(now - i * DAY).toISOString().slice(0, 10);
    series.push({ day: key, tickets: byDay.get(key) || 0 });
  }
  const m = computeDeskMetrics(db, { days: Math.min(90, span), store: s.store_slug, now });
  return {
    store_slug: s.store_slug,
    name: storeDisplayName(s),
    open: m.open_now ?? 0,
    late: m.late_now ?? 0,
    today: byDay.get(today) || 0,
    tickets: rows.reduce((sum, r) => sum + r.n, 0),
    first_reply_minutes: m.first_response_minutes?.avg ?? null,
    refunds_pct: m.refunds?.pct_of_revenue ?? null,
    series,
  };
}

function orderCheckCounts(db, { since, store }) {
  try {
    const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM cs_order_checks WHERE created_at >= ?${store ? ' AND store_slug = ?' : ''} GROUP BY status`).all(since, ...(store ? [store] : []));
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  } catch {
    return {};
  }
}
