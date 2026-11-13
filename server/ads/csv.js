// Pythago-exact CSV export (spec §10). UTF-8 without BOM, \n endings,
// RFC-4180 quoting. 45 columns; [A] = ads currency, [S] = store currency.
// The 30d block is the selected range; 14d and 7d end on the range end.

const HEADER_TEMPLATE = [
  'Product Name', 'External ID', 'Status', 'Variant Count', 'Tags', 'Published At',
  'Cost (30d) [A]', 'Cost (30d) [S]', 'Impressions (30d)', 'Clicks (30d)', 'CTR (30d)',
  'CPC (30d) [A]', 'CPC (30d) [S]', 'CPA (30d) [A]', 'CPA (30d) [S]',
  'Conversions (30d)', 'Conversion Value (30d) [S]', 'Conversion Value (30d) [A]',
  'Offline Quantity (30d)', 'Offline Revenue (30d) [S]', 'Offline Revenue (30d) [A]',
  'Offline Refunds (30d) [S]', 'ROAS (30d)',
  'Cost (14d) [A]', 'Cost (14d) [S]', 'Impressions (14d)', 'Clicks (14d)', 'CTR (14d)',
  'Conversion Value (14d) [S]', 'Conversion Value (14d) [A]',
  'Offline Revenue (14d) [S]', 'Offline Refunds (14d) [S]', 'ROAS (14d)',
  'Cost (7d) [A]', 'Cost (7d) [S]', 'Impressions (7d)', 'Clicks (7d)', 'CTR (7d)',
  'Conversion Value (7d) [S]', 'Conversion Value (7d) [A]',
  'Offline Revenue (7d) [S]', 'Offline Refunds (7d) [S]', 'ROAS (7d)',
  'Currency (Google Ads)', 'Currency (Store)',
];

export function csvHeader(adsCur, storeCur) {
  return HEADER_TEMPLATE.map((name) => name.replace('[A]', `[${adsCur}]`).replace('[S]', `[${storeCur}]`)).join(',');
}

function money(value) {
  return (Number(value) || 0).toFixed(2);
}

function pct4(value) {
  return (Number(value) || 0).toFixed(4);
}

function int(value) {
  return String(Math.round(Number(value) || 0));
}

// RFC 4180: quote when the field holds a comma, a quote or a newline.
function quote(value) {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function windowCells(block) {
  return [
    money(block.cost_ads), money(block.cost_store),
    int(block.impressions), int(block.clicks), pct4(block.ctr),
    money(block.cv_store), money(block.cv_ads),
    money(block.cv_store), money(block.refunds_store), money(block.roas),
  ];
}

export function csvRow(row, currencies) {
  const r = row.range;
  const cells = [
    row.title, row.product_id, row.status, int(row.variant_count),
    (row.tags || []).join(', '), (row.published_at || '').slice(0, 10),
    money(r.cost_ads), money(r.cost_store),
    int(r.impressions), int(r.clicks), pct4(r.ctr),
    money(r.cpc_ads), money(r.cpc_store), money(r.cpa_ads), money(r.cpa_store),
    money(r.conv), money(r.cv_store), money(r.cv_ads),
    int(r.qty), money(r.cv_store), money(r.cv_ads),
    money(r.refunds_store), money(r.roas),
    ...windowCells(row.d14),
    ...windowCells(row.d7),
    currencies.ads, currencies.store,
  ];
  return cells.map(quote).join(',');
}

// result is queryProducts(db, { ...params, all: true }).
export function toCsv(result) {
  const lines = [csvHeader(result.currencies.ads, result.currencies.store)];
  for (const row of result.rows) lines.push(csvRow(row, result.currencies));
  return `${lines.join('\n')}\n`;
}
