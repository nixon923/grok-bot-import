// Google Sheets REST client using a service-account JWT.
// No googleapis package — pure node:crypto + fetch.
import { createSign } from 'node:crypto';

// ── Expected column headers A1:X1 ────────────────────────────────────────────

export const EXPECTED_HEADERS = [
  'DAY', 'DATE', 'REVENUE', 'REFUNDS', 'TRANS %', 'GADS CAD', 'GADS USD',
  'MB FEE', 'ROAS', 'SHOP REV', 'SHOP ADS', 'ROAS', 'COGS', 'COGS %',
  'COGS TOP UP', 'PROFIT', 'PROFIT %', 'POAS', 'CVR', 'CPC CAD', 'CPC USD',
  'ACTION', 'WEEK', 'VA',
];

// Column letter map (1-based index → A, B, C …)
export const COL = {
  DAY: 'A',
  DATE: 'B',
  REVENUE: 'C',      // Google revenue (onlineNet - metaRev)
  REFUNDS: 'D',
  TRANS_PCT: 'E',
  GADS_CAD: 'F',
  GADS_USD: 'G',
  MB_FEE: 'H',
  ROAS: 'I',
  SHOP_REV: 'J',
  SHOP_ADS: 'K',
  ROAS2: 'L',
  COGS: 'M',
  COGS_PCT: 'N',
  COGS_TOPUP: 'O',
  PROFIT: 'P',
  PROFIT_PCT: 'Q',
  POAS: 'R',
  CVR: 'S',
  CPC_CAD: 'T',
  CPC_USD: 'U',
  ACTION: 'V',
  WEEK: 'W',
  VA: 'X',
  META_REV: 'Y',
  META_ADS: 'Z',
};

// ── Date serial (Excel/Sheets: days since 1899-12-30) ─────────────────────────

/**
 * Convert a 'YYYY-MM-DD' string to a Sheets/Excel date serial number.
 * 2026-12-01 → 46357
 */
export function toDateSerial(dateStr) {
  const epoch = Date.UTC(1899, 11, 30); // Dec 30, 1899
  const [y, m, d] = dateStr.split('-').map(Number);
  const ts = Date.UTC(y, m - 1, d);
  return Math.round((ts - epoch) / 86400000);
}

/** Format a 'YYYY-MM-DD' as "MON" weekday abbreviation. */
export function weekdayAbbrev(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dt.getUTCDay()];
}

/** "YYYY-MM" → "DEC 26" (month tab name). */
export function monthTabName(yyyymm) {
  const [y, m] = yyyymm.split('-').map(Number);
  const abbrevs = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
    'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  return `${abbrevs[m - 1]} ${String(y).slice(2)}`;
}

/** Date string → "YYYY-MM" */
export function dateToYearMonth(dateStr) {
  return dateStr.slice(0, 7);
}

// ── JWT / OAuth2 token ────────────────────────────────────────────────────────

function base64url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

