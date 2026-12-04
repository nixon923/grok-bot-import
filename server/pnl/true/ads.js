// True-profit ads spend fetcher.
// Reuses existing Composio GAQL reader for Google Ads.
// Reads Shop ads from month-tab K column (manual entry).
import { fetchAdsDay } from '../ads.js';

/**
 * Fetch Google Ads spend (CAD) + Shop channel ads (store currency) for a day.
 *
 * @param {Function} adsSearch   - Composio GAQL search function
 * @param {object|null} sheetClient - Google Sheets client (may be null)
 * @param {object}   cfg          - store config
 * @param {string}   date         - 'YYYY-MM-DD'
 * @param {string}   tabTitle     - month tab name e.g. "NOV 26"
 * @returns {Promise<TrueAdsResult>}
 */
export async function fetchTrueAds(adsSearch, sheetClient, cfg, date, tabTitle) {
  const warnings = [];
  const flags = [];

  // 1. Google Ads from Composio (native currency = CAD for Adler)
  const adsResult = await fetchAdsDay(adsSearch, cfg, date);
  const googleCAD = adsResult.spendCAD;
  if (adsResult.error) {
    warnings.push(`Google Ads fetch error: ${adsResult.error}`);
  }
  if (googleCAD == null) {
    flags.push('GOOGLE_ADS_UNAVAILABLE');
  }

  // 2. Shop ads from month-tab column K
  let shopAds = 0;
  if (sheetClient && tabTitle) {
    try {
      shopAds = await readShopAdsFromTab(sheetClient, tabTitle, date);
    } catch (err) {
      warnings.push(`Shop ads read failed from ${tabTitle}: ${err.message}`);
      flags.push('SHOP_ADS_UNAVAILABLE');
    }
  } else {
    flags.push('SHOP_ADS_UNAVAILABLE:no_sheet_client');
    warnings.push('Shop ads unavailable: no sheet client');
  }

  return {
    googleCAD,
    shopAds,       // in store currency (USD)
    cpcCAD: adsResult.cpcCAD,
    clicks: adsResult.clicks,
    adsCurrency: adsResult.currency || cfg.adsCurrency,
    warnings,
    flags,
  };
}

/**
 * Read the Shop ads value from column K of the month tab for a given date.
 * K column is manually entered; return 0 if the cell is blank.
 *
 * Row number = day-of-month + 1 (row 1 = header, row 2 = day 1 ... row 32 = day 31).
 */
async function readShopAdsFromTab(sheetClient, tabTitle, date) {
  const day = parseInt(date.split('-')[2], 10);
  const rowNum = day + 1;
  const cellA1 = `K${rowNum}`;
  const range = `'${tabTitle}'!${cellA1}`;
  const res = await sheetClient.readValues(range);
  const val = ((res.values || [[]])[0] || [])[0];
  if (val == null || val === '') return 0;
  const num = parseFloat(val);
  return Number.isFinite(num) ? num : 0;
}
