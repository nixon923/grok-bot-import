// Media buyer snapshot: one compact, read-only call with the full ads picture per
// store — day-by-day spend and sales, and per product (image + title, status,
// price, cost, break-even, season fit) its spend, sales and ROAS by day.
// SQLite only (ads_daily, ads_shop_daily, ads_products, metrics_daily_snapshot,
// pnl_products). Zero external calls. Flags are code rules; the AI decides.
import { getStores } from '../pnl/config.js';
import { seasonLabel } from '../spy/signals.js';
import { hemisphereOf, seasonFit, seasonWindow } from '../picks/season.js';
import { beroasFor } from '../pricing.js';
import { reportingToday } from '../lib/reportingDay.js';
import { getAccount } from './sync.js';

const r2 = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
const div = (a, b) => (b > 0 ? r2(a / b) : null);

function shiftDays(date, delta) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function dateList(from, to) {
  const out = [];
  for (let d = from; d <= to; d = shiftDays(d, 1)) out.push(d);
  return out;
}

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function safeJson(text, fallback) {
  try { return JSON.parse(text || ''); } catch { return fallback; }
}

/** Day → rate (base → quote). Missing days use the last known earlier rate. */
function fxSeries(db, base, quote, dates) {
  const out = new Map();
  if (!base || !quote || base === quote) {
    for (const d of dates) out.set(d, { rate: 1, est: false });
    return out;
  }
  const rows = hasTable(db, 'fx_daily')
    ? db.prepare('SELECT date, rate FROM fx_daily WHERE base = ? AND quote = ? AND date <= ? ORDER BY date').all(base, quote, dates[dates.length - 1])
    : [];
  const byDate = new Map(rows.map((r) => [r.date, r.rate]));
  let last = null;
  for (const r of rows) if (r.date < dates[0]) last = r.rate;
  for (const d of dates) {
    if (byDate.has(d)) { last = byDate.get(d); out.set(d, { rate: last, est: false }); }
    else out.set(d, { rate: last, est: true });
  }
  return out;
}

function storeCurrency(db, slug, cfg) {
  const row = db.prepare("SELECT currency FROM ads_products WHERE store_slug = ? AND currency != '' LIMIT 1").get(slug)
    || db.prepare("SELECT currency FROM ads_shop_daily WHERE store_slug = ? AND currency != '' LIMIT 1").get(slug);
  return row?.currency || cfg?.currency || '';
}

function productSeason(snap, fallbackTitle) {
  const text = [snap?.title || fallbackTitle, snap?.product_type, ...(safeJson(snap?.tags_json, []) || [])].join(' ');
  return seasonLabel(text).season; // winter | summer | evergreen
}

/** Store break-even ROAS from the P&L desk (this month), when it can be built. */
async function storeBreakEven(db, slug, month, nowIso) {
  try {
    const { buildDeskMonth } = await import('../pnl/desk/build.js');
    const m = buildDeskMonth(db, slug, month, { nowIso });
    return { be: r2(m.overview?.beroas), be_true: r2(m.overview?.beroas_true) };
  } catch {
    return { be: null, be_true: null };
  }
}

/**
 * Build the snapshot.
 * @param {object} opts
 *   store        slug, or omit for every store
 *   days         window ending yesterday (reporting time zone), default 14, max 60
 *   to           YYYY-MM-DD end day (default: last synced day)
 *   limit        products per store (default 40, max 200), by spend
 *   product_ids  only these products (numeric Shopify ids)
 *   active_only  only ACTIVE products
 *   daily        per-product day arrays (default true)
 *   images       include image URL (default true)
 *   min_spend    hide products under this window spend (store currency, default 0)
 */
