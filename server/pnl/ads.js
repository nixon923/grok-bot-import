// Google Ads spend fetch for P&L via Composio GAQL.

/**
 * Fetch total ad spend and clicks for a single date from Google Ads.
 * Uses customer-level aggregation (not campaign-level) for speed.
 *
 * Returns { spendCAD, clicks, cpcCAD, currency }
 * spendCAD is in the account's native currency (usually CAD for Adler stores).
 */
export async function fetchAdsDay(adsSearch, cfg, date) {
  const query =
    `SELECT metrics.cost_micros, metrics.clicks ` +
    `FROM customer ` +
    `WHERE segments.date = '${date}'`;

  let totalCostMicros = 0;
  let totalClicks = 0;
  let currency = cfg.adsCurrency || 'CAD';

  try {
    const result = await adsSearch(query);
    // result is array of rows or { results: [...] }
    const rows = Array.isArray(result) ? result : (result?.results || []);
    for (const row of rows) {
      totalCostMicros += Number(row?.metrics?.cost_micros ?? 0) || 0;
      totalClicks += Number(row?.metrics?.clicks ?? 0) || 0;
    }
  } catch (err) {
    console.warn(`[pnl/ads] fetchAdsDay failed for ${cfg.slug} ${date}:`, err?.message || err);
    return { spendCAD: null, clicks: null, cpcCAD: null, currency, error: err?.message || String(err) };
  }

  const spendCAD = totalCostMicros / 1e6;
  const cpcCAD = totalClicks > 0 ? Math.round((spendCAD / totalClicks) * 10000) / 10000 : null;

  return { spendCAD, clicks: totalClicks, cpcCAD, currency };
}
