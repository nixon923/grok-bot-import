/**
 * Competitor shoe size labels → target store market (US/UK/EU mislabel fix).
 */
import { detectShoeListing } from '../importv2/shoeSizes.js';
import { isSizeOptionName } from '../importv2/locale.js';

const WOMEN_US_UK = [
  [5, 2.5], [5.5, 3], [6, 3.5], [6.5, 4], [7, 4.5], [7.5, 5], [8, 5.5], [8.5, 6],
  [9, 6.5], [9.5, 7], [10, 7.5], [10.5, 8], [11, 8.5], [11.5, 9], [12, 9.5],
];
const MEN_US_UK = [
  [6.5, 5.5], [7, 6], [7.5, 6.5], [8, 7], [8.5, 7.5], [9, 8], [9.5, 8.5], [10, 9],
  [10.5, 9.5], [11, 10], [11.5, 10.5], [12, 11], [12.5, 11.5], [13, 12], [13.5, 12.5], [14, 13],
];

function parseNum(raw) {
  const s = String(raw || '').replace(/^(US|UK|EU)\s*/i, '').trim();
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : null;
}

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function inferSourceSystem(nums, competitorCurrency, targetMarket) {
  const m = median(nums);
  if (m == null) return 'US';
  if (m >= 33 && m <= 50) return 'EU';
  const cur = String(competitorCurrency || '').toUpperCase();
  const market = String(targetMarket || '').toUpperCase();
  if (market === 'UK' && (cur === 'USD' || cur === 'US' || (m >= 5 && m <= 13))) return 'US';
  if (cur === 'GBP' && m >= 3 && m <= 12) return 'UK';
  if (m >= 3 && m <= 9 && m < 10 && market !== 'UK') return 'UK';
  return 'US';
}

function usToUk(us, gender) {
  const table = gender === 'men' ? MEN_US_UK : WOMEN_US_UK;
  let best = null;
  let dist = Infinity;
  for (const [u, k] of table) {
    const d = Math.abs(u - us);
    if (d < dist) { dist = d; best = k; }
  }
  return best != null ? (best % 1 === 0 ? String(best) : best.toFixed(1)) : String(us);
}

function ukToUs(uk, gender) {
  const table = gender === 'men' ? MEN_US_UK : WOMEN_US_UK;
  let best = null;
  let dist = Infinity;
  for (const [u, k] of table) {
    const d = Math.abs(k - uk);
    if (d < dist) { dist = d; best = u; }
  }
  return best != null ? (best % 1 === 0 ? String(best) : best.toFixed(1)) : String(uk);
}

function fmtEu(n) {
  return n % 1 === 0 ? String(n) : n.toFixed(1);
}

function euToTarget(eu, market, gender) {
  const table = gender === 'men' ? MEN_US_UK : WOMEN_US_UK;
  const m = String(market).toUpperCase();
  if (m === 'DE') return fmtEu(eu);
  const row = table.find(([us]) => Math.abs(us - (eu - 33)) < 1.5);
  if (!row) return fmtEu(eu);
  if (m === 'UK') return usToUk(row[0], gender);
  return row[0] % 1 === 0 ? String(row[0]) : row[0].toFixed(1);
}

/**
 * @param {string[]} sizeLabels
 * @param {{ market?: string, gender?: string, competitorCurrency?: string, competitorMarket?: string }} ctx
 */
export function normalizeCompetitorShoeSizes(sizeLabels, ctx = {}) {
  const market = String(ctx.market || 'US').toUpperCase();
  const gender = ctx.gender === 'men' ? 'men' : 'women';
  const nums = sizeLabels.map(parseNum).filter((n) => n != null);
  if (!nums.length) return sizeLabels;
  const source = inferSourceSystem(nums, ctx.competitorCurrency || ctx.competitorMarket, ctx.market);

  return sizeLabels.map((label) => {
    const n = parseNum(label);
    if (n == null) return label;
    if (source === 'EU') return euToTarget(n, market, gender);
    if (market === 'UK' && source === 'US') return usToUk(n, gender);
    if (market === 'US' && source === 'UK') return ukToUs(n, gender);
    if (market === 'DE' && source === 'US') {
      const table = gender === 'men' ? MEN_US_UK : WOMEN_US_UK;
      const row = table.find(([us]) => Math.abs(us - n) < 0.35);
      if (row) return fmtEu(39 + (row[0] - 6) * 1.5);
    }
    return label;
  });
}

export function applySpyShoeSizeOption(shopifyOptions, tags, store, payload = {}) {
  if (!detectShoeListing(tags || payload.tags || [])) return shopifyOptions;
  const sizeOpt = (shopifyOptions || []).find((o) => isSizeOptionName(o.name));
  if (!sizeOpt?.values?.length) return shopifyOptions;
  const genderTag = (tags || []).find((t) => /^(WOMEN|MEN)$/i.test(t));
  const gender = genderTag?.toUpperCase() === 'MEN' ? 'men' : 'women';
  const labels = sizeOpt.values.map((v) => String(v.name || v.value || '').trim());
  const normalized = normalizeCompetitorShoeSizes(labels, {
    market: store?.market || 'US',
    gender,
    competitorCurrency: payload.competitor_currency || payload.scraped_currency,
  });
  const next = (shopifyOptions || []).map((opt) => {
    if (opt !== sizeOpt) return opt;
    return {
      ...opt,
      values: opt.values.map((v, i) => ({ ...v, name: normalized[i] ?? v.name, value: normalized[i] ?? v.value })),
    };
  });
  return next;
}