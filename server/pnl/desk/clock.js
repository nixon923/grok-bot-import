// Saved days on the reporting clock. Orders, refunds, matched invoice lines and platform
// changes each keep the exact time they happened; their `day` is that time on the reporting
// clock. When the reporting time zone changes (or once, after the first deploy of the one
// clock) every saved day is computed again from its timestamp. SQLite only, no API calls.
import { dayOf, dayStart, firstFullDay, getReportingTz } from '../../lib/reportingDay.js';
import { getStoreConfig } from '../config.js';
import { LEDGER_START, orderKey } from './ledger.js';

export const SAVED_DAYS_KEY = 'saved_days_clock';

function savedTz(db) {
  try { return db.prepare('SELECT detail FROM metrics_backfill_state WHERE key = ?').get(SAVED_DAYS_KEY)?.detail || ''; } catch { return ''; }
}

/** Returns { status: 'current' | 'ok' | 'error', orders, refunds, changes }. Never throws. */
export function ensureSavedDays(db, { force = false } = {}) {
  const tz = getReportingTz(db);
  if (!force && savedTz(db) === tz) return { status: 'current', tz };
  const out = { status: 'ok', tz, orders: 0, refunds: 0, changes: 0, invoice_lines: 0 };
  try {
    db.exec('BEGIN');
    for (const [key, table, id] of [['orders', 'pnl_orders', 'order_id'], ['refunds', 'pnl_order_refunds', 'refund_id']]) {
      const up = db.prepare(`UPDATE ${table} SET day = ? WHERE store_slug = ? AND ${id} = ?`);
      for (const r of db.prepare(`SELECT store_slug, ${id} AS id, day, created_at FROM ${table} WHERE created_at != ''`).all()) {
        const day = dayOf(r.created_at, tz);
        if (day && day !== r.day) { up.run(day, r.store_slug, r.id); out[key] += 1; }
      }
    }
    // Budget / status changes read from Google, or made live from the desk. Typed and
    // imported entries keep the date the person gave them.
    const upChange = db.prepare('UPDATE pnl_change_log SET date = ? WHERE id = ?');
    for (const r of db.prepare("SELECT id, date, changed_at FROM pnl_change_log WHERE source IN ('google', 'desk-live') AND changed_at != ''").all()) {
      const day = dayOf(r.changed_at, tz);
      if (day && day !== r.date) { upChange.run(day, r.id); out.changes += 1; }
    }
    // Invoice lines follow their order.
    const dayFor = db.prepare('SELECT day FROM pnl_orders WHERE store_slug = ? AND name_key = ? LIMIT 1');
    const upLine = db.prepare('UPDATE pnl_cogs_invoice_lines SET order_date = ? WHERE id = ?');
    for (const r of db.prepare("SELECT id, store_slug, order_name, order_date FROM pnl_cogs_invoice_lines WHERE date_source = 'order'").all()) {
      const day = dayFor.get(r.store_slug, orderKey(r.order_name))?.day;
      if (day && day !== r.order_date) { upLine.run(day, r.id); out.invoice_lines += 1; }
    }
    // First whole day each ledger covers. The instant it is complete from is kept, so
    // moving between zones never claims a day the ledger holds only part of.
    for (const r of db.prepare("SELECT key, value FROM pnl_desk_state WHERE key LIKE 'ledger:%'").all()) {
      let state; try { state = JSON.parse(r.value || '{}'); } catch { continue; }
      const first = db.prepare("SELECT MIN(day) d FROM pnl_orders WHERE store_slug = ? AND day != ''").get(r.key.slice(7))?.d || '';
      if (first) state.earliest_day = first;
      if (state.covered_from) {
        const slug = r.key.slice(7);
        let was = savedTz(db); // covered_from was written on this clock (the shop's, before the one clock)
        if (!was) { try { was = getStoreConfig(slug, db).timezone || 'UTC'; } catch { was = 'UTC'; } }
        state.covered_at ||= new Date(Math.max(dayStart(state.covered_from, was), Date.parse(LEDGER_START))).toISOString();
        state.covered_from = firstFullDay(state.covered_at, tz);
      }
      db.prepare('UPDATE pnl_desk_state SET value = ? WHERE key = ?').run(JSON.stringify(state), r.key);
    }
    db.prepare('INSERT OR REPLACE INTO metrics_backfill_state (key, done_at, detail) VALUES (?, ?, ?)').run(SAVED_DAYS_KEY, new Date().toISOString(), tz);
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* not open */ }
    return { status: 'error', tz, reason: String(err?.message || err).slice(0, 200) };
  }
}
