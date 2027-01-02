// R107 PNL desk API (admin router, mounted under /api).
// Reads are SQLite only. The only outbound calls are the desk Refresh (one
// month of snapshots + hourly Google spend when zones differ) and the Google
// change sync — both behind a 60 s cooldown per store.
import express from 'express';
import { getStoreConfig } from '../config.js';
import { clockMode, reportingToday } from '../../lib/reportingDay.js';
import { refreshDailySnapshots } from '../../metrics/snapshots.js';
import { buildAllStoresMonth, buildDeskMonth, deskMonths, listDeskStores } from './build.js';
import { mediaBuyerReport } from './report.js';
import { applyProductPrice, metricsFromMonth, productCogs, syncProductCatalog, syncProductStatus } from './products.js';
import { reconcileOrders } from './reconcile.js';
import { riskOutcomes } from './risk.js';
import { makeGraphql } from '../../ads/shopify.js';
import { makeGraphqlWithErrors } from '../../ads/shopify.js';
import { getStore } from '../../db.js';
import { getSettings, saveSettings } from './settings.js';
import { INPUT_FIELDS, addDays, monthDays } from './grid.js';
import { importSeed, parseSheetValues, tabToMonth, tsvToValues, writeImport } from './importer.js';
import { createInvoice, deleteInvoice, getInvoice, listInvoices, orderPrefix, parseInvoiceText, pdfToText } from './invoices.js';
import { refreshAdsShopDays, syncGoogleChanges } from './googleSync.js';
import { syncLedger, storeForOrderPrefix } from './ledger.js';
import { syncPayouts } from './payouts.js';
import { ensureBocRates } from './bocfx.js';
import { trueProfitReport, booksMonth, gstReport, listAccounts, listPosted, payoutSummary } from './books.js';
import { listPayouts } from './payouts.js';
import { readInvoicePdf } from './pdfInvoice.js';
import { readSnapshots } from '../../metrics/snapshots.js';
import { enrichInvoice, invoiceMatch } from './match.js';
import { invoiceOverview } from './invoiceOverview.js';
import { deleteVariableCost, listVariableCosts, upsertVariableCosts } from './variable.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const COOLDOWN_MS = 60_000;
const KINDS = ['budget', 'troas', 'bid', 'pause', 'enable', 'creative', 'note'];
const CHANNELS = ['google', 'meta', 'shop', 'email', 'other'];
const FIXED_CATEGORIES = ['platform', 'apps', 'software', 'wages', 'services', 'banking', 'other'];

const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) { res.status(500).json({ error: String(err?.message || err).slice(0, 240) }); }
};

function storeOr400(db, res, slug) {
  try { getStoreConfig(String(slug || ''), db); return String(slug); } catch {
    res.status(400).json({ error: 'Unknown store.' });
    return null;
  }
}

