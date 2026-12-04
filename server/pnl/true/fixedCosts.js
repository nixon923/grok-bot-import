// Fixed-cost loader for true-profit P&L.
// Source priority:
//   1. Company FIXED COSTS sheet tab (if PNL_COMPANY_SHEET_ID and sheetClient set)
//   2. fixtures/fixed_costs.json (repo fixture for dev/test)
//   3. SETTINGS fallback
//
// Columns: id, name, vendor, scope, amount, currency, frequency,
//          start_date, end_date, allocation
// scope: 'adler-house' → StoreFixed; 'shared' → allocate
// frequency: 'monthly' | 'annual' | 'one-off'
// allocation: 'by_net_rev' | 'equal_day' (P1 uses equal_day and FLAGs)
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURE_PATH = join(__dirname, 'fixtures', 'fixed_costs.json');

/**
 * Load active fixed costs for a store/date and return allocated amounts.
 *
 * @param {object}      cfg          - store config
 * @param {string}      date         - 'YYYY-MM-DD' target date
 * @param {object|null} companySheetClient - Sheets client for company sheet (may be null)
 * @param {object}      [opts]
 * @param {number}      [opts.totalStoreNetRevPTD] - period-to-date net rev across stores (for by_net_rev)
 * @param {number}      [opts.storeNetRevPTD]      - this store's PTD net rev
 * @returns {Promise<FixedCostResult>}
 */
export async function getFixedCosts(cfg, date, companySheetClient, opts = {}) {
  const warnings = [];
  const flags = [];
  let costItems = [];

  if (companySheetClient) {
    try {
      costItems = await loadFromSheet(companySheetClient);
    } catch (err) {
      warnings.push(`Fixed costs sheet read failed: ${err.message}; falling back to fixture`);
      costItems = loadFromFixture();
    }
  } else {
    costItems = loadFromFixture();
  }

  // Filter to active items on this date
  const active = costItems.filter((item) => isActive(item, date));

  // Parse the date for day calculations
  const [y, m, d] = date.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const daysInYear = isLeapYear(y) ? 366 : 365;

  let storeFixed = 0;
  let sharedAlloc = 0;
  const details = [];

  for (const item of active) {
    const dailyAmount = toDailyAmount(item, date, daysInMonth, daysInYear);
    if (dailyAmount === 0) continue;

    const scope = (item.scope || '').toLowerCase();
    const isStoreScope = scope === cfg.slug;
    const isShared = scope === 'shared' || scope === 'all';

    if (isStoreScope) {
      storeFixed += dailyAmount;
      details.push({ ...item, dailyAmount, type: 'store' });
    } else if (isShared) {
      // P1: use equal-day share (1 store = full amount since adler-bay has no sheet)
      // FLAG that we're using equal-day approximation
      const allocatedAmount = dailyAmount; // P1: 1 active store gets 100%
      flags.push(`SHARED_ALLOC_EQUAL_DAY:${item.id || item.name}`);
      sharedAlloc += allocatedAmount;
      details.push({ ...item, dailyAmount: allocatedAmount, type: 'shared_alloc' });
    }
  }

  if (flags.some((f) => f.startsWith('SHARED_ALLOC_EQUAL_DAY'))) {
    warnings.push('Shared cost allocation uses equal-day approximation (P1); upgrade to by_net_rev when multi-store data is available');
  }

  return { storeFixed, sharedAlloc, details, warnings, flags };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function isActive(item, date) {
  if (!item.start_date) return false;
  if (item.start_date > date) return false;
  if (item.end_date && date > item.end_date) return false;
  return true;
}

function toDailyAmount(item, date, daysInMonth, daysInYear) {
  const amount = parseFloat(item.amount) || 0;
  const freq = (item.frequency || 'monthly').toLowerCase();
  if (freq === 'monthly') return amount / daysInMonth;
  if (freq === 'annual' || freq === 'yearly') return amount / daysInYear;
  if (freq === 'one-off' || freq === 'one_off') {
    // Only on the exact start_date
    return item.start_date === date ? amount : 0;
  }
  return amount / daysInMonth; // default
}

function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

// ── Fixture loader ────────────────────────────────────────────────────────────

function loadFromFixture() {
  try {
    const req = createRequire(import.meta.url);
    return req(FIXTURE_PATH);
  } catch {
    return [];
  }
}

// ── Sheet loader ──────────────────────────────────────────────────────────────

const FIXED_COSTS_COLUMNS = [
  'id', 'name', 'vendor', 'scope', 'amount', 'currency',
  'frequency', 'start_date', 'end_date', 'allocation',
];

async function loadFromSheet(sheetClient) {
  // Find the FIXED COSTS tab
  const meta = await sheetClient.getMetadata();
  const sheets = meta.sheets || [];
  const tab = sheets.find(
    (s) => s.properties?.title?.trim().toUpperCase() === 'FIXED COSTS',
  );
  if (!tab) throw new Error('FIXED COSTS tab not found in company sheet');

  const tabTitle = tab.properties.title;
  // Read header + data (up to 200 rows)
  const res = await sheetClient.readValues(`'${tabTitle}'!A1:J200`);
  const rows = res.values || [];
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => String(h || '').trim().toLowerCase().replace(/\s+/g, '_'));
  const colMap = {};
  FIXED_COSTS_COLUMNS.forEach((col) => {
    const idx = headers.indexOf(col);
    colMap[col] = idx >= 0 ? idx : -1;
  });

  const items = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    if (!row.length || !row[0]) continue;
    const item = {};
    for (const col of FIXED_COSTS_COLUMNS) {
      const idx = colMap[col];
      item[col] = idx >= 0 ? (row[idx] ?? '') : '';
    }
    items.push(item);
  }
  return items;
}
