// Pure functions for building P&L recap text.

const MONTH_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/**
 * Ordinal suffix for a number. 1 → "1st", 2 → "2nd", 3 → "3rd", 4 → "4th" ...
 */
export function ordinal(n) {
  const abs = Math.abs(n);
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (abs % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

/**
 * Format a 'YYYY-MM-DD' date as "Nov 10th, 2026 Mon".
 * Uses UTC to avoid timezone shifts in the display.
 */
export function formatDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const weekday = WEEKDAY_NAMES[dt.getUTCDay()];
  return `${MONTH_NAMES[m - 1]} ${ordinal(d)}, ${y} ${weekday}`;
}

/**
 * Format a currency amount.
 * @param {number|null} amount
 * @param {string} symbol - e.g. '$' or '£'
 * @param {number} decimals
 */
export function formatCurrency(amount, symbol = '$', decimals = 2) {
  if (amount == null) return 'N/A';
  const neg = amount < 0;
  const abs = Math.abs(amount).toFixed(decimals);
  return `${neg ? '-' : ''}${symbol}${abs}`;
}

function currencySymbol(currency) {
  if (currency === 'GBP') return '£';
  if (currency === 'CAD') return 'CA$';
  return '$';
}

/**
 * Build a human-readable single-day recap string.
 * Shape:
 *   📅 Nov 10th, 2026 Mon — Adler House
 *   Revenue: $304.96 (3 orders)
 *   Ad Spend: CA$12.50 → $8.88 USD
 *   ROAS: 34.3x | Profit: $89.24 (29.3%)
 *   CPC: $0.42
 *   [⚠ reconciliation mismatch]
 *
 * @param {object} row - from computeRow
 * @param {object} cfg - store config
 * @param {string} date - 'YYYY-MM-DD'
 */
export function buildRecap(row, cfg, date) {
  const sym = currencySymbol(cfg.currency);
  const lines = [];

  lines.push(`${formatDate(date)} — ${cfg.slug}`);

  const totalOrders = (row.onlineOrders || 0) + (row.shopOrders || 0);
  lines.push(`Revenue: ${formatCurrency(row.rev, sym)} (${totalOrders} orders)`);

  if (row.returns > 0) {
    lines.push(`Returns: ${formatCurrency(row.returns, sym)}`);
  }

  if (row.spendCAD != null) {
    const spendStr = formatCurrency(row.spendCAD, 'CA$');
    const spendStoreStr =
      row.spendStore != null ? ` → ${formatCurrency(row.spendStore, sym)}` : '';
    lines.push(`Ad Spend (Google): ${spendStr}${spendStoreStr}`);
  } else {
    lines.push('Ad Spend (Google): N/A');
  }

  if (row.metaSpend != null) {
    lines.push(`Ad Spend (Meta): ${formatCurrency(row.metaSpend, sym)}`);
  }

  const roasStr = row.roas != null ? `${row.roas}x` : 'N/A';
  const profitStr =
    row.profit != null
      ? `${formatCurrency(row.profit, sym)}${row.profitPct != null ? ` (${row.profitPct.toFixed(1)}%)` : ''}`
      : 'N/A';
  lines.push(`ROAS: ${roasStr} | Profit: ${profitStr}`);

  if (row.cpcStore != null) {
    lines.push(`CPC: ${formatCurrency(row.cpcStore, sym)}`);
  }

  if (row.shopRev > 0) {
    lines.push(`Shop channel: ${formatCurrency(row.shopRev, sym)} (${row.shopOrders} orders)`);
  }

  if (row.reconciliationWarn) {
    lines.push('⚠ Per-order sum does not match ShopifyQL totals (>1% diff)');
  }
  if (row.journeyMissing > 0) {
    lines.push(`⚠ ${row.journeyMissing} order(s) missing journey data`);
  }
  if (row.cancelledSubtracted > 0) {
    lines.push(`ℹ Cancelled orders excluded: ${formatCurrency(row.cancelledSubtracted, sym)}`);
  }

  return lines.join('\n');
}