function mintJwt(payload, privateKey) {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = base64url(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const sign = createSign('RSA-SHA256');
  sign.update(data);
  const sig = base64url(sign.sign(privateKey));
  return `${data}.${sig}`;
}

/** Exchange a service-account JWT for an OAuth2 access token. */
async function getAccessToken(serviceAccount, scope, fetchImpl) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = mintJwt(
    {
      iss: serviceAccount.client_email,
      scope,
      aud: serviceAccount.token_uri || 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    },
    serviceAccount.private_key,
  );

  const tokenUri = serviceAccount.token_uri || 'https://oauth2.googleapis.com/token';
  const res = await fetchImpl(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
  });
  const data = await res.json();
  if (!res.ok || !data.access_token) {
    throw new Error(`Google token exchange failed: ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

// ── Low-level Sheets REST client ──────────────────────────────────────────────

const SHEETS_BASE = 'https://sheets.googleapis.com/v4/spreadsheets';

/**
 * Build a Sheets client for a specific spreadsheet.
 * Lazy token minting — first call fetches a token, cached for ~55 min.
 *
 * @param {string} sheetId  - Spreadsheet ID
 * @param {string} scope    - OAuth2 scope (readonly or read-write)
 * @param {Function} fetchImpl - fetch implementation
 * @returns {{ getMetadata, readValues, writeValues, batchUpdate }}
 */
export function buildSheetsClient(sheetId, scope, fetchImpl = fetch) {
  const saJson = (process.env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  let serviceAccount = null;
  if (saJson) {
    try {
      serviceAccount = JSON.parse(saJson);
    } catch {
      console.warn('[pnl/sheet] GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON');
    }
  }

  let cachedToken = null;
  let tokenExpiresAt = 0;

  async function getToken() {
    if (!serviceAccount) {
      throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON is not set or invalid — Sheets client unavailable');
    }
    if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;
    cachedToken = await getAccessToken(serviceAccount, scope, fetchImpl);
    tokenExpiresAt = Date.now() + 55 * 60 * 1000; // 55 min
    return cachedToken;
  }

  async function sheetsRequest(method, path, body) {
    const token = await getToken();
    const url = `${SHEETS_BASE}/${sheetId}${path}`;
    const init = {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await fetchImpl(url, init);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        `Sheets API error ${res.status} on ${method} ${path}: ${JSON.stringify(json?.error || json)}`,
      );
    }
    return json;
  }

  const isReadonly = scope.includes('.readonly');

  return {
    /** Fetch spreadsheet metadata (tabs, titles). */
    getMetadata() {
      return sheetsRequest('GET', '?includeGridData=false');
    },

    /**
     * Read a range of values.
     * @param {string} range - e.g. "DEC 26!A1:X1"
     * @param {'FORMATTED_VALUE'|'FORMULA'} renderOption
     */
    readValues(range, renderOption = 'FORMATTED_VALUE') {
      const encoded = encodeURIComponent(range);
      return sheetsRequest('GET', `/values/${encoded}?valueRenderOption=${renderOption}`);
    },

    /**
     * Write values to a range (USER_ENTERED interpretation).
     * Throws if scope is readonly.
     */
    writeValues(range, values) {
      if (isReadonly) throw new Error('PNL: Sheets client is readonly (dry-run mode)');
      const encoded = encodeURIComponent(range);
      return sheetsRequest('PUT', `/values/${encoded}?valueInputOption=USER_ENTERED`, {
        range,
        majorDimension: 'ROWS',
        values,
      });
    },

    /**
     * Sheets batchUpdate (for tab operations).
     * Throws if scope is readonly.
     */
    batchUpdate(requests) {
      if (isReadonly) throw new Error('PNL: Sheets client is readonly (dry-run mode)');
      return sheetsRequest('POST', ':batchUpdate', { requests });
    },
  };
}

// ── Higher-level sheet helpers ────────────────────────────────────────────────

/** Read the header row (A1:X1) for a tab and return trimmed uppercase strings. */
export async function readHeaderRow(sheetClient, tabTitle) {
  const range = `'${tabTitle}'!A1:X1`;
  const res = await sheetClient.readValues(range);
  const row = (res.values || [[]])[0] || [];
  return row.map((v) => String(v || '').trim().toUpperCase());
}

/** Validate headers match EXPECTED_HEADERS. Returns array of mismatches. */
export function validateHeaders(headers) {
  const mismatches = [];
  EXPECTED_HEADERS.forEach((expected, i) => {
    const got = (headers[i] || '').trim().toUpperCase();
    if (got !== expected) {
      mismatches.push({ col: i + 1, expected, got });
    }
  });
  return mismatches;
}

/**
 * Read a cell value, also checking if it contains a formula.
 * Returns { value, formula, hasFormula }
 */
export async function readCellInfo(sheetClient, tabTitle, cellA1) {
  const range = `'${tabTitle}'!${cellA1}`;
  const [fmtRes, fmlaRes] = await Promise.all([
    sheetClient.readValues(range, 'FORMATTED_VALUE'),
    sheetClient.readValues(range, 'FORMULA'),
  ]);
  const value = ((fmtRes.values || [[]])[0] || [])[0] ?? '';
  const formula = ((fmlaRes.values || [[]])[0] || [])[0] ?? '';
  const hasFormula = String(formula).startsWith('=');
  return { value, formula, hasFormula };
}

/**
 * Write to a single cell, skipping if it already contains a formula.
 * Returns { written, skipped, old, new: newVal }
 */
export async function writeCell(sheetClient, tabTitle, cellA1, newVal) {
  const { value: old, hasFormula } = await readCellInfo(sheetClient, tabTitle, cellA1);
  if (hasFormula) {
    return { written: false, skipped: true, reason: 'formula', old, new: String(newVal) };
  }
  const range = `'${tabTitle}'!${cellA1}`;
  await sheetClient.writeValues(range, [[newVal]]);
  return { written: true, skipped: false, old, new: String(newVal) };
}

/**
 * Find or create a month tab for a given date.
 * Tab name format: "DEC 26" for December 2026.
 * If the tab doesn't exist and dryRun=true, throws rather than creating.
 * Returns { tabTitle, created }
 */
export async function findOrCreateMonthTab(sheetClient, dateStr, dryRun = false) {
  const yyyymm = dateToYearMonth(dateStr);
  const tabTitle = monthTabName(yyyymm);

  const meta = await sheetClient.getMetadata();
  const sheets = meta.sheets || [];
  const existing = sheets.find(
    (s) => s.properties?.title?.trim().toUpperCase() === tabTitle.toUpperCase(),
  );
  if (existing) return { tabTitle, created: false };

  if (dryRun) {
    console.warn(`[pnl/sheet] Tab "${tabTitle}" not found (dry-run, not creating)`);
    return { tabTitle, created: false, missing: true };
  }

  // Create new tab by duplicating or adding a blank sheet
  // We'll add a blank sheet and populate days
  await sheetClient.batchUpdate([
    {
      addSheet: {
        properties: { title: tabTitle },
      },
    },
  ]);

  // Populate header row + date column
  await populateMonthTab(sheetClient, tabTitle, yyyymm);

  return { tabTitle, created: true };
}

/**
 * Write the header row and date column for a fresh month tab.
 * Row 1: headers. Row 2–32: days 1–31 (A=weekday, B=date serial).
 */
async function populateMonthTab(sheetClient, tabTitle, yyyymm) {
  const [y, m] = yyyymm.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();

  // Header row
  const headerRange = `'${tabTitle}'!A1:X1`;
  await sheetClient.writeValues(headerRange, [EXPECTED_HEADERS]);

  // Day rows
  const dayRows = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${yyyymm}-${String(d).padStart(2, '0')}`;
    dayRows.push([weekdayAbbrev(dateStr), toDateSerial(dateStr)]);
  }
  const dayRange = `'${tabTitle}'!A2:B${1 + daysInMonth}`;
  await sheetClient.writeValues(dayRange, dayRows);
}

