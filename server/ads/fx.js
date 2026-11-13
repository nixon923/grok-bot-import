// Daily FX from Frankfurter (ECB). One row per calendar day, both directions.
// History never changes: INSERT OR IGNORE, except a 'carry' row may be replaced by a real one.
const FX_BASE = 'https://api.frankfurter.dev/v1';

function dayList(from, to) {
  const days = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

function writeRate(db, { date, base, quote, rate, rateDate, source }) {
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT source FROM fx_daily WHERE date = ? AND base = ? AND quote = ?').get(date, base, quote);
  if (existing) {
    if (existing.source === 'carry' && source !== 'carry') {
      db.prepare('UPDATE fx_daily SET rate = ?, rate_date = ?, source = ?, fetched_at = ? WHERE date = ? AND base = ? AND quote = ?')
        .run(rate, rateDate, source, now, date, base, quote);
    }
    return;
  }
  db.prepare('INSERT OR IGNORE INTO fx_daily (date, base, quote, rate, rate_date, source, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(date, base, quote, rate, rateDate, source, now);
}

// Fill fx_daily for every calendar day in [from, to] for base->quote and quote->base.
export async function ensureFx(db, { from, to, base, quote, fetchImpl = fetch }) {
  if (!base || !quote || base === quote) return;
  const days = dayList(from, to);
  const missing = days.filter((date) => {
    const row = db.prepare('SELECT source FROM fx_daily WHERE date = ? AND base = ? AND quote = ?').get(date, base, quote);
    return !row || row.source === 'carry';
  });
  if (!missing.length) return;

  const res = await fetchImpl(`${FX_BASE}/${from}..${to}?from=${base}&to=${quote}`);
  if (!res.ok) throw new Error(`FX source returned ${res.status}`);
  const json = await res.json();
  const rates = json?.rates || {};

  // Business-day rule: day D uses the rate on D or the most recent earlier business day.
  let lastRate = null;
  let lastDate = '';
  // Look back before the range in case it starts on a weekend.
  const before = db.prepare(
    'SELECT rate, rate_date FROM fx_daily WHERE base = ? AND quote = ? AND date < ? AND source != ? ORDER BY date DESC LIMIT 1',
  ).get(base, quote, from, 'carry');
  if (before) { lastRate = before.rate; lastDate = before.rate_date; }
  // Or ask Frankfurter for the single day right before the range.
  if (lastRate == null) {
    const probe = await fetchImpl(`${FX_BASE}/${from}?from=${base}&to=${quote}`);
    if (probe.ok) {
      const single = await probe.json();
      const value = single?.rates?.[quote];
      if (value != null) { lastRate = Number(value); lastDate = single.date || from; }
    }
  }

  for (const date of days) {
    const published = rates[date]?.[quote];
    if (published != null) {
      lastRate = Number(published);
      lastDate = date;
    }
    if (lastRate == null) continue; // no rate at all yet; a later sync fills it
    const source = published != null ? 'ecb' : (lastDate < date && isAfterLatestBusinessDay(date, rates, quote) ? 'carry' : 'ecb');
    writeRate(db, { date, base, quote, rate: lastRate, rateDate: lastDate, source });
    writeRate(db, { date, base: quote, quote: base, rate: 1 / lastRate, rateDate: lastDate, source });
  }
}

// A date is 'carry' only when it is after the newest rate Frankfurter returned
// (today / outage). Weekend fills inside the range are final ECB business-day rates.
function isAfterLatestBusinessDay(date, rates, quote) {
  const published = Object.keys(rates).filter((day) => rates[day]?.[quote] != null).sort();
  const latest = published[published.length - 1] || '';
  return !latest || date > latest;
}

// Map of date -> rate for base->quote over [from, to]. Same currency: 1 for every day.
export function getRates(db, base, quote, from, to) {
  const map = new Map();
  if (base === quote) {
    for (const date of dayList(from, to)) map.set(date, 1);
    return map;
  }
  const rows = db.prepare('SELECT date, rate FROM fx_daily WHERE base = ? AND quote = ? AND date >= ? AND date <= ?')
    .all(base, quote, from, to);
  for (const row of rows) map.set(row.date, row.rate);
  return map;
}
