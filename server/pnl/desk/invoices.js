// R107: supplier invoices = exact COGS. The supplier marks the cost per order
// (WhatsApp → PDF). Lines are matched to the order's shop-timezone day, so the
// P&L shows invoiced days next to estimated ones.
import zlib from 'node:zlib';
import { dayInZone } from '../../ads/shopify.js';
import { getStoreConfig } from '../config.js';
import { ledgerOrderDays, orderKey } from './ledger.js';

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Normalise "#ah1224", "AH 1224", "1224" → "#AH1224" (prefix when known). */
export function normOrder(raw, prefix = '') {
  const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  const m = s.match(/^#?([A-Z]{0,5})(\d{3,7})$/);
  if (!m) return s;
  return `#${m[1] || prefix}${m[2]}`;
}

/**
 * Parse invoice text. One line per order: an order number and a money amount
 * (the last amount on the line), optionally a date (YYYY-MM-DD or DD/MM/YYYY).
 * Returns { lines: [{order_name, amount, date}], total, currency, skipped }.
 */
export function parseInvoiceText(text, { prefix = '' } = {}) {
  const lines = [];
  let skipped = 0;
  let total = null;
  let currency = null;
  for (const rawLine of String(text || '').replace(/\r/g, '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!currency) {
      const c = line.match(/\b(USD|GBP|CNY|RMB|EUR|CAD)\b|([$£¥€])/i);
      if (c) currency = c[1] ? c[1].toUpperCase().replace('RMB', 'CNY') : ({ $: 'USD', '£': 'GBP', '¥': 'CNY', '€': 'EUR' })[c[2]];
    }
    const totalM = line.match(/^(grand\s+)?total\b[^0-9-]*(-?[\d,]+(?:\.\d{1,2})?)/i);
    if (totalM) { total = Number(totalM[2].replace(/,/g, '')); continue; }
    const ord = line.match(/#\s?[A-Za-z]{0,5}\s?\d{3,7}\b|\b[A-Za-z]{2,5}\d{3,7}\b/);
    if (!ord) { skipped += 1; continue; }
    const rest = line.replace(ord[0], ' ');
    let date = '';
    const iso = rest.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
    const dmy = rest.match(/\b(\d{1,2})[/.](\d{1,2})[/.](20\d{2})\b/);
    let cleaned = rest;
    if (iso) { date = `${iso[1]}-${iso[2]}-${iso[3]}`; cleaned = cleaned.replace(iso[0], ' '); }
    else if (dmy) { date = `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`; cleaned = cleaned.replace(dmy[0], ' '); }
    const amounts = [...cleaned.matchAll(/-?[$£¥€]?\s?\d{1,3}(?:,\d{3})*(?:\.\d{1,2})|-?[$£¥€]\s?\d+/g)].map((m) => Number(m[0].replace(/[^0-9.-]/g, '')));
    if (!amounts.length) { skipped += 1; continue; }
    lines.push({ order_name: normOrder(ord[0], prefix), amount: amounts[amounts.length - 1], date });
  }
  const sum = r2(lines.reduce((s, l) => s + l.amount, 0));
  return { lines, sum, total, currency, skipped };
}

/** Best-effort text from a simple PDF (text operators in raw or Flate streams). */
export function pdfToText(buf) {
  const bin = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (bin.slice(0, 5).toString('latin1') !== '%PDF-') return '';
  const src = bin.toString('latin1');
  const chunks = [];
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length;
    const end = src.indexOf('endstream', start);
    if (end < 0) break;
    const raw = bin.slice(start, end);
    let body = null;
    try { body = zlib.inflateSync(raw).toString('latin1'); } catch {
      try { body = zlib.inflateSync(raw.slice(0, raw.length - 1)).toString('latin1'); } catch { body = raw.toString('latin1'); }
    }
    chunks.push(body);
    re.lastIndex = end;
  }
  const out = [];
  const unesc = (s) => s.replace(/\\([nrtbf()\\]|\d{1,3})/g, (_, c) => ({ n: '\n', r: '', t: '\t', b: '', f: '', '(': '(', ')': ')', '\\': '\\' }[c] ?? String.fromCharCode(parseInt(c, 8))));
  for (const body of chunks) {
    if (!/\bBT\b/.test(body)) continue;
    let line = '';
    for (const tok of body.matchAll(/\[(.*?)\]\s*TJ|\((?:\\.|[^\\)])*\)\s*(?:Tj|'|")|(T\*|Td|TD|Tm|ET)\b/gs)) {
      if (tok[2]) {
        if (tok[2] === 'Tm' || tok[2] === 'T*' || tok[2] === 'ET' || tok[2] === 'Td' || tok[2] === 'TD') { if (line.trim()) out.push(line.trim()); line = ''; }
        continue;
      }
      if (tok[1] != null) {
        for (const s of tok[1].matchAll(/\((?:\\.|[^\\)])*\)|(-?\d+(?:\.\d+)?)/g)) {
          if (s[1] != null) { if (Number(s[1]) < -200) line += ' '; }
          else line += unesc(s[0].slice(1, -1));
        }
      } else {
        line += unesc(tok[0].replace(/\)\s*(Tj|'|")$/, '').slice(1));
      }
    }
    if (line.trim()) out.push(line.trim());
  }
  return out.join('\n');
}

/** Order name → shop-timezone order day, from tracking_order_attribution. */
export function orderDays(db, slug, names) {
  const out = new Map();
  if (!names.length) return out;
  const fromLedger = ledgerOrderDays(db, slug, names);
  for (const n of names) if (fromLedger.has(orderKey(n))) out.set(n, fromLedger.get(orderKey(n)));
  let tz = 'UTC';
  try { tz = getStoreConfig(slug, db).timezone || 'UTC'; } catch { /* default */ }
  try {
    const q = db.prepare('SELECT order_ts FROM tracking_order_attribution WHERE store_slug = ? AND upper(replace(order_name, \' \', \'\')) = ? LIMIT 1');
    for (const n of names) {
      if (out.has(n)) continue;
      const r = q.get(slug, n);
      if (r?.order_ts) out.set(n, dayInZone(new Date(Number(r.order_ts)).toISOString(), tz));
    }
  } catch { /* table missing */ }
  return out;
}

/** Store-name prefix used by the shop's order numbers ("#AH1224" → "AH"). */
export function orderPrefix(db, slug) {
  try {
    const r = db.prepare("SELECT order_name FROM tracking_order_attribution WHERE store_slug = ? AND order_name != '' ORDER BY order_ts DESC LIMIT 1").get(slug);
    return String(r?.order_name || '').toUpperCase().match(/^#?([A-Z]+)\d/)?.[1] || '';
  } catch { return ''; }
}

/**
 * Save an invoice + lines. body: { ref, supplier, currency, invoice_date, period_from, period_to,
 * fx_to_store, note, file_name, lines: [{order_name, amount, date?}], source }
 */
export function createInvoice(db, slug, body = {}) {
  const cfg = getStoreConfig(slug, db);
  const lines = Array.isArray(body.lines) ? body.lines : [];
  if (!lines.length) return { ok: false, error: 'No invoice lines.' };
  const currency = String(body.currency || cfg.currency || 'USD').toUpperCase();
  let fx = body.fx_to_store == null || body.fx_to_store === '' ? null : Number(body.fx_to_store);
  if (currency === cfg.currency) fx = 1;
  if (fx == null) {
    try {
      const r = db.prepare('SELECT rate FROM fx_daily WHERE base = ? AND quote = ? ORDER BY date DESC LIMIT 1').get(currency, cfg.currency);
      if (r?.rate > 0) fx = r.rate;
    } catch { /* none */ }
  }
  if (fx == null && currency === 'USD') {
    // USD invoice for a non-USD store: use the snapshot's USD rate (USD per 1 store unit).
    try {
      const r = db.prepare('SELECT usd_fx_rate r FROM metrics_daily_snapshot WHERE store_slug = ? AND usd_fx_rate > 0 ORDER BY date DESC LIMIT 1').get(slug);
      if (r?.r > 0) fx = 1 / r.r;
    } catch { /* none */ }
    if (fx == null) {
      try {
        const r = db.prepare('SELECT rate FROM fx_daily WHERE base = ? AND quote = ? ORDER BY date DESC LIMIT 1').get(cfg.currency, 'USD');
        if (r?.rate > 0) fx = 1 / r.rate;
      } catch { /* none */ }
    }
  }
  if (!(fx > 0)) return { ok: false, error: `No ${currency}→${cfg.currency} rate. Enter fx_to_store.` };
  const ref = String(body.ref || '').trim();
  if (ref) {
    const dup = db.prepare('SELECT id FROM pnl_cogs_invoices WHERE store_slug = ? AND ref = ? LIMIT 1').get(slug, ref.slice(0, 80));
    if (dup) return { ok: false, duplicate: true, id: dup.id, error: `Invoice ${ref} is already saved.` };
  }
  const prefix = orderPrefix(db, slug);
  const norm = lines.map((l) => ({ ...l, order_name: normOrder(l.order_name, prefix), amount: Number(l.amount) }));
  if (norm.some((l) => !Number.isFinite(l.amount))) return { ok: false, error: 'Every line needs an amount.' };
  const days = orderDays(db, slug, norm.map((l) => l.order_name));
  const fallbackDay = /^\d{4}-\d{2}-\d{2}$/.test(String(body.invoice_date || '')) ? body.invoice_date : '';
  const now = new Date().toISOString();
  const total = r2(norm.reduce((s, l) => s + l.amount, 0));
  let id;
  db.exec('BEGIN');
  try {
    const info = db.prepare(`INSERT INTO pnl_cogs_invoices (store_slug, ref, supplier, currency, invoice_date, period_from, period_to, total, fx_to_store, file_name, note, source, created_at, store_label)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      slug, ref.slice(0, 80), String(body.supplier || '').slice(0, 80), currency, fallbackDay,
      String(body.period_from || ''), String(body.period_to || ''), total, fx, String(body.file_name || '').slice(0, 120),
      String(body.note || '').slice(0, 300), String(body.source || 'desk').slice(0, 20), now, String(body.store_label || '').slice(0, 60),
    );
    id = Number(info.lastInsertRowid);
    const ins = db.prepare(`INSERT INTO pnl_cogs_invoice_lines (invoice_id, store_slug, order_name, order_date, date_source, amount, amount_store, note,
      product_cost, service_fee, duty, product, qty, shipped_on) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const opt = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
    for (const l of norm) {
      const matched = days.get(l.order_name);
      const given = /^\d{4}-\d{2}-\d{2}$/.test(String(l.date || '')) ? l.date : '';
      const date = matched || given || fallbackDay;
      ins.run(id, slug, l.order_name, date, matched ? 'order' : given ? 'line' : date ? 'invoice' : '', l.amount, r2(l.amount * fx), String(l.note || '').slice(0, 120),
        opt(l.product_cost), opt(l.service_fee), opt(l.duty), String(l.product || '').slice(0, 120), opt(l.qty), /^\d{4}-\d{2}-\d{2}$/.test(String(l.shipped_on || '')) ? l.shipped_on : '');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { ok: true, invoice: getInvoice(db, id) };
}

export function getInvoice(db, id) {
  const inv = db.prepare('SELECT * FROM pnl_cogs_invoices WHERE id = ?').get(id);
  if (!inv) return null;
  const lines = db.prepare('SELECT * FROM pnl_cogs_invoice_lines WHERE invoice_id = ? ORDER BY order_date, order_name').all(id);
  return { ...inv, lines, unmatched: lines.filter((l) => !l.order_date).length, by_order: lines.filter((l) => l.date_source === 'order').length };
}

export function listInvoices(db, slug) {
  return db.prepare(`SELECT i.*, (SELECT COUNT(*) FROM pnl_cogs_invoice_lines l WHERE l.invoice_id = i.id) AS line_count,
    (SELECT COUNT(*) FROM pnl_cogs_invoice_lines l WHERE l.invoice_id = i.id AND l.order_date = '') AS unmatched
    FROM pnl_cogs_invoices i WHERE store_slug = ? ORDER BY COALESCE(NULLIF(period_to, ''), invoice_date) DESC, id DESC`).all(slug);
}

export function deleteInvoice(db, slug, id) {
  const inv = db.prepare('SELECT id FROM pnl_cogs_invoices WHERE id = ? AND store_slug = ?').get(id, slug);
  if (!inv) return false;
  db.prepare('DELETE FROM pnl_cogs_invoice_lines WHERE invoice_id = ?').run(id);
  db.prepare('DELETE FROM pnl_cogs_invoices WHERE id = ?').run(id);
  return true;
}