export function mountPnlDesk(api, db, deps = {}) {
  const cool = new Map();
  const nowIso = () => (typeof deps.nowIso === 'function' ? deps.nowIso() : new Date().toISOString());

  api.get('/pnl/desk/stores', wrap(async (_req, res) => {
    res.json({ stores: listDeskStores(db).map((s) => ({ ...s, months: deskMonths(db, s.slug) })) });
  }));

  api.get('/pnl/desk/month', wrap(async (req, res) => {
    const month = String(req.query.month || '');
    if (!MONTH.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM.' });
    // R109: store=all → every store in USD (same shape).
    if (String(req.query.store || '') === 'all') return res.json(buildAllStoresMonth(db, month, { nowIso: nowIso() }));
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    // clock=store: this store in its own Shopify time zone (to reconcile with Shopify admin).
    res.json(buildDeskMonth(db, slug, month, { nowIso: nowIso(), clock: clockMode(req.query.clock) }));
  }));

  // R110 CFO books bridge (read-only; posting to QuickBooks is Claude + the owner).
  api.get('/pnl/desk/books/true-profit', wrap(async (req, res) => {
    const store = req.query.store && req.query.store !== 'all' ? storeOr400(db, res, req.query.store) : null;
    if (req.query.store && req.query.store !== 'all' && !store) return;
    res.json(trueProfitReport(db, { days: Number(req.query.days) || 14, to: DATE.test(String(req.query.to || '')) ? req.query.to : undefined, store, nowIso: nowIso() }));
  }));
  api.get('/pnl/desk/books/month', wrap(async (req, res) => {
    const month = String(req.query.month || '');
    if (!MONTH.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM.' });
    const store = req.query.store ? storeOr400(db, res, req.query.store) : null;
    if (req.query.store && !store) return;
    res.json(booksMonth(db, { month, store, method: req.query.method === 'clearing' ? 'clearing' : 'payouts', nowIso: nowIso() }));
  }));
  api.get('/pnl/desk/books/payouts', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    const from = String(req.query.from || ''); const to = String(req.query.to || '');
    if (!DATE.test(from) || !DATE.test(to)) return res.status(400).json({ error: 'from and to must be YYYY-MM-DD.' });
    res.json({ summary: payoutSummary(db, slug, from, to), payouts: listPayouts(db, slug, from, to) });
  }));
  api.get('/pnl/desk/books/gst', wrap(async (req, res) => {
    const from = String(req.query.from || ''); const to = String(req.query.to || '');
    if (!DATE.test(from) || !DATE.test(to)) return res.status(400).json({ error: 'from and to must be YYYY-MM-DD.' });
    res.json(gstReport(db, { from, to }));
  }));
  api.get('/pnl/desk/books/accounts', wrap(async (_req, res) => { res.json(listAccounts(db)); }));
  api.get('/pnl/desk/books/posted', wrap(async (req, res) => { res.json({ posted: listPosted(db, { period: String(req.query.period || ''), store: String(req.query.store || '') }) }); }));

  // R109: media-buyer text. kind=daily (yesterday + day before + MTD) | month. store=all → one block per store.
  api.get('/pnl/desk/report', wrap(async (req, res) => {
    const kind = ['daily', 'yesterday', 'month'].includes(req.query.kind) ? req.query.kind : 'daily';
    const want = String(req.query.store || '');
    const slugs = want === 'all' ? listDeskStores(db).map((s) => s.slug) : [storeOr400(db, res, want)];
    if (!slugs[0]) return;
    const texts = [];
    for (const slug of slugs) texts.push(reportFor(db, slug, kind, String(req.query.month || ''), nowIso()));
    res.json({ kind, text: texts.filter(Boolean).join('\n\n———\n\n') });
  }));

  // R109: products whose actual (invoiced) COGS is off target, with a suggested charm price.
  api.get('/pnl/desk/products', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    const month = String(req.query.month || '');
    if (!MONTH.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM.' });
    const days = Math.min(180, Math.max(0, Number(req.query.days) || 0));
    const days0 = monthDays(month);
    const to = days0[days0.length - 1];
    const from = days ? addDays(to, -days + 1) : days0[0];
    const m = buildDeskMonth(db, slug, month, { nowIso: nowIso() });
    res.json(productCogs(db, slug, from, to, m.settings, metricsFromMonth(m)));
  }));
  // Order-by-order reconciliation: Shopify (revenue, refunds, real fees) vs supplier invoices (true COGS).
  api.get('/pnl/desk/reconcile', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    const month = String(req.query.month || '');
    if (!MONTH.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM.' });
    const days = monthDays(month);
    const out = reconcileOrders(db, slug, days[0], days[days.length - 1], { nowIso: nowIso() });
    if (req.query.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="reconcile-${slug}-${month}.csv"`);
      return res.send(out.csv);
    }
    if (req.query.csv !== '1') delete out.csv;
    res.json(out);
  }));
  // R113: medium-risk orders → chargeback / return / cancelled, this month and the month before.
  api.get('/pnl/desk/risk', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    const month = String(req.query.month || '');
    if (!MONTH.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM.' });
    res.json(riskOutcomes(db, slug, month, { nowIso: nowIso() }));
  }));
  // One click: set a product's price (all variants, compare-at kept ≤ 50% off) and/or its unit cost.
  api.post('/pnl/desk/products/apply', wrap(async (req, res) => {
    const b = req.body || {};
    const slug = storeOr400(db, res, b.store); if (!slug) return;
    const store = getStore(db, slug);
    if (!store?.shopify_domain && !deps.priceGraphql) return res.status(400).json({ error: 'Store has no Shopify connection.' });
    const graphql = deps.priceGraphql || makeGraphqlWithErrors(db, store, { fetchImpl: deps.fetchImpl });
    const out = await applyProductPrice(db, slug, { product_id: b.product_id, price: b.price ?? null, unit_cost: b.unit_cost ?? null, author: 'desk', reason: b.reason || 'P&L COGS check' }, graphql);
    if (!out.ok) return res.status(400).json(out);
    res.json(out);
  }));

  // One cell. value null/'' clears the manual value (back to live / sheet / estimate).
  api.put('/pnl/desk/cell', wrap(async (req, res) => {
    const { store, date, field, value, note = '', author = '' } = req.body || {};
    const slug = storeOr400(db, res, store); if (!slug) return;
    if (!DATE.test(String(date || ''))) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
    if (!INPUT_FIELDS.includes(field)) return res.status(400).json({ error: `field must be one of ${INPUT_FIELDS.join(', ')}.` });
    if (value === null || value === '' || value === undefined) {
      db.prepare('DELETE FROM pnl_desk_overrides WHERE store_slug = ? AND date = ? AND field = ?').run(slug, date, field);
      return res.json({ ok: true, cleared: true });
    }
    const n = Number(value);
    if (!Number.isFinite(n) || Math.abs(n) > 1e7) return res.status(400).json({ error: 'value must be a number.' });
    db.prepare(`INSERT OR REPLACE INTO pnl_desk_overrides (store_slug, date, field, value, note, author, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(slug, date, field, n, String(note).slice(0, 200), String(author).slice(0, 40), new Date().toISOString());
    res.json({ ok: true });
  }));

  api.get('/pnl/desk/settings', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    res.json({ settings: getSettings(db, slug) });
  }));
  api.put('/pnl/desk/settings', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.body?.store); if (!slug) return;
    const out = saveSettings(db, slug, req.body?.settings || {});
    if (!out.ok) return res.status(400).json({ error: out.error });
    res.json(out);
  }));

  // ── Change log ────────────────────────────────────────────────────────────
  api.get('/pnl/desk/changes', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    const from = DATE.test(String(req.query.from || '')) ? req.query.from : '0000-00-00';
    const to = DATE.test(String(req.query.to || '')) ? req.query.to : '9999-12-31';
    res.json({ changes: db.prepare('SELECT * FROM pnl_change_log WHERE store_slug = ? AND date BETWEEN ? AND ? ORDER BY date DESC, changed_at DESC, id DESC LIMIT 500').all(slug, from, to) });
  }));
  api.post('/pnl/desk/changes', wrap(async (req, res) => {
    const b = req.body || {};
    const slug = storeOr400(db, res, b.store); if (!slug) return;
    if (!DATE.test(String(b.date || ''))) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
    const kind = KINDS.includes(b.kind) ? b.kind : 'note';
    const channel = CHANNELS.includes(b.channel) ? b.channel : 'google';
    const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
    const now = new Date().toISOString();
    const info = db.prepare(`INSERT INTO pnl_change_log (store_slug, date, channel, kind, campaign, from_value, to_value, note, author, source, changed_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'desk', ?, ?)`).run(slug, b.date, channel, kind, String(b.campaign || '').slice(0, 80), num(b.from_value), num(b.to_value),
      String(b.note || '').slice(0, 300), String(b.author || '').slice(0, 40), now, now);
    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  }));
  api.delete('/pnl/desk/changes/:id', wrap(async (req, res) => {
    const info = db.prepare('DELETE FROM pnl_change_log WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: info.changes > 0 });
  }));

  // ── Invoices (exact COGS) ─────────────────────────────────────────────────
  api.get('/pnl/desk/invoices', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    res.json({ invoices: listInvoices(db, slug) });
  }));
  api.get('/pnl/desk/invoices/:id', wrap(async (req, res) => {
    const inv = getInvoice(db, Number(req.params.id));
    if (!inv) return res.status(404).json({ error: 'Invoice not found.' });
    res.json({ invoice: enrichInvoice(db, inv.store_slug, inv) });
  }));
  // R114: one invoice vs its Shopify orders — estimated vs true cost, profit before ads, price verdicts.
  api.get('/pnl/desk/invoices/:id/overview', wrap(async (req, res) => {
    const out = invoiceOverviewFor(db, Number(req.params.id), nowIso());
    if (!out) return res.status(404).json({ error: 'Invoice not found.' });
    res.json(out);
  }));
  // R111: the month's orders matched against supplier invoices (invoiced / missing / waiting / unmatched lines).
  api.get('/pnl/desk/match', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    const month = String(req.query.month || '');
    if (!MONTH.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM.' });
    res.json(invoiceMatch(db, slug, month));
  }));
  api.post('/pnl/desk/invoices/parse', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.body?.store); if (!slug) return;
    res.json(parseInvoiceText(req.body?.text || '', { prefix: orderPrefix(db, slug) }));
  }));
  api.post('/pnl/desk/invoices/pdf', express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: '15mb' }), wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    const text = pdfToText(req.body);
    const parsed = parseInvoiceText(text, { prefix: orderPrefix(db, slug) });
    res.json({ text: text.slice(0, 20000), ...parsed, readable: Boolean(text.trim()) });
  }));
  // Drag & drop: one PDF per request. Store comes from the order numbers (ABAY… → Adler Bay);
  // the store in view is only a fallback. Same invoice number twice = skipped.
  api.post('/pnl/desk/invoices/drop', express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: '15mb' }), wrap(async (req, res) => {
    const fallback = String(req.query.store || '');
    const fileName = String(req.query.name || '').slice(0, 120);
    const r = await readInvoicePdf(req.body, { prefix: '' });
    if (!r.readable) return res.json({ status: 'unreadable', file: fileName, error: r.error || 'No text in this PDF (scanned image?).' });
    if (!r.lines?.length) return res.json({ status: 'review', file: fileName, text: String(r.text || '').slice(0, 8000), error: 'No order lines found.' });
    const prefix = (r.lines[0].order_name.match(/^#?([A-Z]+)\d/) || [])[1] || '';
    let slug = storeForOrderPrefix(db, prefix);
    if (!slug) {
      try { getStoreConfig(fallback, db); slug = fallback; } catch { slug = null; }
    }
    if (!slug) return res.json({ status: 'review', file: fileName, error: `Which store is ${prefix || 'this'}?` });
    const out = createInvoice(db, slug, {
      ref: r.ref || fileName.replace(/\.pdf$/i, ''), supplier: r.supplier || '', currency: r.currency || 'USD',
      invoice_date: r.invoice_date || '', file_name: fileName, store_label: r.store_label || '', source: 'drop', lines: r.lines,
    });
    if (out.duplicate) return res.json({ status: 'duplicate', file: fileName, store: slug, ref: r.ref });
    if (!out.ok) return res.json({ status: 'error', file: fileName, store: slug, error: out.error });
    const inv = out.invoice;
    res.json({
      status: 'added', file: fileName, store: slug, ref: inv.ref, supplier: inv.supplier, orders: inv.lines.length,
      total: inv.total, currency: inv.currency, total_check: r.total, unmatched: inv.unmatched, id: inv.id,
    });
  }));
  api.post('/pnl/desk/invoices', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.body?.store); if (!slug) return;
    const out = createInvoice(db, slug, req.body || {});
    if (!out.ok) return res.status(out.duplicate ? 409 : 400).json({ error: out.error, duplicate: Boolean(out.duplicate) });
    res.json(out);
  }));
  api.delete('/pnl/desk/invoices/:id', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    res.json({ ok: deleteInvoice(db, slug, Number(req.params.id)) });
  }));

  // ── Legacy top-ups ────────────────────────────────────────────────────────
  api.get('/pnl/desk/topups', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    res.json({ topups: db.prepare('SELECT * FROM pnl_cogs_topups WHERE store_slug = ? ORDER BY date DESC, id DESC').all(slug) });
  }));
  api.post('/pnl/desk/topups', wrap(async (req, res) => {
    const b = req.body || {};
    const slug = storeOr400(db, res, b.store); if (!slug) return;
    if (!DATE.test(String(b.date || ''))) return res.status(400).json({ error: 'date must be YYYY-MM-DD.' });
    const amount = Number(b.amount);
    if (!(amount > 0)) return res.status(400).json({ error: 'amount must be positive.' });
    const info = db.prepare('INSERT INTO pnl_cogs_topups (store_slug, date, amount, currency, shared, note, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(slug, b.date, amount, String(b.currency || 'USD').toUpperCase().slice(0, 3), b.shared ? 1 : 0, String(b.note || '').slice(0, 200), 'desk', new Date().toISOString());
    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  }));
  api.post('/pnl/desk/topups/:id/shared', wrap(async (req, res) => {
    const info = db.prepare('UPDATE pnl_cogs_topups SET shared = ? WHERE id = ?').run(req.body?.shared ? 1 : 0, Number(req.params.id));
    res.json({ ok: info.changes > 0 });
  }));
  api.delete('/pnl/desk/topups/:id', wrap(async (req, res) => {
    const info = db.prepare('DELETE FROM pnl_cogs_topups WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: info.changes > 0 });
  }));

  // ── Fixed costs (R108) ────────────────────────────────────────────────────
  api.get('/pnl/desk/fixed', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    res.json({ costs: db.prepare('SELECT * FROM pnl_fixed_costs WHERE store_slug = ? ORDER BY amount DESC, id').all(slug) });
  }));
  api.post('/pnl/desk/fixed', wrap(async (req, res) => {
    const b = req.body || {};
    const slug = storeOr400(db, res, b.store); if (!slug) return;
    const amount = Number(b.amount);
    const name = String(b.name || '').trim().slice(0, 60);
    if (!name || !(amount >= 0) || amount > 1e6) return res.status(400).json({ error: 'name and amount are required.' });
    const m = (v) => (MONTH.test(String(v || '')) ? String(v) : '');
    const category = FIXED_CATEGORIES.includes(b.category) ? b.category : '';
    const fields = [name, amount, String(b.currency || getStoreConfig(slug, db).currency || 'USD').toUpperCase().slice(0, 3), b.cadence === 'year' ? 'year' : 'month', m(b.start_month), m(b.end_month), category, String(b.note || '').slice(0, 200)];
    if (b.id) {
      const info = db.prepare('UPDATE pnl_fixed_costs SET name = ?, amount = ?, currency = ?, cadence = ?, start_month = ?, end_month = ?, category = ?, note = ? WHERE id = ? AND store_slug = ?').run(...fields, Number(b.id), slug);
      return res.json({ ok: info.changes > 0, id: Number(b.id) });
    }
    const info = db.prepare('INSERT INTO pnl_fixed_costs (store_slug, name, amount, currency, cadence, start_month, end_month, category, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(slug, ...fields, new Date().toISOString());
    res.json({ ok: true, id: Number(info.lastInsertRowid) });
  }));
  api.delete('/pnl/desk/fixed/:id', wrap(async (req, res) => {
    const info = db.prepare('DELETE FROM pnl_fixed_costs WHERE id = ?').run(Number(req.params.id));
    res.json({ ok: info.changes > 0 });
  }));

  // ── Variable costs (R111): one-off bills and per order / per refund / % rules ──
  api.get('/pnl/desk/variable', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    res.json({ costs: listVariableCosts(db, slug) });
  }));
  api.post('/pnl/desk/variable', wrap(async (req, res) => {
    const b = req.body || {};
    const slug = storeOr400(db, res, b.store); if (!slug) return;
    const r = upsertVariableCosts(db, slug, [b], { source: 'desk' });
    if (r.errors.length) return res.status(400).json({ error: r.errors[0].error });
    res.json({ ok: true, id: r.ids[0] });
  }));
  api.delete('/pnl/desk/variable/:id', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    res.json({ ok: deleteVariableCost(db, slug, req.params.id) });
  }));

  // ── Import the old sheet ─────────────────────────────────────────────────
  // Paste: copy the whole month tab in Google Sheets (Ctrl+A, Ctrl+C) and send the text.
  api.post('/pnl/desk/import/paste', wrap(async (req, res) => {
    const b = req.body || {};
    const slug = storeOr400(db, res, b.store); if (!slug) return;
    const month = MONTH.test(String(b.month || '')) ? b.month : tabToMonth(b.tab);
    if (!month) return res.status(400).json({ error: 'month (YYYY-MM) or tab ("DEC 26") is required.' });
    const parsed = parseSheetValues(tsvToValues(b.text || ''), month);
    if (!parsed.rows.length) return res.status(400).json({ error: 'No day rows found. Copy the whole tab, headers included.' });
    if (b.preview) return res.json({ preview: true, ...parsed });
    res.json({ ok: true, ...writeImport(db, slug, month, parsed.rows, { fx: parsed.fx, topupShared: Boolean(b.topup_shared) }), fx: parsed.fx });
  }));
  // Live read with the service account (GOOGLE_SERVICE_ACCOUNT_JSON shared on the sheet).
  api.post('/pnl/desk/import/sheet', wrap(async (req, res) => {
    const b = req.body || {};
    const slug = storeOr400(db, res, b.store); if (!slug) return;
    const month = tabToMonth(b.tab);
    if (!month || !b.sheet_id) return res.status(400).json({ error: 'sheet_id and tab ("DEC 26") are required.' });
    const { buildSheetsClient } = await import('../sheet.js');
    const client = (deps.buildSheetsClient || buildSheetsClient)(String(b.sheet_id), 'https://www.googleapis.com/auth/spreadsheets.readonly', deps.fetchImpl);
    const got = await client.readValues(`'${b.tab}'!A1:AP80`);
    const parsed = parseSheetValues(got.values || [], month);
    res.json({ ok: true, ...writeImport(db, slug, month, parsed.rows, { fx: parsed.fx, topupShared: Boolean(b.topup_shared) }), fx: parsed.fx });
  }));
  api.post('/pnl/desk/import/seed', wrap(async (req, res) => {
    const store = req.body?.store ? [String(req.body.store)] : null;
    res.json(importSeed(db, { force: true, stores: store }));
  }));

  // ── Refresh: ONE call updates everything for the store ───────────────────
  // 1. Shopify order ledger — incremental (usually 1 Admin call).
  // 2. Daily snapshots — only days missing from this month + the last 3 days.
  // 3. Google spend in the shop's day — same range, 1 GAQL.
  // 4. Google budget / tROAS / status changes — 1 GAQL (≤ 30 days back).
  // full=true rebuilds every snapshot day of the month.
  api.post('/pnl/desk/refresh', wrap(async (req, res) => {
    const b = req.body || {};
    const month = String(b.month || '');
    if (!MONTH.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM.' });
    // R109: All stores → each store in turn (each keeps its own cooldown).
    if (String(b.store || '') === 'all') {
      const results = {};
      for (const s of listDeskStores(db)) results[s.slug] = await refreshOne(s.slug, month, b);
      const ran = Object.values(results).filter((r) => r.status !== 'cooldown');
      if (!ran.length) return res.json({ ok: true, status: 'cooldown', retry_after_sec: Math.max(...Object.values(results).map((r) => r.retry_after_sec || 0)) });
      return res.json({ ok: true, status: 'refreshed', stores: results });
    }
    const slug = storeOr400(db, res, b.store); if (!slug) return;
    res.json({ ok: true, ...(await refreshOne(slug, month, b)) });
  }));

  async function refreshOne(slug, month, b) {
    const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs() : Date.now();
    const last = cool.get(slug) || 0;
    if (nowMs - last < COOLDOWN_MS) return { status: 'cooldown', retry_after_sec: Math.ceil((COOLDOWN_MS - (nowMs - last)) / 1000) };
    cool.set(slug, nowMs);
    const today = reportingToday(db, nowIso());
    const days = monthDays(month);
    const mFrom = days[0];
    const mTo = days[days.length - 1] < today ? days[days.length - 1] : today;
    if (mFrom > today) return { status: 'future' };
    const out = { status: 'refreshed', calls: 0 };
    const err = (e) => ({ status: 'error', reason: String(e?.message || e).slice(0, 200) });

    try {
      out.orders = await (deps.syncLedger || syncLedger)(db, slug, { graphql: deps.ledgerGraphql, fetchImpl: deps.fetchImpl, nowIso: nowIso() });
      out.calls += out.orders.pages || 0;
    } catch (e) { out.orders = err(e); }
    // Product status (active / draft / archived) for the COGS check: 1 call per 250 products sold.
    try {
      const store = getStore(db, slug);
      const graphql = deps.productGraphql || (store?.shopify_domain ? makeGraphqlWithErrors(db, store, { fetchImpl: deps.fetchImpl }) : null);
      out.product_status = await syncProductStatus(db, slug, { graphql, nowIso: nowIso() });
      out.calls += out.product_status.calls || 0;
    } catch (e) { out.product_status = err(e); }
    try {
      const store = deps.catalogGraphql ? null : getStore(db, slug);
      const graphql = deps.catalogGraphql || (store?.shopify_domain && !deps.ledgerGraphql ? makeGraphql(db, store, { fetchImpl: deps.fetchImpl }) : null);
      out.catalog = await syncProductCatalog(db, slug, { graphql, nowIso: nowIso(), force: Boolean(b.full) });
      out.calls += out.catalog.calls || 0;
    } catch (e) { out.catalog = err(e); }
    // R110: payouts (cash to the bank) + Bank of Canada rates for the books.
    try {
      out.payouts = await (deps.syncPayouts || syncPayouts)(db, slug, { graphql: deps.payoutsGraphql || deps.ledgerGraphql, fetchImpl: deps.fetchImpl, nowIso: nowIso() });
      out.calls += out.payouts.pages || 0;
    } catch (e) { out.payouts = err(e); }
    try { out.boc = await (deps.ensureBocRates || ensureBocRates)(db, { fetchImpl: deps.fetchImpl || fetch, today: nowIso().slice(0, 10) }); } catch (e) { out.boc = err(e); }

    // Snapshot range: earliest missing day of the month (or full), through today; min. the last 3 days.
    let from = addDays(today, -2) < mFrom ? mFrom : addDays(today, -2);
    if (b.full) from = mFrom;
    else {
      const have = new Set(readSnapshots(db, slug, mFrom, mTo).map((r) => r.date));
      for (const d of days) { if (d > mTo) break; if (!have.has(d)) { if (d < from) from = d; break; } }
    }
    const to = mTo;
    if (from <= to) {
      const sd = deps.snapshotDeps || {};
      // Hourly Google spend first: the snapshots read it for any clock the Ads account does not keep.
      try { out.ads_shopday = await refreshAdsShopDays(db, slug, from, to, { searchGaqlImpl: deps.searchGaql, fetchImpl: deps.fetchImpl, nowIso: nowIso() }); out.calls += out.ads_shopday.queries || 0; }
      catch (e) { out.ads_shopday = err(e); }
      try { out.snapshots = await (deps.refreshDailySnapshots || refreshDailySnapshots)(db, slug, { from, to, deps: sd, nowIso: nowIso() }); }
      catch (e) { out.snapshots = err(e); }
    }
    const cFrom = mFrom > addDays(today, -29) ? mFrom : addDays(today, -29);
    if (b.changes !== false && cFrom <= mTo) {
      try { out.changes = await syncGoogleChanges(db, slug, cFrom, mTo, { searchGaqlImpl: deps.searchGaql, fetchImpl: deps.fetchImpl }); out.calls += out.changes.queries || 0; }
      catch (e) { out.changes = err(e); }
    }
    out.range = { from, to };
    return out;
  }
}

