// Google Sheets writer for true-profit tabs.
// Creates: TRUE MON YY, PERIODS, SETTINGS.
// NEVER touches month-tab cells A–X (pnl-api owns those).
// Writes are gated by PNL_TRUE_WRITE_SHEETS env var and dryRun flag.
// All writes logged to pnl_writes.
import { monthTabName, dateToYearMonth, toDateSerial, weekdayAbbrev } from '../sheet.js';

// ── TRUE MON YY tab ───────────────────────────────────────────────────────────

export const TRUE_TAB_HEADERS = [
  'DAY', 'DATE',
  'GROSS', 'DISCOUNTS', 'REFUNDS', 'NET_REV',
  'COGS', 'SP_FEES', 'PAYOUT_FX_FEE', 'PP_FEES', 'DISPUTES', 'CM', 'CM_PCT',
  'GOOGLE_CAD', 'GOOGLE_USD', 'SHOP_ADS', 'MB_FEE', 'META_ADS', 'TOTAL_ADS',
  'STORE_FIXED', 'SHARED_ALLOC', 'STORE_PROFIT', 'TRUE_PROFIT',
  'ROAS_GOOGLE', 'ROAS_BLENDED', 'BEROAS_GOOGLE', 'BEROAS_BLENDED',
];

/** Build the TRUE-tab name for a date: "TRUE DEC 26" */
export function truTabName(yyyymm) {
  return `TRUE ${monthTabName(yyyymm)}`;
}

/**
 * Find or create a TRUE MON YY tab.
 * Returns { tabTitle, created }
 */
export async function findOrCreateTrueTab(sheetClient, dateStr, dryRun = false) {
  const yyyymm = dateToYearMonth(dateStr);
  const tabTitle = truTabName(yyyymm);

  const meta = await sheetClient.getMetadata();
  const sheets = meta.sheets || [];
  const existing = sheets.find(
    (s) => s.properties?.title?.trim().toUpperCase() === tabTitle.toUpperCase(),
  );
  if (existing) return { tabTitle, created: false };

  if (dryRun) {
    console.info(`[pnl/true/sheets] dry-run: would create tab "${tabTitle}"`);
    return { tabTitle, created: false, missing: true };
  }

  await sheetClient.batchUpdate([{ addSheet: { properties: { title: tabTitle } } }]);
  await populateTrueTab(sheetClient, tabTitle, yyyymm);
  return { tabTitle, created: true };
}

