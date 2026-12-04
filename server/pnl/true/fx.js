// FX rate resolver for true-profit P&L.
// Modes:
//   sheet_fixed_rate (default): read the "CAD TO USD" cell from the month tab (C37 or labeled)
//   boc_daily: fetch BoC Valet API FXUSDCAD for previous business day; cache in pnl_fx

const BOC_VALET_BASE = 'https://www.bankofcanada.ca/valet';

/**
 * Resolve the CAD → store-currency FX rate for a given date.
 *
 * @param {object}   cfg              - store config (cadToStoreFxFallback, sheetTitle)
 * @param {object|null} sheetClient   - Sheets client
 * @param {object}   db               - SQLite DB (for BoC cache)
 * @param {string}   date             - 'YYYY-MM-DD' target date
 * @param {object}   [opts]
 * @param {string}   [opts.fxMode]    - 'sheet_fixed_rate' | 'boc_daily' | undefined → use SETTINGS/default
 * @param {string}   [opts.tabTitle]  - month tab title for sheet read
 * @param {Function} [opts.fetchImpl] - fetch implementation
 * @returns {Promise<{ rate: number, source: string, warnings: string[] }>}
 */
export async function resolveFxRate(cfg, sheetClient, db, date, opts = {}) {
  const { fxMode = 'sheet_fixed_rate', tabTitle, fetchImpl = fetch } = opts;
  const warnings = [];

  if (fxMode === 'boc_daily') {
    try {
      const rate = await getBocRate(db, date, 'FXUSDCAD', fetchImpl);
      if (rate) {
        // BoC reports CAD per USD. We want CAD → USD = 1 / (CAD per USD) = USD per CAD.
        // FXUSDCAD = USD per CAD (how many USD you get for 1 CAD)
        // Actually BoC FXUSDCAD = how many USD per 1 CAD
        // So rate is already CAD → USD.
        return { rate, source: 'boc_daily' };
      }
    } catch (err) {
      warnings.push(`BoC FX rate fetch failed: ${err.message}`);
    }
    // Fall through to sheet or fallback
    warnings.push('BoC FX unavailable, falling back to sheet or config rate');
  }

  // Sheet fixed rate
  if (sheetClient && tabTitle) {
    try {
      const sheetRate = await readCadToUsdFromSheet(sheetClient, tabTitle);
      if (sheetRate && sheetRate > 0) {
        return { rate: sheetRate, source: 'sheet_fixed_rate', warnings };
      }
    } catch (err) {
      warnings.push(`Sheet FX rate read failed: ${err.message}`);
    }
  }

  // Config fallback
  const fallback = cfg.cadToStoreFxFallback;
  if (fallback && fallback > 0) {
    warnings.push(`Using config fallback FX rate: ${fallback}`);
    return { rate: fallback, source: 'config_fallback', warnings };
  }

  throw new Error(`No FX rate available for ${cfg.slug} on ${date} (mode: ${fxMode})`);
}

/**
 * Read "CAD TO USD" rate from the month tab.
 * Looks for the label in column C (rows 1–50), reads the numeric value in the cell below.
 * Also tries the fixed cell C37 if the label is not found.
 */
async function readCadToUsdFromSheet(sheetClient, tabTitle) {
  const res = await sheetClient.readValues(`'${tabTitle}'!C1:C50`);
  const col = (res.values || []).flat();
  const idx = col.findIndex(
    (v) => String(v || '').trim().toUpperCase() === 'CAD TO USD',
  );
  if (idx >= 0) {
    const rateRow = idx + 2; // 1-based + 1
    const rateRes = await sheetClient.readValues(`'${tabTitle}'!C${rateRow}`);
    const val = ((rateRes.values || [[]])[0] || [])[0];
    if (val != null) {
      const r = parseFloat(val);
      if (Number.isFinite(r) && r > 0) return r;
    }
  }
  // Try C37 as a fixed fallback
  const c37Res = await sheetClient.readValues(`'${tabTitle}'!C37`);
  const c37Val = ((c37Res.values || [[]])[0] || [])[0];
  if (c37Val != null) {
    const r = parseFloat(c37Val);
    if (Number.isFinite(r) && r > 0) return r;
  }
  return null;
}

// ── BoC Valet API ─────────────────────────────────────────────────────────────

/**
 * Get the BoC daily rate for `seriesName` on `date`.
 * Uses previous business day if the date is a weekend/holiday.
 * Caches in pnl_fx table.
 */
async function getBocRate(db, date, seriesName, fetchImpl) {
  // Check cache
  const cached = db.prepare(
    `SELECT rate FROM pnl_fx WHERE date = ? AND pair = ?`,
  ).get(date, seriesName);
  if (cached) return cached.rate;

  // Find the last business day on or before `date`
  const lookupDate = prevBusinessDay(date);

  // Check cache for lookupDate
  const cachedLookup = db.prepare(
    `SELECT rate FROM pnl_fx WHERE date = ? AND pair = ?`,
  ).get(lookupDate, seriesName);
  if (cachedLookup) {
    // Cache under the requested date too
    db.prepare(
      `INSERT OR IGNORE INTO pnl_fx (date, pair, rate, source, fetched_at)
       VALUES (?, ?, ?, 'boc_valet', datetime('now'))`,
    ).run(date, seriesName, cachedLookup.rate);
    return cachedLookup.rate;
  }

  // Fetch from BoC Valet API
  // Date range: lookupDate to lookupDate
  const url = `${BOC_VALET_BASE}/observations/${seriesName}/json?start_date=${lookupDate}&end_date=${lookupDate}`;
  const res = await fetchImpl(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    throw new Error(`BoC Valet API returned ${res.status} for ${url}`);
  }
  const json = await res.json();
  const obs = json.observations || [];
  if (!obs.length) {
    throw new Error(`No BoC observation for ${seriesName} on ${lookupDate}`);
  }

  // BoC reports FXUSDCAD = USD per CAD (value is how many USD you get for 1 CAD)
  const val = obs[obs.length - 1]?.[seriesName]?.v;
  if (!val) throw new Error(`BoC observation missing value for ${seriesName}`);
  const rate = parseFloat(val);
  if (!Number.isFinite(rate) || rate <= 0) throw new Error(`Invalid BoC rate: ${val}`);

  // Cache for both lookupDate and requested date
  db.prepare(
    `INSERT OR REPLACE INTO pnl_fx (date, pair, rate, source, fetched_at)
     VALUES (?, ?, ?, 'boc_valet', datetime('now'))`,
  ).run(lookupDate, seriesName, rate);
  if (lookupDate !== date) {
    db.prepare(
      `INSERT OR IGNORE INTO pnl_fx (date, pair, rate, source, fetched_at)
       VALUES (?, ?, ?, 'boc_valet', datetime('now'))`,
    ).run(date, seriesName, rate);
  }
  return rate;
}

/** Return date string for the previous business day on or before `date`. */
function prevBusinessDay(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  // Go back until we hit a weekday (Mon–Fri)
  for (let i = 0; i < 7; i++) {
    const dow = dt.getUTCDay();
    if (dow >= 1 && dow <= 5) break;
    dt.setUTCDate(dt.getUTCDate() - 1);
  }
  return dt.toISOString().slice(0, 10);
}

/**
 * Pre-load a BoC rate into the cache directly (used by test fixtures).
 */
export function seedFxCache(db, date, pair, rate) {
  db.prepare(
    `INSERT OR REPLACE INTO pnl_fx (date, pair, rate, source, fetched_at)
     VALUES (?, ?, ?, 'fixture', datetime('now'))`,
  ).run(date, pair, rate);
}
