/**
 * Static shoe size chart HTML for appending to product descriptions.
 * Women: US 4–12.5 / UK 2–10.5 / EU 35–43
 * Men:   US 6–14   / UK 5–13   / EU 40–48
 *
 * One row per half-size. No inline styles — uses `class="shoes-size-chart"`.
 * Column order depends on the store's market:
 *   US or CA: US, UK, EU
 *   UK:       UK, US, EU
 *   DE/EU:    EU, UK, US
 */
import { detectShoeListing, SHOE_SIZE_CHART_MEN, SHOE_SIZE_CHART_WOMEN } from './shoeSizes.js';

// Chart title per store language ([women, men]). EU / UK / US column names are the same everywhere.
const SHOE_TITLES = {
  en: ["Women's Size Chart", "Men's Size Chart"],
  de: ['Größentabelle Damen', 'Größentabelle Herren'],
  fr: ['Guide des tailles femme', 'Guide des tailles homme'],
  nl: ['Maattabel dames', 'Maattabel heren'],
  es: ['Guía de tallas mujer', 'Guía de tallas hombre'],
  it: ['Tabella taglie donna', 'Tabella taglie uomo'],
};

function shoeTitle(gender, lang) {
  const base = String(lang || '').trim().toLowerCase().slice(0, 2);
  const titles = SHOE_TITLES[base] || SHOE_TITLES.en;
  return gender === 'men' ? titles[1] : titles[0];
}

function fmtHalf(n) {
  return n % 1 === 0 ? String(n) : n.toFixed(1);
}

/** Source-of-truth women's data: each entry is { us, uk, eu }. */
export const WOMEN_ROWS = [
  { us: 4,    uk: 2,    eu: 35 },
  { us: 4.5,  uk: 2.5,  eu: 35 },
  { us: 5,    uk: 3,    eu: 36 },
  { us: 5.5,  uk: 3.5,  eu: 36 },
  { us: 6,    uk: 4,    eu: 37 },
  { us: 6.5,  uk: 4.5,  eu: 37 },
  { us: 7,    uk: 5,    eu: 38 },
  { us: 7.5,  uk: 5.5,  eu: 38 },
  { us: 8,    uk: 6,    eu: 39 },
  { us: 8.5,  uk: 6.5,  eu: 39 },
  { us: 9,    uk: 7,    eu: 40 },
  { us: 9.5,  uk: 7.5,  eu: 40 },
  { us: 10,   uk: 8,    eu: 41 },
  { us: 10.5, uk: 8.5,  eu: 41 },
  { us: 11,   uk: 9,    eu: 42 },
  { us: 11.5, uk: 9.5,  eu: 42 },
  { us: 12,   uk: 10,   eu: 43 },
  { us: 12.5, uk: 10.5, eu: 43 },
];

/** Men's data derived from SHOE_SIZE_CHART_MEN: one row per half-size. */
export function menRows() {
  const rows = [];
  for (const [eu, usList] of Object.entries(SHOE_SIZE_CHART_MEN)) {
    for (const us of usList) {
      rows.push({ us, uk: us - 1, eu: Number(eu) });
    }
  }
  return rows;
}

function shoeRows(gender) {
  return gender === 'men' ? menRows() : [...WOMEN_ROWS];
}

function isUkMarket(market, locale) {
  const m = String(market || '').toUpperCase();
  const loc = String(locale || '').toLowerCase();
  return m === 'UK' || m === 'GB' || loc.includes('en-gb') || loc === 'gb';
}

function isEuMarket(market) {
  const m = String(market || '').toUpperCase();
  return m === 'DE' || m === 'EU' || m === 'AT' || m === 'FR' || m === 'IT' || m === 'ES' || m === 'NL';
}

/**
 * Column order by market. Returns array of [key, header].
 */
export function columnOrder(market, locale) {
  if (isUkMarket(market, locale)) return [['uk', 'UK'], ['us', 'US'], ['eu', 'EU']];
  if (isEuMarket(market)) return [['eu', 'EU'], ['uk', 'UK'], ['us', 'US']];
  return [['us', 'US'], ['uk', 'UK'], ['eu', 'EU']];
}

/**
 * Filter rows to only include sizes covering the product's actual range.
 * sizeRange is { min, max } in the market's primary size system,
 * or null to include all rows.
 */
function filterRows(rows, sizeRange, primaryKey) {
  if (!sizeRange) return rows;
  const lo = Number(sizeRange.min);
  const hi = Number(sizeRange.max);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return rows;
  return rows.filter((row) => row[primaryKey] >= lo && row[primaryKey] <= hi);
}

/**
 * @param {{ gender?: 'women'|'men', market?: string, locale?: string, sizeRange?: {min:number,max:number} }} opts
 */
export function shoeSizeChartHtml({ gender = 'women', market = 'US', locale = '', sizeRange = null, lang = 'en' } = {}) {
  const g = gender === 'men' ? 'men' : 'women';
  const cols = columnOrder(market, locale);
  const primaryKey = cols[0][0]; // first column is the primary size system
  let rows = shoeRows(g);
  rows = filterRows(rows, sizeRange, primaryKey);
  if (!rows.length) rows = shoeRows(g); // fallback to full chart
  const title = shoeTitle(g, lang);
  const head = cols.map(([, label]) => `<th>${label}</th>`).join('');
  const body = rows.map((row) => {
    const cells = cols.map(([key]) => `<td>${fmtHalf(row[key])}</td>`).join('');
    return `    <tr>${cells}</tr>`;
  }).join('\n');
  return `<h3>${title}</h3>
<table class="shoes-size-chart">
  <thead><tr>${head}</tr></thead>
  <tbody>
${body}
  </tbody>
</table>`.trim();
}

/** Chart HTML when tags or category say WOMEN>SHOES / MEN>SHOES, else ''. */
export function shoeChartForListing({ tags, category, market, locale, gender, sizeRange, lang } = {}) {
  const list = Array.isArray(tags) ? tags : String(tags || '').split(/[>,]/);
  const blob = [...list, category, gender].filter(Boolean).join(' ').toUpperCase();
  const shoe = detectShoeListing(list) || blob.includes('SHOES') || blob.includes('FOOTWEAR');
  if (!shoe) return '';
  const men = /\bMEN\b/.test(blob) && !/\bWOMEN\b/.test(blob);
  const g = gender === 'men' || gender === 'women' ? gender : (men ? 'men' : 'women');
  return shoeSizeChartHtml({ gender: g, market, locale, sizeRange, lang });
}

/** Backward-compat aliases — old code may import these. */
export const WOMEN_SHOE_SIZE_CHART_HTML = shoeSizeChartHtml({ gender: 'women', market: 'US' });
export const MEN_SHOE_SIZE_CHART_HTML = shoeSizeChartHtml({ gender: 'men', market: 'US' });
