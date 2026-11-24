/**
 * Static shoe size chart HTML for appending to product descriptions.
 * Women: EU 35–43 → US 4–12.5, UK 2–10.5
 * Men: EU 40–48 → US 6–14, UK 5–13
 *
 * `shoeSizeChartHtml` builds the same conversion with one row per half size
 * (Size (US) / Size (UK)), and puts the shop's size column first.
 */
import { detectShoeListing, SHOE_SIZE_CHART_MEN, SHOE_SIZE_CHART_WOMEN } from './shoeSizes.js';

function fmtHalf(n) {
  return n % 1 === 0 ? String(n) : n.toFixed(1);
}

function shoeRows(gender) {
  const chart = gender === 'men' ? SHOE_SIZE_CHART_MEN : SHOE_SIZE_CHART_WOMEN;
  const rows = [];
  for (const [eu, usList] of Object.entries(chart)) {
    for (const us of usList) {
      const uk = gender === 'men' ? us - 1 : us - 2;
      rows.push({ eu: String(eu), us: fmtHalf(us), uk: fmtHalf(uk) });
    }
  }
  return rows;
}

function isUkMarket(market, locale) {
  const m = String(market || '').toUpperCase();
  const loc = String(locale || '').toLowerCase();
  return m === 'UK' || m === 'GB' || loc.includes('en-gb') || loc === 'gb';
}

/**
 * @param {{ gender?: 'women'|'men', market?: string, locale?: string }} opts
 */
export function shoeSizeChartHtml({ gender = 'women', market = 'US', locale = '' } = {}) {
  const g = gender === 'men' ? 'men' : 'women';
  const ukFirst = isUkMarket(market, locale);
  const cols = ukFirst
    ? [['uk', 'Size (UK)'], ['eu', 'EU'], ['us', 'Size (US)']]
    : [['us', 'Size (US)'], ['eu', 'EU'], ['uk', 'Size (UK)']];
  const title = g === 'men' ? "Men's Size Chart" : "Women's Size Chart";
  const th = 'border:1px solid #ccc;padding:6px 10px;background:#f3f3f3;color:#222;font-weight:600';
  const td = 'border:1px solid #ccc;padding:5px 10px;text-align:center;color:#222;background:#fff';
  const head = cols.map(([_, label]) => `<th style="${th}">${label}</th>`).join('');
  const body = shoeRows(g).map((row) => {
    const cells = cols.map(([key]) => `<td style="${td}">${row[key]}</td>`).join('');
    return `<tr>${cells}</tr>`;
  }).join('');
  return `<details style="color:#222">
<summary style="cursor:pointer;color:#222;font-weight:600">Size chart</summary>
<h3 style="color:#222;margin:8px 0">${title}</h3>
<table style="border-collapse:collapse;font-size:13px;width:100%;max-width:420px;color:#222;background:#fff">
<thead><tr>${head}</tr></thead>
<tbody>${body}</tbody>
</table>
</details>`.trim();
}

/** Chart HTML when tags or category say WOMEN>SHOES / MEN>SHOES, else ''. */
export function shoeChartForListing({ tags, category, market, locale, gender } = {}) {
  const list = Array.isArray(tags) ? tags : String(tags || '').split(/[>,]/);
  const blob = [...list, category, gender].filter(Boolean).join(' ').toUpperCase();
  const shoe = detectShoeListing(list) || blob.includes('SHOES') || blob.includes('FOOTWEAR');
  if (!shoe) return '';
  const men = /\bMEN\b/.test(blob) && !/\bWOMEN\b/.test(blob);
  const g = gender === 'men' || gender === 'women' ? gender : (men ? 'men' : 'women');
  return shoeSizeChartHtml({ gender: g, market, locale });
}

export const WOMEN_SHOE_SIZE_CHART_HTML = `<h3>Women's Size Chart</h3>
<table style="border-collapse:collapse;font-size:13px;width:100%;max-width:360px">
<thead><tr style="background:#f4f4f4">
<th style="border:1px solid #ddd;padding:6px 10px">EU</th>
<th style="border:1px solid #ddd;padding:6px 10px">US</th>
<th style="border:1px solid #ddd;padding:6px 10px">UK</th>
</tr></thead>
<tbody>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">35</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">4 – 4.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">2 – 2.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">36</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">5 – 5.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">3 – 3.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">37</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">6 – 6.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">4 – 4.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">38</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">7 – 7.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">5 – 5.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">39</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">8 – 8.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">6 – 6.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">40</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">9 – 9.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">7 – 7.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">41</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">10 – 10.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">8 – 8.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">42</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">11 – 11.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">9 – 9.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">43</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">12 – 12.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">10 – 10.5</td></tr>
</tbody>
</table>`.trim();

export const MEN_SHOE_SIZE_CHART_HTML = `<h3>Men's Size Chart</h3>
<table style="border-collapse:collapse;font-size:13px;width:100%;max-width:360px">
<thead><tr style="background:#f4f4f4">
<th style="border:1px solid #ddd;padding:6px 10px">EU</th>
<th style="border:1px solid #ddd;padding:6px 10px">US</th>
<th style="border:1px solid #ddd;padding:6px 10px">UK</th>
</tr></thead>
<tbody>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">40</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">6 – 6.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">5 – 5.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">41</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">7 – 7.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">6 – 6.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">42</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">8 – 8.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">7 – 7.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">43</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">9 – 9.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">8 – 8.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">44</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">10 – 10.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">9 – 9.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">45</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">11 – 11.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">10 – 10.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">46</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">12 – 12.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">11 – 11.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">47</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">13 – 13.5</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">12 – 12.5</td></tr>
<tr><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">48</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">14</td><td style="border:1px solid #ddd;padding:5px 10px;text-align:center">13</td></tr>
</tbody>
</table>`.trim();
