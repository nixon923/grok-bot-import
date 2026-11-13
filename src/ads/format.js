// Number and date formatting for the ads dashboard. Tabular, compact, no fluff.

const moneyFormats = new Map();
export function fmtMoney(value, currency) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  if (!currency) return Number(value).toFixed(2);
  if (!moneyFormats.has(currency)) {
    moneyFormats.set(currency, new Intl.NumberFormat('en-US', {
      style: 'currency', currency, currencyDisplay: 'narrowSymbol',
    }));
  }
  return moneyFormats.get(currency).format(Number(value));
}

export function fmtInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return Math.round(n).toLocaleString('en-US');
}

// Conversions: 2 dp with trailing zeros trimmed (2, 1.5, 0.33).
export function fmtConv(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return String(Math.round(n * 100) / 100);
}

export function fmtCtr(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return `${Number(value).toFixed(2)}%`;
}

export function fmtRoas(value) {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  return Number(value).toFixed(2);
}

// 'red' | 'yellow' | 'green' | '' (no spend)
export function roasTone(roas, thresholds) {
  if (roas == null) return '';
  if (roas < (thresholds?.red_below ?? 1.5)) return 'red';
  if (roas >= (thresholds?.green_from ?? 3)) return 'green';
  return 'yellow';
}

// '54.99' or '54.99 – 59.99' (currency symbol added by fmtMoney).
export function fmtPriceRange(min, max, currency) {
  if (min == null && max == null) return '—';
  const lo = fmtMoney(min ?? max, currency);
  const hi = fmtMoney(max ?? min, currency);
  return lo === hi ? lo : `${lo} – ${hi}`;
}

// 'Oct 23, 2026' from YYYY-MM-DD.
export function fmtDay(day) {
  if (!day) return '—';
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

// 'Oct 13 – Nov 11' from two YYYY-MM-DD days.
export function fmtRange(from, to) {
  const f = (day) => {
    const date = new Date(`${day}T00:00:00Z`);
    return Number.isNaN(date.getTime()) ? day : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  };
  if (!from || !to) return 'Range';
  return `${f(from)} – ${f(to)}`;
}

// 'synced 11 h ago' time part.
export function timeAgo(iso) {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '';
  const minutes = Math.round(ms / 60000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}
