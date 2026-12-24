// R109 Grok bot P&L API (Bearer bot key, like the rest of /bot/v1).
// Grok has QuickBooks: it keeps fixed costs and variable costs in the P&L,
// and can read the CFO brief. No Shopify writes here.
import { listDeskStores } from './build.js';
import { cfoBrief, upsertFixedCosts, setVariableCosts, FIXED_CATEGORIES, VARIABLE_FIELDS } from './cfo.js';
import { getStoreConfig } from '../config.js';
import { reportFor } from './routes.js';
import { trueProfitReport, booksMonth } from './books.js';

const MONTH = /^\d{4}-\d{2}$/;
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) { res.status(500).json({ error: String(err?.message || err).slice(0, 240) }); }
};
const known = (db, slug) => { try { getStoreConfig(String(slug || ''), db); return true; } catch { return false; } };
const thisMonth = () => new Date().toISOString().slice(0, 7);

export function mountPnlBot(app, db, auth) {
  app.get('/bot/v1/pnl/stores', auth, wrap(async (_req, res) => {
    res.json({ stores: listDeskStores(db).map((s) => ({ slug: s.slug, name: s.name, currency: s.currency })), fixed_categories: FIXED_CATEGORIES, variable_fields: VARIABLE_FIELDS });
  }));
  app.get('/bot/v1/pnl/brief', auth, wrap(async (req, res) => {
    const month = MONTH.test(String(req.query.month || '')) ? req.query.month : thisMonth();
    const store = req.query.store && known(db, req.query.store) ? String(req.query.store) : null;
    res.json(cfoBrief(db, month, { store }));
  }));
  app.get('/bot/v1/pnl/report', auth, wrap(async (req, res) => {
    if (!known(db, req.query.store)) return res.status(400).json({ error: 'Unknown store.' });
    const kind = ['daily', 'yesterday', 'month'].includes(req.query.kind) ? req.query.kind : 'daily';
    res.json({ text: reportFor(db, String(req.query.store), kind, '', new Date().toISOString()) });
  }));
  app.get('/bot/v1/pnl/fixed-costs', auth, wrap(async (req, res) => {
    if (!known(db, req.query.store)) return res.status(400).json({ error: 'Unknown store.' });
    res.json({ costs: db.prepare('SELECT * FROM pnl_fixed_costs WHERE store_slug = ? ORDER BY amount DESC, id').all(String(req.query.store)) });
  }));
  // { store, costs: [{ name, amount, currency, cadence: month|year, category, start_month, end_month, ext_id, note }] }
  app.post('/bot/v1/pnl/fixed-costs', auth, wrap(async (req, res) => {
    const b = req.body || {};
    if (!known(db, b.store)) return res.status(400).json({ error: 'Unknown store.' });
    if (!Array.isArray(b.costs) || !b.costs.length || b.costs.length > 200) return res.status(400).json({ error: 'costs must be a list (1–200).' });
    res.json({ ok: true, ...upsertFixedCosts(db, String(b.store), b.costs, { source: 'grok' }) });
  }));
  app.delete('/bot/v1/pnl/fixed-costs/:id', auth, wrap(async (req, res) => {
    const info = db.prepare('DELETE FROM pnl_fixed_costs WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: info.changes > 0 });
  }));
  // { store, entries: [{ date: YYYY-MM-DD | YYYY-MM, field: va|other|email_ads|shop_ads|meta_ads, amount, note, mode: set|add }] }
  app.post('/bot/v1/pnl/variable-costs', auth, wrap(async (req, res) => {
    const b = req.body || {};
    if (!known(db, b.store)) return res.status(400).json({ error: 'Unknown store.' });
    if (!Array.isArray(b.entries) || !b.entries.length || b.entries.length > 400) return res.status(400).json({ error: 'entries must be a list (1–400).' });
    res.json({ ok: true, ...setVariableCosts(db, String(b.store), b.entries, { author: 'grok' }) });
  }));
  // R110: the CFO numbers and month-end journal proposals (read-only).
  app.get('/bot/v1/pnl/true-profit', auth, wrap(async (req, res) => {
    const store = req.query.store && known(db, req.query.store) ? String(req.query.store) : null;
    res.json(trueProfitReport(db, { days: Number(req.query.days) || 14, to: /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.to || '')) ? req.query.to : undefined, store }));
  }));
  app.get('/bot/v1/pnl/books', auth, wrap(async (req, res) => {
    if (!MONTH.test(String(req.query.month || ''))) return res.status(400).json({ error: 'month must be YYYY-MM.' });
    const store = req.query.store && known(db, req.query.store) ? String(req.query.store) : null;
    res.json(booksMonth(db, { month: String(req.query.month), store, method: req.query.method === 'clearing' ? 'clearing' : 'payouts' }));
  }));
}
