// Returns & claims desk (R116). Read-only helpers for src/cs/ReturnsPage.jsx:
//   GET /cs/returns/order?store=&order=   look an order up in Shopify (items, tracking, price, cost)
//   GET /cs/returns/ticket/:id            the same, filled from a support ticket (+ photo links)
//   GET /cs/returns/summary               refunds on shipped orders and the supplier money at stake (owner only)
// Nothing here sends a message, refunds or changes an order.
import { lookupFn } from './facts.js';
import { photoLinksFor } from './photoLinks.js';
import { getCsStore, storeDisplayName } from './schema.js';
import { caseForIntent, CHINA_RETURN_COST } from './returnCases.js';

const DAY = 24 * 60 * 60 * 1000;

function safeJson(text) {
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

function orderKey(name) {
  return String(name || '').toUpperCase().replace(/[#\s]/g, '');
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

// Product cost for an order from the P&L sync (pnl_orders.unit_cost), when it has one.
export function orderCost(db, storeSlug, orderNumber) {
  if (!orderNumber || !tableExists(db, 'pnl_orders')) return null;
  const row = db.prepare('SELECT unit_cost FROM pnl_orders WHERE store_slug = ? AND name_key = ? LIMIT 1').get(storeSlug, orderKey(orderNumber));
  const cost = Number(row?.unit_cost);
  return Number.isFinite(cost) && cost > 0 ? Math.round(cost * 100) / 100 : null;
}

// Shopify facts -> the few fields the returns page fills in. No email, phone or address.
export function orderSummary(db, storeSlug, facts) {
  if (!facts?.found) return null;
  const items = (facts.line_items || []).map((i) => `${i.qty > 1 ? `${i.qty}x ` : ''}${i.title}${i.variant ? ` (${i.variant})` : ''}`);
  return {
    order_number: facts.order_number || '',
    items: items.join(', '),
    images: (facts.line_items || []).map((i) => i.image).filter(Boolean).slice(0, 4),
    tracking: facts.tracking?.number || '',
    tracking_url: facts.tracking?.number ? (facts.tracking.url || `https://t.17track.net/en#nums=${facts.tracking.number}`) : '',
    shipped_at: facts.tracking?.shipped_at || null,
    delivered_at: facts.delivered_at || null,
    shipped: Boolean(facts.tracking?.number) || ['fulfilled', 'partial', 'partially_fulfilled'].includes(String(facts.fulfillment_status || '').toLowerCase()),
    price: Number(facts.paid_total) || 0,
    currency: facts.currency || '',
    cost: orderCost(db, storeSlug, facts.order_number),
    first_name: facts.customer_first_name || '',
  };
}

function storeInfo(store) {
  if (!store) return null;
  return {
    store_slug: store.store_slug,
    name: storeDisplayName(store),
    currency: store.currency || 'USD',
    whatsapp: store.supplier_whatsapp || null,
    contact: store.supplier_contact || null,
    ladder: [Number(store.ladder_first_pct) || 30, Number(store.ladder_label_pct) || 50],
  };
}

// Refunds on orders that had shipped, last `days` days, per store. A full refund on a
// shipped order is a return or a lost parcel: its product cost is what a supplier claim
// (their mistake) or a return to China (customer's choice) could have won back.
export function returnsSummary(db, { days = 180, now = Date.now() } = {}) {
  if (!tableExists(db, 'pnl_orders') || !tableExists(db, 'pnl_order_refunds')) return { days, stores: [] };
  const since = new Date(now - days * DAY).toISOString().slice(0, 10);
  const rows = db.prepare(`
    WITH r AS (SELECT store_slug, order_id, SUM(amount) AS amt FROM pnl_order_refunds GROUP BY store_slug, order_id)
    SELECT o.store_slug,
      COUNT(*) AS orders,
      MIN(o.day) AS first_day,
      AVG(o.total) AS aov,
      SUM(CASE WHEN r.amt IS NOT NULL AND IFNULL(o.fulfilled_at, '') != '' AND r.amt >= o.total * 0.95 THEN 1 ELSE 0 END) AS full_shipped,
      SUM(CASE WHEN r.amt IS NOT NULL AND IFNULL(o.fulfilled_at, '') != '' AND r.amt >= o.total * 0.95 THEN r.amt ELSE 0 END) AS full_shipped_amt,
      SUM(CASE WHEN r.amt IS NOT NULL AND IFNULL(o.fulfilled_at, '') != '' AND r.amt >= o.total * 0.95 THEN IFNULL(o.unit_cost, 0) ELSE 0 END) AS full_shipped_cost,
      SUM(CASE WHEN r.amt IS NOT NULL AND r.amt < o.total * 0.95 THEN 1 ELSE 0 END) AS partial,
      SUM(CASE WHEN r.amt IS NOT NULL AND r.amt < o.total * 0.95 THEN r.amt ELSE 0 END) AS partial_amt,
      SUM(CASE WHEN r.amt IS NOT NULL AND IFNULL(o.fulfilled_at, '') = '' THEN 1 ELSE 0 END) AS before_ship
    FROM pnl_orders o LEFT JOIN r ON r.store_slug = o.store_slug AND r.order_id = o.order_id
    WHERE IFNULL(o.test, 0) = 0 AND o.day >= ?
    GROUP BY o.store_slug ORDER BY orders DESC`).all(since);
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  return {
    days,
    stores: rows.map((row) => {
      const store = getCsStore(db, row.store_slug);
      const span = Math.max(30, Math.min(days, (now - Date.parse(row.first_day || since)) / DAY));
      const months = span / 30.44;
      const currency = store?.currency || 'USD';
      const fullShipped = Number(row.full_shipped) || 0;
      const keep30 = r2(row.full_shipped_amt * 0.3);
      return {
        store_slug: row.store_slug,
        name: store ? storeDisplayName(store) : row.store_slug,
        currency,
        months: Math.round(months * 10) / 10,
        orders: row.orders,
        aov: r2(row.aov),
        refunds_after_ship: fullShipped,
        refunded_after_ship: r2(row.full_shipped_amt),
        cost_at_stake: r2(row.full_shipped_cost),
        cost_at_stake_month: r2(row.full_shipped_cost / months),
        partial_refunds: row.partial,
        partial_refunded: r2(row.partial_amt),
        refunds_before_ship: row.before_ship,
        return_rate_pct: row.orders ? Math.round((fullShipped / row.orders) * 1000) / 10 : 0,
        // If every one of those had taken 30% back and kept the item instead.
        keep_it_saving: r2(row.full_shipped_amt - keep30),
        china_postage_each: CHINA_RETURN_COST[String(currency).toUpperCase()] ?? CHINA_RETURN_COST.USD,
      };
    }),
  };
}

export function mountReturns(api, db, { now = () => Date.now(), lookupFor } = {}) {
  api.get('/cs/returns/order', async (req, res) => {
    const store = getCsStore(db, String(req.query.store || ''));
    if (!store) return res.status(404).json({ error: 'Pick a store.' });
    const number = String(req.query.order || '').trim().replace(/^#/, '').slice(0, 40);
    if (!number) return res.status(400).json({ error: 'Type the order number.' });
    try {
      const find = lookupFn(db, store.store_slug, lookupFor);
      const facts = await find({ orderNumber: `#${number}`, email: '' });
      const order = orderSummary(db, store.store_slug, facts);
      if (!order) return res.json({ found: false, store: storeInfo(store), cost: orderCost(db, store.store_slug, number) });
      res.json({ found: true, store: storeInfo(store), order });
    } catch (error) {
      res.status(502).json({ error: `Shopify lookup failed: ${error.message}` });
    }
  });

  api.get('/cs/returns/ticket/:id', (req, res) => {
    const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(req.params.id));
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const store = getCsStore(db, ticket.store_slug);
    const facts = safeJson(ticket.order_facts_json);
    let photos = [];
    try { photos = photoLinksFor(db, ticket.id, { now: now() }); } catch { photos = []; }
    res.json({
      ticket_id: ticket.id,
      case: caseForIntent(ticket.intent),
      intent: ticket.intent || '',
      store: storeInfo(store),
      order: orderSummary(db, ticket.store_slug, facts) || (ticket.order_number ? { order_number: ticket.order_number } : null),
      photos,
      supplier_sent_at: ticket.supplier_sent_at || null,
    });
  });

  api.get('/cs/returns/summary', (req, res) => {
    const days = Math.min(365, Math.max(30, Number(req.query.days) || 180));
    res.json(returnsSummary(db, { days, now: now() }));
  });
}
