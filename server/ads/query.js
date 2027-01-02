// Aggregates SQLite daily rows into per-parent product rows, filters, sorts, totals.
// Conversions between currencies happen per day with that day's stored rate, then sum.
import { presetById } from './presets.js';
import { getReportingTz, tzLabel } from '../lib/reportingDay.js';
import { getAccount, yesterdayIn } from './sync.js';
import { TO_USD } from '../spy/fx.js';

function shiftDays(date, delta) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

// Σ google metrics per product over [from, to], converted per day. product_id '' = Unmapped.
function adsAgg(db, slug, from, to, adsCur, storeCur) {
  const same = adsCur && adsCur === storeCur;
  // Spend in USD for the spend filter: per day with that day's ads→USD rate.
  const usdSame = adsCur === 'USD';
  const usdJoin = !usdSame && adsCur && storeCur !== 'USD';
  const rows = db.prepare(
    `SELECT a.product_id,
            ${usdSame ? 'SUM(a.cost_micros) / 1000000.0' : usdJoin ? 'SUM(a.cost_micros / 1000000.0 * COALESCE(fxu.rate, 0))' : 'NULL'} AS cost_usd,
            ${usdJoin ? 'SUM(CASE WHEN fxu.rate IS NULL THEN 1 ELSE 0 END)' : '0'} AS usd_missing,
            SUM(a.impressions) AS impressions,
            SUM(a.clicks) AS clicks,
            SUM(a.cost_micros) / 1000000.0 AS cost_ads,
            SUM(a.cost_micros / 1000000.0 * ${same ? '1' : 'COALESCE(fx.rate, 0)'}) AS cost_store,
            SUM(a.conversions) AS conv,
            ${same ? '0' : 'SUM(CASE WHEN fx.rate IS NULL THEN 1 ELSE 0 END)'} AS fx_missing,
            SUM(a.conversions_value) AS google_cv_ads,
            MAX(a.title) AS title
     FROM ads_daily a
     ${same ? '' : 'LEFT JOIN fx_daily fx ON fx.date = a.date AND fx.base = ? AND fx.quote = ?'}
     ${usdJoin ? "LEFT JOIN fx_daily fxu ON fxu.date = a.date AND fxu.base = ? AND fxu.quote = 'USD'" : ''}
     WHERE a.store_slug = ? AND a.channel = 'google' AND a.date >= ? AND a.date <= ?
     GROUP BY a.product_id`,
  ).all(...(same ? [] : [adsCur, storeCur]), ...(usdJoin ? [adsCur] : []), slug, from, to);
  const map = new Map();
  for (const row of rows) map.set(row.product_id, row);
  return map;
}

