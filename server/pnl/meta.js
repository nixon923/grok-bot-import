// Meta ad spend fetch for P&L.

/**
 * Fetch Meta ad spend for a single date.
 * Returns { spend, currency } or null if metaGet is null.
 * spend is in the ad account's native currency.
 */
export async function fetchMetaDay(metaGet, cfg, date) {
  if (!metaGet || !cfg.metaAdAccountId) return null;

  const actId = String(cfg.metaAdAccountId).startsWith('act_')
    ? cfg.metaAdAccountId
    : `act_${cfg.metaAdAccountId}`;

  try {
    const data = await metaGet(`/${actId}/insights`, {
      level: 'account',
      fields: 'spend,account_currency',
      time_range: JSON.stringify({ since: date, until: date }),
      time_increment: 1,
    });

    const rows = data?.data || [];
    if (!rows.length) return { spend: 0, currency: 'USD' };

    const row = rows[0];
    return {
      spend: parseFloat(row.spend ?? 0) || 0,
      currency: row.account_currency || 'USD',
    };
  } catch (err) {
    console.warn(`[pnl/meta] fetchMetaDay failed for ${cfg.slug} ${date}:`, err?.message || err);
    return { spend: null, currency: null, error: err?.message || String(err) };
  }
}
