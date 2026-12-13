// Live order context for the right-hand sidebar. Read-only: re-runs the order
// lookup for the ticket's store and the customer's recent orders. Errors come
// back as HTTP 200 with an `error` field so the desk never breaks on Shopify.
import { getStore } from '../db.js';
import { supportMockEnabled, mockCustomerOrders, mockOrderLookup } from './mock.js';
import { buildSupplierNote } from './macros.js';
import { getCsStore, storeDisplayName } from './schema.js';
import { lookupCustomerOrders, realOrderLookup } from './shopify.js';

const CACHE_MS = 60 * 1000;
const cache = new Map(); // `${ticketId}:${storeSlug}` -> { at, payload }

function numericId(gid) {
  const match = String(gid || '').match(/(\d+)$/);
  return match ? match[1] : '';
}

export function adminUrl(db, storeSlug, orderGid, { mock = false } = {}) {
  const id = numericId(orderGid);
  if (!id) return null;
  const domain = String(getStore(db, storeSlug)?.shopify_domain || '').trim() || (mock ? `${storeSlug}.myshopify.com` : '');
  return domain ? `https://${domain}/admin/orders/${id}` : null;
}

export function mountContext(api, db, { now = () => Date.now(), lookupFor, ordersFor } = {}) {
  api.get('/cs/tickets/:id/context', async (req, res) => {
    const ticket = db.prepare('SELECT * FROM cs_tickets WHERE id = ?').get(Number(req.params.id));
    if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });
    const store = getCsStore(db, ticket.store_slug);
    const publicStore = store ? { store_slug: store.store_slug, display_name: storeDisplayName(store), currency: store.currency, locale: store.locale } : null;
    const key = `${ticket.id}:${ticket.store_slug}`;
    const hit = cache.get(key);
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    if (!fresh && hit && now() - hit.at < CACHE_MS) return res.json(hit.payload);

    const mock = supportMockEnabled();
    try {
      const find = lookupFor ? lookupFor(ticket.store_slug) : (mock ? mockOrderLookup(ticket.store_slug) : realOrderLookup(db, ticket.store_slug));
      const facts = await find({ orderNumber: ticket.order_number, email: ticket.customer_email, threadId: ticket.gmail_thread_id });
      const history = ordersFor
        ? await ordersFor(ticket.store_slug, ticket.customer_email)
        : (mock ? mockCustomerOrders(ticket.store_slug, ticket.customer_email) : await lookupCustomerOrders(db, ticket.store_slug, ticket.customer_email));
      const order = facts?.found ? facts : { found: false };
      const payload = {
        order,
        admin_url: order.found ? adminUrl(db, ticket.store_slug, order.order_id, { mock }) : null,
        history: (history || []).slice(0, 5),
        refunded_total: (order.refunds || []).reduce((sum, refund) => sum + (Number(refund.amount) || 0), 0),
        supplier_note: order.found ? buildSupplierNote(order, ticket.intent) : '',
        store: publicStore,
      };
      cache.set(key, { at: now(), payload });
      res.json(payload);
    } catch (error) {
      res.json({ order: { found: false }, admin_url: null, history: [], refunded_total: 0, supplier_note: '', store: publicStore, error: error.message });
    }
  });
}