export async function mediaBuyerSnapshot(db, opts = {}) {
  const nowIso = opts.nowIso || new Date().toISOString();
  const now = new Date(nowIso);
  const days = Math.min(60, Math.max(1, Number(opts.days) || 14));
  const limit = Math.min(200, Math.max(1, Number(opts.limit) || 40));
  const wantDaily = opts.daily !== false;
  const wantImages = opts.images !== false;
  const minSpend = Number(opts.min_spend) || 0;
  const onlyIds = Array.isArray(opts.product_ids) && opts.product_ids.length
    ? new Set(opts.product_ids.map((id) => String(id).replace(/\D/g, '')))
    : null;

  const stores = getStores(db).filter((s) => !opts.store || s.slug === opts.store);
  if (opts.store && !stores.length) throw new Error(`Unknown store: ${opts.store}`);

  const out = {
    generated_at: nowIso,
    legend: {
      money: 'store currency (cur); spend converted from the ads currency per day',
      roas: 'Shopify revenue for the product / Google spend on it (our orders, not Google conv value)',
      d: 'per-product arrays line up with dates: sp=spend, rv=revenue, q=units',
      fit: 'season fit today: now | ahead (next season, ok to start) | all (evergreen) | off (wrong season)',
      be: 'product break-even ROAS = net / (net - cost) at its price (2.9% + 0.30 fees, no refunds/overhead)',
      flags: 'off_season, no_sales, below_be, not_active_spending, excluded_spending, no_cost, scaling_winner',
      hint: 'draft? = code suggests drafting (off season or no sales with real spend) — a person or the media buyer decides',
    },
    stores: [],
  };

  for (const cfg of stores) {
    const slug = cfg.slug;
    const account = getAccount(db, slug) || {};
    const bounds = db.prepare('SELECT MAX(date) AS max FROM ads_daily WHERE store_slug = ?').get(slug);
    // Complete days only: a Refresh can store today so far, which would read as a weak day.
    const yday = shiftDays(reportingToday(db, nowIso), -1);
    const to = opts.to || (bounds?.max && bounds.max < yday ? bounds.max : yday);
    const from = shiftDays(to, -(days - 1));
    const dates = dateList(from, to);
    const idx = new Map(dates.map((d, i) => [d, i]));
    const adsCur = account.ads_currency || '';
    const cur = storeCurrency(db, slug, cfg);
    const fx = fxSeries(db, adsCur, cur, dates);
    const fxEstDays = dates.filter((d) => fx.get(d)?.est && adsCur && cur && adsCur !== cur);
    const season = seasonWindow(now, 12, hemisphereOf(cfg.market));

    // Per product, per day: Google spend (store currency) and Shopify sales.
    const prods = new Map();
    const blank = (id) => ({
      id, title: '', sp: new Array(dates.length).fill(0), rv: new Array(dates.length).fill(0), q: new Array(dates.length).fill(0),
      clicks: 0, impr: 0, gconv_value_ads: 0, refunds: 0,
    });
    const get = (id) => { if (!prods.has(id)) prods.set(id, blank(id)); return prods.get(id); };

    const adsRows = db.prepare(
      `SELECT product_id, date, MAX(title) AS title, SUM(cost_micros) / 1000000.0 AS cost, SUM(clicks) AS clicks,
              SUM(impressions) AS impr, SUM(conversions_value) AS gcv
       FROM ads_daily WHERE store_slug = ? AND channel = 'google' AND date BETWEEN ? AND ?
       GROUP BY product_id, date`,
    ).all(slug, from, to);
    let unmapped = 0;
    for (const r of adsRows) {
      const rate = fx.get(r.date)?.rate ?? 0;
      const spend = Number(r.cost || 0) * (rate || 0);
      if (!r.product_id) { unmapped += spend; continue; }
      const p = get(r.product_id);
      p.sp[idx.get(r.date)] += spend;
      p.clicks += Number(r.clicks || 0);
      p.impr += Number(r.impr || 0);
      p.gconv_value_ads += Number(r.gcv || 0);
      if (!p.title && r.title) p.title = String(r.title).split(' - ')[0];
    }
    const shopRows = db.prepare(
      `SELECT product_id, date, SUM(qty) AS qty, SUM(revenue) AS rev, SUM(refunds) AS refunds
       FROM ads_shop_daily WHERE store_slug = ? AND date BETWEEN ? AND ? GROUP BY product_id, date`,
    ).all(slug, from, to);
    for (const r of shopRows) {
      if (!r.product_id) continue;
      const p = get(r.product_id);
      const i = idx.get(r.date);
      p.rv[i] += Number(r.rev || 0);
      p.q[i] += Number(r.qty || 0);
      p.refunds += Number(r.refunds || 0);
    }

    const snaps = new Map(db.prepare('SELECT * FROM ads_products WHERE store_slug = ?').all(slug).map((r) => [r.product_id, r]));
    const costs = new Map();
    if (hasTable(db, 'pnl_products')) {
      for (const r of db.prepare('SELECT product_id, unit_cost, status FROM pnl_products WHERE store_slug = ?').all(slug)) {
        costs.set(String(r.product_id).replace(/\D/g, ''), r);
      }
    }
    // Active products with no spend and no sales still count (so "active, no traffic" is visible).
    const activeCount = [...snaps.values()].filter((s) => s.status === 'ACTIVE').length;

    const sum = (arr, n = arr.length) => arr.slice(arr.length - n).reduce((a, b) => a + b, 0);
    const rows = [];
    for (const p of prods.values()) {
      if (onlyIds && !onlyIds.has(p.id)) continue;
      const snap = snaps.get(p.id);
      const status = snap?.status || 'UNKNOWN';
      if (opts.active_only && status !== 'ACTIVE') continue;
      const spend = sum(p.sp);
      if (spend < minSpend && !onlyIds) continue;
      const rev = sum(p.rv);
      const qty = sum(p.q);
      const price = snap?.price_min ?? null;
      const unitCost = costs.get(p.id)?.unit_cost ?? null;
      const be = price != null && unitCost != null ? beroasFor({ price, cogs: unitCost, shipping: 0 }).beroas : null;
      const sea = productSeason(snap, p.title);
      const fit = seasonFit(sea, season);
      const roas = div(rev, spend);
      const sp3 = sum(p.sp, 3); const rv3 = sum(p.rv, 3);
      const sp7 = sum(p.sp, 7); const rv7 = sum(p.rv, 7);

      const flags = [];
      if (fit === 'off' && spend > 0) flags.push('off_season');
      if (qty === 0 && spend >= Math.max(30, 2 * (price || 0))) flags.push('no_sales');
      if (be != null && roas != null && roas < be && spend >= (price || 30)) flags.push('below_be');
      if (status !== 'ACTIVE' && status !== 'UNKNOWN' && sp3 > 0) flags.push('not_active_spending');
      if (snap?.excluded && sp3 > 0) flags.push('excluded_spending');
      if (unitCost == null && spend > 0) flags.push('no_cost');
      if (be != null && div(rv7, sp7) != null && div(rv7, sp7) >= 1.5 * be && qty >= 3) flags.push('scaling_winner');
      const suggestDraft = status === 'ACTIVE' && (
        (flags.includes('off_season') && (roas == null || be == null || roas < be * 1.25))
        || flags.includes('no_sales')
      );

      const row = {
        id: p.id,
        title: snap?.title || p.title || `Product ${p.id}`,
        ...(wantImages ? { img: snap?.image_url || '' } : {}),
        status,
        type: snap?.product_type || undefined,
        price: r2(price),
        compare: r2(snap?.compare_max) ?? undefined,
        cost: r2(unitCost),
        be,
        season: sea,
        fit,
        published: snap?.published_at ? String(snap.published_at).slice(0, 10) : undefined,
        excluded: snap?.excluded ? true : undefined,
        spend: r2(spend),
        rev: r2(rev),
        qty,
        roas,
        cpa: qty > 0 ? r2(spend / qty) : null,
        clicks: p.clicks,
        cpc: p.clicks > 0 ? r2(spend / p.clicks) : null,
        ctr: p.impr > 0 ? r2((p.clicks / p.impr) * 100) : null,
        refunds: p.refunds ? r2(p.refunds) : undefined,
        g_value_ads: p.gconv_value_ads ? r2(p.gconv_value_ads) : undefined,
        d3: { sp: r2(sp3), rv: r2(rv3), roas: div(rv3, sp3) },
        d7: { sp: r2(sp7), rv: r2(rv7), roas: div(rv7, sp7) },
        flags: flags.length ? flags : undefined,
        hint: suggestDraft ? 'draft?' : undefined,
        ...(wantDaily ? { d: { sp: p.sp.map(r2), rv: p.rv.map(r2), q: p.q } } : {}),
      };
      rows.push(row);
    }
    rows.sort((a, b) => (b.spend || 0) - (a.spend || 0) || (b.rev || 0) - (a.rev || 0));
    const shown = onlyIds ? rows : rows.slice(0, limit);

    // Store days from the Command Center snapshot (store currency, all channels).
    let daily = null;
    if (hasTable(db, 'metrics_daily_snapshot')) {
      const snapDays = new Map(db.prepare(
        `SELECT date, orders, net_revenue, google_spend, meta_spend, net_profit, provisional
         FROM metrics_daily_snapshot WHERE store_slug = ? AND date BETWEEN ? AND ?`,
      ).all(slug, from, to).map((r) => [r.date, r]));
      if (snapDays.size) {
        const col = (k) => dates.map((d) => (snapDays.has(d) ? r2(snapDays.get(d)[k]) : null));
        daily = {
          rev: col('net_revenue'), orders: col('orders'), google: col('google_spend'), meta: col('meta_spend'), profit: col('net_profit'),
          roas: dates.map((d) => { const r = snapDays.get(d); return r ? div(r.net_revenue, (r.google_spend || 0) + (r.meta_spend || 0)) : null; }),
          provisional: dates.filter((d) => snapDays.get(d)?.provisional),
        };
      }
    }
    // Product-attributed Google spend + sales by day (always available from the ads tables).
    const gDay = dates.map((_, i) => r2([...prods.values()].reduce((a, p) => a + p.sp[i], 0)));
    const sDay = dates.map((_, i) => r2([...prods.values()].reduce((a, p) => a + p.rv[i], 0)));

    const totalSpend = gDay.reduce((a, b) => a + (b || 0), 0) + unmapped;
    const totalRev = sDay.reduce((a, b) => a + (b || 0), 0);
    const counts = {};
    for (const r of rows) for (const f of r.flags || []) counts[f] = (counts[f] || 0) + 1;
    const be = await storeBreakEven(db, slug, to.slice(0, 7), nowIso);

    out.stores.push({
      store: slug,
      name: cfg.name || slug,
      cur,
      ads_cur: adsCur || undefined,
      from,
      to,
      dates,
      season_now: season.current,
      season_ahead: season.ahead,
      last_synced_at: account.last_synced_at || '',
      be_roas: be.be,
      be_roas_true: be.be_true,
      totals: {
        google_spend: r2(totalSpend),
        unmapped_spend: unmapped ? r2(unmapped) : 0,
        product_rev: r2(totalRev),
        roas: div(totalRev, totalSpend),
        products_with_spend: rows.filter((r) => r.spend > 0).length,
        active_products: activeCount,
        shown: shown.length,
        flags: counts,
        draft_hints: rows.filter((r) => r.hint).map((r) => r.id),
      },
      day: { google: gDay, product_rev: sDay, ...(daily ? { store: daily } : {}) },
      fx_estimated_days: fxEstDays.length ? fxEstDays : undefined,
      products: shown,
    });
  }
  return out;
}
