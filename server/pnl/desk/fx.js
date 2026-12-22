// P&L desk FX. One place for every currency conversion the desk makes
// (fixed costs, invoices, all-stores USD roll-up). SQLite only: fx_daily
// (ECB daily, filled by the metrics sync) and snapshot USD rates.
//
// rate(from, to, month) = units of `to` per 1 `from`, averaged over the month.
// Order: same currency → 1 · direct pair · inverse pair · via USD · fallback.

const FALLBACK_USD = { USD: 1, CAD: 0.72, GBP: 1.27, EUR: 1.08, AUD: 0.65, CNY: 0.14 };

function avgPair(db, base, quote, month) {
  try {
    const r = db.prepare('SELECT AVG(rate) r FROM fx_daily WHERE base = ? AND quote = ? AND date LIKE ?').get(base, quote, `${month}%`);
    if (r?.r > 0) return r.r;
    // Month not synced yet: latest known rate.
    const l = db.prepare('SELECT rate FROM fx_daily WHERE base = ? AND quote = ? ORDER BY date DESC LIMIT 1').get(base, quote);
    if (l?.rate > 0) return l.rate;
  } catch { /* no fx table */ }
  return null;
}

function toUsd(db, cur, month) {
  if (cur === 'USD') return 1;
  return avgPair(db, cur, 'USD', month)
    ?? (() => { const inv = avgPair(db, 'USD', cur, month); return inv ? 1 / inv : null; })()
    ?? FALLBACK_USD[cur] ?? null;
}

/** Units of `to` per 1 `from` for a month (YYYY-MM). Never throws; 1 when unknown. */
export function fxRate(db, from, to, month) {
  const a = String(from || '').toUpperCase();
  const b = String(to || '').toUpperCase();
  if (!a || !b || a === b) return 1;
  const direct = avgPair(db, a, b, month);
  if (direct) return direct;
  const inv = avgPair(db, b, a, month);
  if (inv) return 1 / inv;
  const ua = toUsd(db, a, month);
  const ub = toUsd(db, b, month);
  return ua && ub ? ua / ub : 1;
}

/** Store → USD for one day: the snapshot's own rate when it has one, else the month average. */
export function usdRatesByDay(db, slug, currency, from, to) {
  const out = new Map();
  if (currency === 'USD') return out;
  try {
    for (const r of db.prepare('SELECT date, usd_fx_rate FROM metrics_daily_snapshot WHERE store_slug = ? AND date BETWEEN ? AND ? AND usd_fx_rate > 0').all(slug, from, to)) out.set(r.date, Number(r.usd_fx_rate));
  } catch { /* none */ }
  return out;
}

export const FX_FALLBACK_USD = FALLBACK_USD;