/** Media-buyer text for one store. Daily uses yesterday's month (so the 1st still reports the 30th/31st). */
/** Invoice overview with the store's ROAS / fee / refund shares for the invoice's month. */
export function invoiceOverviewFor(db, id, nowIso = new Date().toISOString()) {
  const inv = getInvoice(db, Number(id));
  if (!inv) return null;
  const month = /^\d{4}-\d{2}/.test(inv.invoice_date || '') ? inv.invoice_date.slice(0, 7) : nowIso.slice(0, 7);
  let metrics = {};
  try { metrics = metricsFromMonth(buildDeskMonth(db, inv.store_slug, month, { nowIso })); } catch { /* no month yet */ }
  return { ...invoiceOverview(db, inv.id, { metrics }), month };
}

export function reportFor(db, slug, kind, monthIn, nowIso) {
  const today = reportingToday(db, nowIso);
  const y = addDays(today, -1);
  const month = MONTH.test(monthIn) ? monthIn : (kind === 'month' ? today.slice(0, 7) : y.slice(0, 7));
  const m = buildDeskMonth(db, slug, month, { nowIso });
  // The month view's "today" is the real (reporting) today; daily blocks use the day before it.
  const before = addDays(y, -1);
  const prev = before.slice(0, 7) !== month ? buildDeskMonth(db, slug, before.slice(0, 7), { nowIso }) : null;
  return mediaBuyerReport(m, { kind, prev });
}
