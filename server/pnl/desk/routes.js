// R107 PNL desk API (admin router, mounted under /api).
// Reads are SQLite only. The only outbound calls are the desk Refresh (one
// month of snapshots + hourly Google spend when zones differ) and the Google
// change sync — both behind a 60 s cooldown per store.
import express from 'express';
import { getStoreConfig } from '../config.js';
import { dayInZone } from '../../ads/shopify.js';
import { refreshDailySnapshots } from '../../metrics/snapshots.js';
import { buildDeskMonth, deskMonths, listDeskStores } from './build.js';
import { getSettings, saveSettings } from './settings.js';
import { INPUT_FIELDS, addDays, monthDays } from './grid.js';
import { importSeed, parseSheetValues, tabToMonth, tsvToValues, writeImport } from './importer.js';
import { createInvoice, deleteInvoice, getInvoice, listInvoices, orderPrefix, parseInvoiceText, pdfToText } from './invoices.js';
import { refreshAdsShopDays, syncGoogleChanges } from './googleSync.js';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;
const COOLDOWN_MS = 60_000;
const KINDS = ['budget', 'troas', 'bid', 'pause', 'enable', 'creative', 'note'];
const CHANNELS = ['google', 'meta', 'shop', 'other'];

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
    const slug = storeOr400(db, res, req.query.store); if (!slug) return;
    const month = String(req.query.month || '');
    if (!MONTH.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM.' });
    res.json(buildDeskMonth(db, slug, month, { nowIso: nowIso() }));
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
    res.json({ invoice: inv });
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
  api.post('/pnl/desk/invoices', wrap(async (req, res) => {
    const slug = storeOr400(db, res, req.body?.store); if (!slug) return;
    const out = createInvoice(db, slug, req.body || {});
    if (!out.ok) return res.status(400).json({ error: out.error });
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

  // ── Refresh one store/month (the only on-demand outbound path here) ───────
  api.post('/pnl/desk/refresh', wrap(async (req, res) => {
    const b = req.body || {};
    const slug = storeOr400(db, res, b.store); if (!slug) return;
    const month = String(b.month || '');
    if (!MONTH.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM.' });
    const nowMs = typeof deps.nowMs === 'function' ? deps.nowMs() : Date.now();
    const last = cool.get(slug) || 0;
    if (nowMs - last < COOLDOWN_MS) return res.json({ ok: true, status: 'cooldown', retry_after_sec: Math.ceil((COOLDOWN_MS - (nowMs - last)) / 1000) });
    cool.set(slug, nowMs);
    const cfg = getStoreConfig(slug, db);
    const today = dayInZone(nowIso(), cfg.timezone || 'UTC');
    const days = monthDays(month);
    const from = days[0];
    const to = days[days.length - 1] < today ? days[days.length - 1] : today;
    if (from > today) return res.json({ ok: true, status: 'future' });
    const out = { status: 'refreshed' };
    const sd = deps.snapshotDeps || {};
    try { out.snapshots = await (deps.refreshDailySnapshots || refreshDailySnapshots)(db, slug, { from, to, deps: sd, nowIso: nowIso() }); }
    catch (err) { out.snapshots = { status: 'error', reason: String(err?.message || err).slice(0, 200) }; }
    try { out.ads_shopday = await refreshAdsShopDays(db, slug, from, to, { searchGaqlImpl: deps.searchGaql, fetchImpl: deps.fetchImpl, nowIso: nowIso() }); }
    catch (err) { out.ads_shopday = { status: 'error', reason: String(err?.message || err).slice(0, 200) }; }
    // change_event only reaches 30 days back.
    const cFrom = from > addDays(today, -29) ? from : addDays(today, -29);
    if (b.changes !== false && cFrom <= to) {
      try { out.changes = await syncGoogleChanges(db, slug, cFrom, to, { searchGaqlImpl: deps.searchGaql, fetchImpl: deps.fetchImpl }); }
      catch (err) { out.changes = { status: 'error', reason: String(err?.message || err).slice(0, 200) }; }
    }
    res.json({ ok: true, ...out });
  }));
}