// Σ shopify qty/revenue/refunds per product over [from, to], converted per day to ads currency.
function shopAgg(db, slug, from, to, adsCur, storeCur) {
  const same = adsCur && adsCur === storeCur;
  const rows = db.prepare(
    `SELECT s.product_id,
            SUM(s.qty) AS qty,
            SUM(s.revenue) AS cv_store,
            SUM(s.revenue * ${same ? '1' : 'COALESCE(fx.rate, 0)'}) AS cv_ads,
            SUM(s.refunds) AS refunds_store,
            ${same ? '0' : 'SUM(CASE WHEN fx.rate IS NULL THEN 1 ELSE 0 END)'} AS fx_missing,
            SUM(s.refunds * ${same ? '1' : 'COALESCE(fx.rate, 0)'}) AS refunds_ads
     FROM ads_shop_daily s
     ${same ? '' : 'LEFT JOIN fx_daily fx ON fx.date = s.date AND fx.base = ? AND fx.quote = ?'}
     WHERE s.store_slug = ? AND s.date >= ? AND s.date <= ?
     GROUP BY s.product_id`,
  ).all(...(same ? [] : [storeCur, adsCur]), slug, from, to);
  const map = new Map();
  for (const row of rows) map.set(row.product_id, row);
  return map;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

export function deriveMetrics(ads, shop) {
  const impressions = Number(ads?.impressions || 0);
  const clicks = Number(ads?.clicks || 0);
  const costAds = Number(ads?.cost_ads || 0);
  // A day with no stored FX rate can't be converted. Show "—" and flag it rather
  // than counting that day's spend as zero.
  const adsFxMissing = Number(ads?.fx_missing || 0) > 0;
  const shopFxMissing = Number(shop?.fx_missing || 0) > 0;
  const costStore = adsFxMissing ? null : Number(ads?.cost_store || 0);
  const qty = Number(shop?.qty || 0);
  const cvStore = Number(shop?.cv_store || 0);
  const cvAds = shopFxMissing ? null : Number(shop?.cv_ads || 0);
  const costUsd = ads?.cost_usd == null || Number(ads?.usd_missing || 0) > 0 ? null : Number(ads.cost_usd);
  return {
    cost_ads: costAds,
    cost_store: costStore,
    cost_usd: costUsd,
    conv: Number(ads?.conv || 0),
    qty,
    cv_store: cvStore,
    cv_ads: cvAds,
    refunds_store: Number(shop?.refunds_store || 0),
    refunds_ads: shopFxMissing ? null : Number(shop?.refunds_ads || 0),
    clicks,
    impressions,
    ctr: impressions > 0 ? (clicks / impressions) * 100 : null,
    cpc_ads: clicks > 0 ? costAds / clicks : null,
    cpc_store: clicks > 0 && costStore != null ? costStore / clicks : null,
    cpa_ads: qty > 0 ? costAds / qty : null,
    cpa_store: qty > 0 && costStore != null ? costStore / qty : null,
    // ROAS in store currency from the unrounded sums; null means "—" (no spend).
    roas: costStore > 0 ? round2(cvStore / costStore) : null,
    google_cv_ads: Number(ads?.google_cv_ads || 0),
    fx_missing: adsFxMissing || shopFxMissing,
  };
}

function windowBlock(metrics) {
  return {
    roas: metrics.roas,
    cost_ads: metrics.cost_ads,
    cost_store: metrics.cost_store,
    cost_usd: metrics.cost_usd,
    cv_ads: metrics.cv_ads,
    cv_store: metrics.cv_store,
    impressions: metrics.impressions,
    clicks: metrics.clicks,
    ctr: metrics.ctr,
    refunds_store: metrics.refunds_store, // the CSV's Offline Refunds (14d/7d) [S]
    fx_missing: metrics.fx_missing,
  };
}

export function normalizeFilters(input = {}) {
  const f = typeof input === 'string' ? JSON.parse(input || '{}') : (input || {});
  return {
    q: String(f.q || ''),
    // The UI says "Unlisted"; rows without a Shopify snapshot carry status UNKNOWN.
    status: f.status === 'UNLISTED' ? 'UNKNOWN' : f.status || 'all',
    excluded: f.excluded || 'any',
    window: f.window || 'range',
    roas: f.roas || {},
    spend: f.spend || {},
    clicks: f.clicks || {},
    cpc: f.cpc || {},
    price: f.price || {},
    published: f.published || {},
    product_type: Array.isArray(f.product_type) ? f.product_type : [],
    money: f.money === 'ads' ? 'ads' : 'store',
  };
}

function inRange(value, { min, max }, strictMax = false) {
  if (min != null && min !== '' && !(value >= Number(min))) return false;
  if (max != null && max !== '') {
    if (strictMax ? !(value < Number(max)) : !(value <= Number(max))) return false;
  }
  return true;
}

// The spend filter is always in USD (the $19 preset means $19 USD, even for GBP shops).
// Spend is stored in the ads and store currencies: read whichever one is USD, else the
// per-day ads→USD sum, else convert at the live rate (never compare GBP/CAD to $19).
export function spendUsd(block, cur) {
  if (cur?.ads === 'USD') return block.cost_ads;
  if (cur?.store === 'USD') return block.cost_store;
  if (block.cost_usd != null) return block.cost_usd;
  if (block.cost_store != null && TO_USD[cur?.store] > 0) return block.cost_store * TO_USD[cur.store];
  if (block.cost_ads != null && TO_USD[cur?.ads] > 0) return block.cost_ads * TO_USD[cur.ads];
  return block.cost_store ?? block.cost_ads;
}

function matchesFilters(row, filters, variantIndex, cur) {
  const f = filters;
  if (f.q) {
    const q = f.q.trim().toLowerCase();
    const parent = variantIndex.get(q) || '';
    const hit = row.title.toLowerCase().includes(q) || row.product_id === q.replace(/\D/g, '') || row.product_id === q || row.product_id === parent;
    if (!hit) return false;
  }
  if (f.status !== 'all' && row.status !== f.status) return false;
  if (f.excluded === 'yes' && !row.excluded) return false;
  if (f.excluded === 'no' && row.excluded) return false;

  const block = f.window === 'range' ? row.range : row[f.window];
  const money = f.money === 'ads' ? 'ads' : 'store';
  const spend = spendUsd(block, cur);
  const cpc = money === 'ads' ? row.range.cpc_ads : row.range.cpc_store;
  if (!inRange(block.roas ?? 0, f.roas, true)) return false;
  if (!inRange(spend ?? 0, f.spend)) return false;
  if (!inRange(block.clicks ?? 0, f.clicks)) return false;
  if ((f.cpc.min != null && f.cpc.min !== '') || (f.cpc.max != null && f.cpc.max !== '')) {
    if (cpc == null || !inRange(cpc, f.cpc)) return false;
  }
  if ((f.price.min != null && f.price.min !== '') || (f.price.max != null && f.price.max !== '')) {
    const lo = row.price_min ?? row.price_max;
    const hi = row.price_max ?? row.price_min;
    if (lo == null) return false;
    const min = f.price.min != null && f.price.min !== '' ? Number(f.price.min) : -Infinity;
    const max = f.price.max != null && f.price.max !== '' ? Number(f.price.max) : Infinity;
    if (!(hi >= min && lo <= max)) return false; // a range product matches when any part overlaps
  }
  if (f.published.from || f.published.to) {
    if (!row.published_at) return false; // drafts with no publish date fail any published filter
    if (f.published.from && row.published_at < f.published.from) return false;
    if (f.published.to && row.published_at > f.published.to) return false;
  }
  if (f.product_type.length && !f.product_type.includes(row.product_type)) return false;
  return true;
}

const SORTS = {
  title: (row) => row.title.toLowerCase(),
  status: (row) => row.status,
  price: (row) => row.price_min ?? -1,
  published: (row) => row.published_at || '',
  cost: (row) => row.range.cost_store ?? -1,
  spend: (row) => row.range.cost_store ?? -1,
  conv: (row) => row.range.conv,
  qty: (row) => row.range.qty,
  cv: (row) => row.range.cv_store,
  refunds: (row) => row.range.refunds_store,
  clicks: (row) => row.range.clicks,
  impressions: (row) => row.range.impressions,
  ctr: (row) => row.range.ctr ?? -1,
  cpc: (row) => row.range.cpc_store ?? -1,
  cpa: (row) => row.range.cpa_store ?? -1,
  roas: (row) => row.range.roas ?? -1,
  roas_d7: (row) => row.d7.roas ?? -1,
  roas_d14: (row) => row.d14.roas ?? -1,
  roas_d30: (row) => row.d30.roas ?? -1,
  cost_d7: (row) => row.d7.cost_store ?? -1,
  cost_d14: (row) => row.d14.cost_store ?? -1,
  cost_d30: (row) => row.d30.cost_store ?? -1,
  cv_d7: (row) => row.d7.cv_store,
  cv_d14: (row) => row.d14.cv_store,
  cv_d30: (row) => row.d30.cv_store,
  impr_d7: (row) => row.d7.impressions,
  impr_d14: (row) => row.d14.impressions,
  impr_d30: (row) => row.d30.impressions,
  variant_count: (row) => row.variant_count,
};

export function storedDateBounds(db, slug) {
  const row = db.prepare('SELECT MIN(date) AS min, MAX(date) AS max FROM ads_daily WHERE store_slug = ?').get(slug);
  return { min: row?.min || '', max: row?.max || '' };
}

export function queryProducts(db, params = {}) {
  const slug = params.store;
  const account = getAccount(db, slug) || {};
  const adsCur = account.ads_currency || '';
  const storeCurRow = db.prepare('SELECT currency FROM ads_products WHERE store_slug = ? AND currency != ? LIMIT 1').get(slug, '')
    || db.prepare('SELECT currency FROM ads_shop_daily WHERE store_slug = ? AND currency != ? LIMIT 1').get(slug, '');
  const storeCur = storeCurRow?.currency || '';

  const bounds = storedDateBounds(db, slug);
  const clockTz = getReportingTz(db);
  const defaultTo = bounds.max || yesterdayIn(clockTz);
  const to = params.to || defaultTo;
  const from = params.from || shiftDays(to, -29);
  const windows = {
    range: [from, to],
    d7: [shiftDays(to, -6), to],
    d14: [shiftDays(to, -13), to],
    d30: [shiftDays(to, -29), to],
  };

  const agg = {};
  for (const [name, [start, end]] of Object.entries(windows)) {
    agg[name] = { ads: adsAgg(db, slug, start, end, adsCur, storeCur), shop: shopAgg(db, slug, start, end, adsCur, storeCur) };
  }

  const snapshot = db.prepare('SELECT * FROM ads_products WHERE store_slug = ?').all(slug);
  const byId = new Map(snapshot.map((row) => [row.product_id, row]));
  const ids = new Set([...byId.keys()]);
  for (const key of agg.range.ads.keys()) if (key) ids.add(key);
  for (const key of agg.d30.ads.keys()) if (key) ids.add(key);

  const rows = [];
  for (const id of ids) {
    const snap = byId.get(id);
    const blocks = {};
    for (const name of ['range', 'd7', 'd14', 'd30']) {
      blocks[name] = deriveMetrics(agg[name].ads.get(id), agg[name].shop.get(id));
    }
    rows.push({
      product_id: id,
      title: snap?.title || cleanTitle(agg.range.ads.get(id)?.title || agg.d30.ads.get(id)?.title || '') || `Product ${id}`,
      image_url: snap?.image_url || '',
      handle: snap?.handle || '',
      variant_count: snap?.variant_count || 0,
      status: snap?.status || 'UNKNOWN',
      excluded: Boolean(snap?.excluded),
      product_type: snap?.product_type || '',
      tags: safeTags(snap?.tags_json),
      published_at: snap?.published_at || '',
      price_min: snap?.price_min ?? null,
      price_max: snap?.price_max ?? null,
      compare_min: snap?.compare_min ?? null,
      compare_max: snap?.compare_max ?? null,
      range: blocks.range,
      d7: windowBlock(blocks.d7),
      d14: windowBlock(blocks.d14),
      d30: windowBlock(blocks.d30),
    });
  }

  // Search by variant id resolves the parent.
  const variantIndex = new Map();
  if (params.q || params.filters) {
    const variantRows = db.prepare(`SELECT DISTINCT variant_id, product_id FROM ads_daily WHERE store_slug = ? AND variant_id != ''`).all(slug)
      .concat(db.prepare(`SELECT DISTINCT variant_id, product_id FROM ads_shop_daily WHERE store_slug = ? AND variant_id != ''`).all(slug));
    for (const row of variantRows) variantIndex.set(row.variant_id, row.product_id);
  }

  const preset = params.preset ? presetById(params.preset) : null;
  const filters = normalizeFilters(preset ? { ...preset.filters, q: params.q || '' } : { ...(parseMaybe(params.filters)), q: params.q || parseMaybe(params.filters).q || '' });

  const matched = rows.filter((row) => matchesFilters(row, filters, variantIndex, { ads: adsCur, store: storeCur }));

  const sortKey = params.sort || (preset ? preset.sort : 'spend');
  const dir = (params.dir || (preset ? preset.dir : 'desc')) === 'asc' ? 1 : -1;
  const accessor = SORTS[sortKey] || SORTS.spend;
  matched.sort((a, b) => {
    const va = accessor(a);
    const vb = accessor(b);
    if (va < vb) return -1 * dir;
    if (va > vb) return 1 * dir;
    return 0;
  });

  // Totals cover all matched rows plus Unmapped, so the account total reconciles.
  const unmappedAds = agg.range.ads.get('') || null;
  const totals = {
    products: matched.length,
    cost_ads: 0, cost_store: 0, cv_store: 0, cv_ads: 0, qty: 0, clicks: 0, impressions: 0, refunds_store: 0,
    unmapped_cost_ads: Number(unmappedAds?.cost_ads || 0),
    unmapped_cost_store: Number(unmappedAds?.cost_store || 0),
  };
  let fxGap = false;
  for (const row of matched) {
    if (row.range.fx_missing) fxGap = true;
    totals.cost_ads += row.range.cost_ads;
    totals.cost_store += row.range.cost_store;
    totals.cv_store += row.range.cv_store;
    totals.cv_ads += row.range.cv_ads;
    totals.qty += row.range.qty;
    totals.clicks += row.range.clicks;
    totals.impressions += row.range.impressions;
    totals.refunds_store += row.range.refunds_store;
  }
  totals.cost_ads += totals.unmapped_cost_ads;
  totals.cost_store += totals.unmapped_cost_store;
  if (unmappedAds?.fx_missing) fxGap = true;
  const fxMissingDates = missingFxDates(db, slug, from, to, adsCur, storeCur);
  if (fxGap || fxMissingDates.length) {
    totals.cost_store = null;
    totals.cv_ads = null;
    totals.unmapped_cost_store = null;
  }
  totals.roas = totals.cost_store > 0 ? round2(totals.cv_store / totals.cost_store) : null;

  const offset = Math.max(0, Number(params.offset) || 0);
  const limit = Math.min(200, Math.max(1, Number(params.limit) || 100));
  const facets = { product_type: [...new Set(rows.map((row) => row.product_type).filter(Boolean))].sort() };

  return {
    rows: params.all ? matched : matched.slice(offset, offset + limit),
    total: rows.length,
    matched: matched.length,
    totals,
    facets,
    currencies: { ads: adsCur, store: storeCur },
    range: { from, to },
    clock: { mode: 'reporting', tz: clockTz, label: tzLabel(clockTz) },
    windows: { d7: windows.d7, d14: windows.d14, d30: windows.d30 },
    thresholds: { red_below: account.roas_red_below ?? 1.5, green_from: account.roas_green_from ?? 3 },
    last_synced_at: account.last_synced_at || '',
    fx_missing_dates: fxMissingDates,
    bounds,
  };
}

// Days in [from, to] that hold ads or sales rows but no stored FX rate.
export function missingFxDates(db, slug, from, to, adsCur, storeCur) {
  if (!adsCur || !storeCur || adsCur === storeCur) return [];
  return db.prepare(
    `SELECT DISTINCT d.date FROM (
       SELECT date FROM ads_daily WHERE store_slug = ? AND date >= ? AND date <= ?
       UNION SELECT date FROM ads_shop_daily WHERE store_slug = ? AND date >= ? AND date <= ?
     ) d
     LEFT JOIN fx_daily fx ON fx.date = d.date AND fx.base = ? AND fx.quote = ?
     WHERE fx.rate IS NULL ORDER BY d.date`,
  ).all(slug, from, to, slug, from, to, adsCur, storeCur).map((row) => row.date);
}

function parseMaybe(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return {}; }
}

function safeTags(json) {
  try { return JSON.parse(json || '[]'); } catch { return []; }
}

// Google product titles often carry the variant: "Name - Black / M". Keep the parent part.
function cleanTitle(title) {
  return String(title || '').split(' - ')[0];
}
