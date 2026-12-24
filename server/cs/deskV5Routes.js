// v5 routes: order checks and Autopilot. Settings changes go through the logged desk
// settings (PUT /api/cs/desk/settings) and the per-store switches (PUT /api/cs/stores/:slug).
import { AUTOPILOT_KINDS, autopilotSettings, runAutopilot, sentByAutopilotToday } from './autoSend.js';
import { listOrderChecks, scanOrderChecks, sendOrderCheck, ORDER_CHECK_DAILY_CAP } from './orderCheck.js';
import { getCsStore, listCsStores, storeDisplayName } from './schema.js';
import { denyVa, logEvent } from './workflow.js';

export function mountDeskV5(api, db, { now = () => Date.now(), gmailFactory, ordersFor } = {}) {
  api.get('/cs/order-checks', (req, res) => {
    const out = listOrderChecks(db, { days: req.query.days, limit: req.query.limit, store: req.query.store, now: now() });
    res.json({
      ...out,
      daily_cap: ORDER_CHECK_DAILY_CAP,
      stores: listCsStores(db).map((s) => ({ store_slug: s.store_slug, name: storeDisplayName(s), enabled: Boolean(s.order_check_enabled), high: Boolean(s.order_check_high) })),
    });
  });

  // Check Shopify now (also runs with every inbox check).
  api.post('/cs/order-checks/scan', async (req, res) => {
    if (denyVa(req, res)) return;
    const result = await scanOrderChecks(db, { now: now(), ...(gmailFactory ? { adapterFor: gmailFactory } : {}), ...(ordersFor ? { ordersFor } : {}) });
    res.json({ result });
  });

  api.post('/cs/order-checks/:id/retry', async (req, res) => {
    if (denyVa(req, res)) return;
    const row = db.prepare('SELECT * FROM cs_order_checks WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Not found.' });
    if (row.status !== 'failed') return res.status(400).json({ error: 'Only a failed email can be retried.' });
    const store = getCsStore(db, row.store_slug);
    const order = {
      order_id: row.order_id, order_number: row.order_number, email: row.email, first_name: row.first_name, level: row.risk_level,
      total: row.total, currency: row.currency, created_at: row.order_created_at, facts: [], items: [],
    };
    const result = await sendOrderCheck(db, store, order, { now: now(), ...(gmailFactory ? { adapterFor: gmailFactory } : {}) });
    res.status(result.ok ? 200 : 502).json(result);
  });

  api.get('/cs/autopilot', (_req, res) => {
    const settings = autopilotSettings(db);
    res.json({
      ...settings,
      catalog: Object.entries(AUTOPILOT_KINDS).map(([key, k]) => ({ key, label: k.label })),
      stores: listCsStores(db).map((s) => ({ store_slug: s.store_slug, name: storeDisplayName(s), on: Boolean(s.auto_send_low_risk), sent_today: sentByAutopilotToday(db, s.store_slug, now()) })),
      recent: db.prepare(`SELECT e.ticket_id, e.store_slug, e.detail, e.created_at, t.customer_name, t.customer_email, t.subject FROM cs_events e
        LEFT JOIN cs_tickets t ON t.id = e.ticket_id WHERE e.kind = 'auto_sent' ORDER BY e.id DESC LIMIT 20`).all().map((r) => ({ ...r })),
    });
  });

  api.post('/cs/autopilot/run', async (req, res) => {
    if (denyVa(req, res)) return;
    const out = await runAutopilot(db, { now: now(), ...(gmailFactory ? { adapterFor: gmailFactory } : {}) });
    logEvent(db, { kind: 'autopilot_run', detail: JSON.stringify(out), now: now() });
    res.json(out);
  });
}