/**
 * Assert that the B column cell in the given row matches the expected date serial.
 * Throws if mismatched.
 */
export async function assertDateCell(sheetClient, tabTitle, row, dateStr) {
  const cellA1 = `B${row}`;
  const { value } = await readCellInfo(sheetClient, tabTitle, cellA1);
  const expected = toDateSerial(dateStr);
  const got = Number(value);
  if (got !== expected) {
    throw new Error(
      `[pnl/sheet] Date cell '${tabTitle}'!B${row} mismatch: expected ${expected} (${dateStr}), got ${got}`,
    );
  }
}

/**
 * Read the FX rate from the sheet (search col C for a label, return cell below it).
 * Returns the numeric rate or null if not found.
 */
export async function readFxRateFromSheet(sheetClient, tabTitle, labelText) {
  // Read C2:C40 looking for the label
  const res = await sheetClient.readValues(`'${tabTitle}'!C1:C40`);
  const col = (res.values || []).flat();
  const idx = col.findIndex(
    (v) => String(v || '').trim().toUpperCase() === labelText.toUpperCase(),
  );
  if (idx < 0) return null;
  // The rate is in the row below the label
  const rateCellRow = idx + 2; // 1-based + 1
  const rateRes = await sheetClient.readValues(`'${tabTitle}'!C${rateCellRow}`);
  const rateVal = ((rateRes.values || [[]])[0] || [])[0];
  return rateVal != null ? parseFloat(rateVal) || null : null;
}