async function populateTrueTab(sheetClient, tabTitle, yyyymm) {
  const [y, m] = yyyymm.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();

  // Header row
  await sheetClient.writeValues(`'${tabTitle}'!A1:Z1`, [TRUE_TAB_HEADERS]);

  // Day rows (A=weekday, B=date serial)
  const dayRows = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${yyyymm}-${String(d).padStart(2, '0')}`;
    dayRows.push([weekdayAbbrev(ds), toDateSerial(ds)]);
  }
  await sheetClient.writeValues(`'${tabTitle}'!A2:B${1 + daysInMonth}`, dayRows);
}

/**
 * Write a true-profit row to the TRUE tab.
 * Returns write records.
 */
export async function writeTrueRow(sheetClient, tabTitle, trueRow, dateStr, dryRun, db, runId) {
  const day = parseInt(dateStr.split('-')[2], 10);
  const rowNum = day + 1;
  const writes = [];

  const colValues = [
    ['C', trueRow.grossRev ?? null],
    ['D', trueRow.discounts ?? null],
    ['E', trueRow.refundsOnDate ?? null],
    ['F', trueRow.netRev],
    ['G', trueRow.netCogs],
    ['H', trueRow.spFees],
    ['I', trueRow.payoutFxFee ?? null], // PAYOUT_FX_FEE (new column, inserted after SP_FEES)
    ['J', trueRow.ppFees],
    ['K', trueRow.disputes],
    ['L', trueRow.cm],
    ['M', trueRow.cmPct != null ? Math.round(trueRow.cmPct * 10000) / 100 : null], // as %
    ['N', trueRow.googleCAD],
    ['O', trueRow.googleUSD],
    ['P', trueRow.shopAds],
    ['Q', trueRow.mbFee],
    ['R', trueRow.metaAds],
    ['S', trueRow.totalAds],
    ['T', trueRow.storeFixed],
    ['U', trueRow.sharedAlloc],
    ['V', trueRow.storeProfit],
    ['W', trueRow.trueProfit],
    ['X', trueRow.roas_google],
    ['Y', trueRow.roas_blended],
    ['Z', trueRow.beroas_google],
    // Note: BEROAS_BLENDED shifted to AA — log warning if existing tab has this column
  ];

  for (const [col, value] of colValues) {
    if (value == null) continue;
    const cellA1 = `${col}${rowNum}`;
    if (dryRun) {
      writes.push({ tab: tabTitle, cell: cellA1, old: '', new: String(value), dryRun: true });
      continue;
    }
    try {
      const range = `'${tabTitle}'!${cellA1}`;
      await sheetClient.writeValues(range, [[value]]);
      writes.push({ tab: tabTitle, cell: cellA1, old: '', new: String(value) });
    } catch (err) {
      console.warn(`[pnl/true/sheets] writeCell ${tabTitle}!${cellA1} failed:`, err.message);
    }
  }

  if (db && runId && writes.length) {
    recordWrites(db, runId, writes);
  }

  return writes;
}

// ── PERIODS tab ───────────────────────────────────────────────────────────────

export const PERIODS_HEADERS = [
  'PERIOD', 'FROM', 'TO', 'NET_REV', 'CM', 'CM_PCT',
  'GOOGLE_CAD', 'GOOGLE_USD', 'SHOP_ADS', 'MB_FEE', 'TOTAL_ADS',
  'STORE_FIXED', 'STORE_PROFIT', 'TRUE_PROFIT',
  'ROAS_GOOGLE', 'ROAS_BLENDED', 'BEROAS_GOOGLE', 'BEROAS_BLENDED',
];

export async function findOrCreatePeriodsTab(sheetClient, dryRun = false) {
  const tabTitle = 'PERIODS';
  const meta = await sheetClient.getMetadata();
  const sheets = meta.sheets || [];
  const existing = sheets.find(
    (s) => s.properties?.title?.trim().toUpperCase() === 'PERIODS',
  );
  if (existing) return { tabTitle, created: false };
  if (dryRun) {
    console.info('[pnl/true/sheets] dry-run: would create PERIODS tab');
    return { tabTitle, created: false, missing: true };
  }
  await sheetClient.batchUpdate([{ addSheet: { properties: { title: 'PERIODS' } } }]);
  await sheetClient.writeValues("'PERIODS'!A1:R1", [PERIODS_HEADERS]);
  return { tabTitle, created: true };
}

export async function appendPeriodRow(sheetClient, periodRow, dryRun) {
  if (dryRun) {
    console.info('[pnl/true/sheets] dry-run: would append PERIODS row', periodRow);
    return;
  }
  // Find first empty row in A column
  const res = await sheetClient.readValues("'PERIODS'!A:A");
  const rows = res.values || [];
  const nextRow = rows.length + 1;
  const values = PERIODS_HEADERS.map((h) => {
    const key = h.toLowerCase();
    return periodRow[key] ?? periodRow[h] ?? '';
  });
  await sheetClient.writeValues(`'PERIODS'!A${nextRow}:R${nextRow}`, [values]);
}

// ── SETTINGS tab ──────────────────────────────────────────────────────────────

export const DEFAULT_SETTINGS = {
  fx_mode: 'sheet_fixed_rate',
  paypal_pct: 0.0435,
  paypal_fixed: 0,
  tp_fee_pct: 0,
  target_margin_default: 0.10,
  mb_fee_basis: 'sheet_fixed_rate',
  payout_fx_fee_pct: '', // owner-confirmed 1.5% per store; see config.js payoutFxFeePct
};

export async function findOrCreateSettingsTab(sheetClient, dryRun = false) {
  const tabTitle = 'SETTINGS';
  const meta = await sheetClient.getMetadata();
  const sheets = meta.sheets || [];
  const existing = sheets.find(
    (s) => s.properties?.title?.trim().toUpperCase() === 'SETTINGS',
  );
  if (existing) return { tabTitle, created: false };
  if (dryRun) {
    console.info('[pnl/true/sheets] dry-run: would create SETTINGS tab');
    return { tabTitle, created: false, missing: true };
  }
  await sheetClient.batchUpdate([{ addSheet: { properties: { title: 'SETTINGS' } } }]);
  // Write default settings as key-value pairs
  const rows = [['KEY', 'VALUE', 'NOTES']];
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    rows.push([key, String(value), '']);
  }
  await sheetClient.writeValues("'SETTINGS'!A1:C1", [rows[0]]);
  await sheetClient.writeValues(`'SETTINGS'!A2:C${rows.length}`, rows.slice(1));
  return { tabTitle, created: true };
}

/**
 * Read SETTINGS from the SETTINGS tab into an object.
 * Falls back to DEFAULT_SETTINGS for missing keys.
 */
export async function readSettings(sheetClient) {
  try {
    const res = await sheetClient.readValues("'SETTINGS'!A:B");
    const rows = res.values || [];
    const settings = { ...DEFAULT_SETTINGS };
    for (let i = 1; i < rows.length; i++) {
      const key = String(rows[i][0] || '').trim();
      const val = String(rows[i][1] ?? '').trim();
      if (!key) continue;
      // Coerce numeric settings
      const num = parseFloat(val);
      settings[key] = Number.isFinite(num) ? num : val;
    }
    return settings;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

// ── Write audit ───────────────────────────────────────────────────────────────

function recordWrites(db, runId, writes) {
  if (!writes.length) return;
  const stmt = db.prepare(
    `INSERT INTO pnl_writes (run_id, tab, cell, old_val, new_val) VALUES (?, ?, ?, ?, ?)`,
  );
  for (const w of writes) {
    stmt.run(runId, w.tab, w.cell, String(w.old ?? ''), String(w.new ?? ''));
  }
}
