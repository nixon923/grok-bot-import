// Shared per-store daily engine (R79). Moved from routes.js so the
// /metrics/v1 handler and Command Center build days the same way.
import { getAccount } from '../ads/sync.js';
import { dayInZone } from '../ads/shopify.js';
import {
  fetchGaql,
  fetchFxRates,
  loadShopData,
  loadServerMatched,
  loadServerGoogle,
  loadTrueProfit,
  loadDisputesForStore,
} from './sources.js';
import { computeDayFields, buildRollups } from './compute.js';
import { loadMetaSpend, sumMetaSpendStore, loadServerMeta } from './channels.js';
import { loadClockShopData, loadClockSpend } from './clockDays.js';
import { sameDay } from '../lib/reportingDay.js';

const METRICS_PROVISIONAL_HOURS = Number(process.env.METRICS_PROVISIONAL_HOURS) || 48;

export function dateAdd(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86400000) + 1;
}

export function dateRange(from, to) {
  const days = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

export function isProvisional(date, nowIso, tz) {
  const today = dayInZone(nowIso, tz || 'UTC');
  if (date >= today) return { provisional: true, reason: 'day_not_ended' };
  // Check if fewer than METRICS_PROVISIONAL_HOURS have passed since day ended
  // Day ended at midnight of date+1 in the tz
  const nextDay = dateAdd(date, 1);
  // Convert nextDay midnight in tz to UTC for comparison
  // Approximate: use Intl to find when next day started
  const dayEndUtc = zonedMidnightToUtc(nextDay, tz);
  const nowMs = new Date(nowIso).getTime();
  const hoursElapsed = (nowMs - dayEndUtc) / 3600000;
  if (hoursElapsed < METRICS_PROVISIONAL_HOURS) {
    return { provisional: true, reason: 'conversion_lag' };
  }
  return { provisional: false, reason: null };
}

// Offset of `tz` from UTC at instant `ms`, in ms (local wall clock − UTC).
// Negative west of UTC, e.g. America/Vancouver → −7h.
function zoneOffsetMs(ms, dtf) {
  const p = Object.fromEntries(dtf.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const hour = p.hour === '24' ? 0 : Number(p.hour); // some engines emit 24 for midnight
  const wallAsUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), hour, Number(p.minute), Number(p.second));
  return wallAsUtc - Math.floor(ms / 1000) * 1000;
}

// UTC ms of local wall-clock `dateStr` + `seconds` in `tz` (DST-safe).
// Guess UTC, subtract the zone offset at the guess, then re-check once with the
// offset at the corrected instant (handles a DST change between guess and answer).
// A wall time that falls in a spring-forward gap resolves to the instant after the gap.
export function zonedToUtc(dateStr, tz, seconds = 0) {
  const guess = new Date(`${dateStr}T00:00:00Z`).getTime() + seconds * 1000;
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'UTC',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    });
    const off1 = zoneOffsetMs(guess, dtf);
    let utcMs = guess - off1;
    const off2 = zoneOffsetMs(utcMs, dtf);
    if (off2 !== off1) utcMs = guess - off2;
    return utcMs;
  } catch {
    return guess;
  }
}

// UTC ms when `dateStr` 00:00:00 starts in `tz`.
export function zonedMidnightToUtc(dateStr, tz) {
  return zonedToUtc(dateStr, tz, 0);
}

/**
 * Build computed per-day objects + rollups for one store.
 * opts: { from, to, cogsPct, fxMode, nocache, nowIso, deps, zeroFillAds, cogsResolver, clockTz }
 *
 * clockTz puts EVERYTHING (sales, refunds, disputes, tracked orders, Google spend) on days of
 * that one zone: the desk's reports pass the reporting zone. Without it each source keeps its
 * own day (shop data by shop day, ads by Ads-account day): the external metrics API contract.
 */
export async function buildStoreDays(db, cfg, opts = {}) {
  const {
    from: fromDate,
    to: toDate,
    cogsPct = cfg.cogsPctFallback ?? 0.33,
    fxMode = 'daily',
    nocache = false,
    nowIso = new Date().toISOString(),
    deps = {},
    zeroFillAds = false,
    cogsResolver = null,
    clockTz = null,
  } = opts;
  const store = cfg.slug;

  const account = getAccount(db, store);
  const shopTz = cfg.timezone || 'UTC';
  const adsTz = account?.ads_time_zone || clockTz || shopTz || 'America/Vancouver';
  const tz = clockTz || adsTz; // tracked orders, Google value, provisional
  const dayTz = clockTz || shopTz; // sales, refunds, disputes

  // Validate Ads account currency/timezone
  const warnings = [];
  const sourceStatus = {};
  let adsValid = true;

  if (account) {
    if (account.ads_currency && account.ads_currency !== 'CAD') {
      warnings.push(`ads_currency_mismatch: expected CAD, got ${account.ads_currency}`);
      adsValid = false;
    }
    // R67: Do NOT set adsValid=false for tz mismatch (Bay shop=Europe/London, ads=America/Vancouver)
    // The ads tz is already correctly used for GAQL day alignment; shop tz used for Shopify reads
    if (cfg.timezone && account.ads_time_zone && account.ads_time_zone !== cfg.timezone) {
      warnings.push(`ads_timezone_note: shop_tz=${cfg.timezone}, ads_tz=${account.ads_time_zone}`);
      // Don't set adsValid = false here
    }
  }

  if (!cfg.timezone) {
    warnings.push('shop_timezone_unconfirmed');
  }

  // Internal range: always compute at least to-8…to so d7/d7_final rollups work
  const computeFrom = fromDate <= dateAdd(toDate, -8) ? fromDate : dateAdd(toDate, -8);
  // Fetch from−8 more for GAQL so 7-day rollups work for first computed day
  const internalFrom = dateAdd(computeFrom, -8);

  // ── Fetch GAQL ────────────────────────────────────────────────────────────
  let gaqlData = null;
  if (account && adsValid) {
    try {
      gaqlData = await (deps.fetchGaql ?? fetchGaql)(account, internalFrom, toDate, {
        nocache,
        fetchImpl: deps.fetchImpl,
      });
      if (gaqlData.warnings?.length) warnings.push(...gaqlData.warnings);
      sourceStatus.google_ads = { status: 'ok', queries: gaqlData.queryCount };
    } catch (err) {
      sourceStatus.google_ads = { status: 'error', error: err.message };
      adsValid = false;
    }
  } else if (!account) {
    sourceStatus.google_ads = { status: 'no_account' };
  } else {
    sourceStatus.google_ads = { status: 'skipped', reason: 'currency_or_tz_mismatch' };
  }

  // Google reports spend by the Ads account's day. On another clock, use the hourly spend
  // the sync moved onto that clock.
  const clockSpend = clockTz && gaqlData
    ? loadClockSpend(db, store, { tz: clockTz, adsTz, shopTz, from: internalFrom, to: toDate, currency: account?.ads_currency })
    : new Map();

  // ── Fetch FX ──────────────────────────────────────────────────────────────
  let fxMap = new Map();
  try {
    if (fxMode === 'fixed') {
      // All days use the same fixed rate
      for (const date of dateRange(computeFrom, toDate)) {
        fxMap.set(date, { rate: cfg.cadToStoreFxFallback, source: 'config_fallback' });
      }
    } else {
      fxMap = await fetchFxRates(db, 'CAD', cfg.currency, computeFrom, toDate, { fetchImpl: deps.fxFetchImpl ?? deps.fetchImpl });
    }
  } catch (err) {
    warnings.push(`fx_fetch_failed: ${err.message}`);
  }

  // ── Load shop data ────────────────────────────────────────────────────────
  // R67: pass shopTz separately so live reads use the correct Shopify store timezone
  const shopOpts = {
    deps: { makeGraphql: deps.makeGraphql, fetchImpl: deps.fetchImpl },
    storeCfg: { ...cfg, shopTz },
    ...(deps.shopMaxAgeMs ? { maxAgeMs: deps.shopMaxAgeMs } : {}),
  };
  const { shopByDay, warnings: shopWarnings } = clockTz
    ? await loadClockShopData(db, store, computeFrom, toDate, clockTz, { ...shopOpts, nowIso })
    : await loadShopData(db, store, computeFrom, toDate, shopOpts);
  if (shopWarnings.length) warnings.push(...shopWarnings);

  // ── Load disputes BEFORE building days (needed for per-day dispute map) ──
  let disputesResult = null;
  try {
    disputesResult = await (deps.loadDisputesForStore ?? loadDisputesForStore)(db, store, {
      makeGraphql: deps.makeGraphql,
      makeGraphqlWithErrors: deps.makeGraphqlWithErrors,
      fetchImpl: deps.fetchImpl,
    });
  } catch {
    // non-fatal
  }
  // Always ensure disputesResult is at least a minimal object (never null in response)
  if (!disputesResult || disputesResult.error) {
    disputesResult = disputesResult || { count: null, amounts_available: false, error: 'disputes_unavailable', list: [], missing_scope: false };
  }

  // Build per-day dispute map (by initiated_at in shop tz) — for per-day disputes field
  const disputesByDay = new Map();
  const _disputeList = disputesResult?.list || disputesResult?.disputes || [];
  if (_disputeList.length > 0) {
    for (const disp of _disputeList) {
      if (!disp.initiated_at) continue;
      const day = dayInZone(disp.initiated_at, dayTz);
      const existing = disputesByDay.get(day) || { count: 0, open_amount: 0, lost_amount: 0, fees: 0 };
      existing.count++;
      existing.fees += disp.fee ?? 0;
      const openStatuses = new Set(['UNDER_REVIEW', 'NEEDS_RESPONSE', 'CHARGE_REFUNDED']);
      const lostStatuses = new Set(['LOST', 'ACCEPTED']);
      if (openStatuses.has(disp.status)) existing.open_amount += disp.amount ?? 0;
      else if (lostStatuses.has(disp.status)) existing.lost_amount += disp.amount ?? 0;
      disputesByDay.set(day, existing);
    }
  }

  // ── Part E: Pre-compute chargeback revenue impact per day ─────────────────
  // 'revenue' mode: dispute amounts reduce net_revenue (via increased refunds).
  // 'profit' mode: handled downstream in computeDayFields (unchanged).
  const chargebackImpactByDay = new Map();
  const effectiveDisputesAffect = cfg.disputesAffect ?? 'revenue';
  if (effectiveDisputesAffect === 'revenue' && disputesResult?.amounts_available === true) {
    // Build order → total_refunded from all shopByDay.refund_list entries
    const orderRefundTotals = new Map();
    for (const [, dayData] of shopByDay) {
      for (const entry of dayData.refund_list || []) {
        if (!entry.order) continue;
        const prev = orderRefundTotals.get(entry.order) || 0;
        orderRefundTotals.set(entry.order, prev + (entry.amount || 0));
      }
    }

    for (const disp of _disputeList) {
      if (!disp.initiated_at || disp.amount == null) continue;

      const openDate = dayInZone(disp.initiated_at, dayTz);
      // R73: prefer order_refunded_amount (fetched independently of date range) over range-limited refund list
      const orderRefunded = disp.order_refunded_amount ?? orderRefundTotals.get(disp.order_name) ?? 0;
      const netSubtract = Math.max(0, disp.amount - orderRefunded);

      let subtractedOnOpen = 0;

      if (netSubtract > 0) {
        const existing = chargebackImpactByDay.get(openDate) || { revenue_subtract: 0, fees: 0, entries: [] };
        existing.revenue_subtract += netSubtract;
        existing.entries.push({
          order: disp.order_name, amount: netSubtract, type: 'chargeback',
          currency: disp.currency || null, dispute_status: disp.status, reason: disp.type || null,
        });
        chargebackImpactByDay.set(openDate, existing);
        subtractedOnOpen = netSubtract;
      }

      // Fees always go to this day's profit impact (not revenue)
      if (disp.fee > 0) {
        const existing = chargebackImpactByDay.get(openDate) || { revenue_subtract: 0, fees: 0, entries: [] };
        existing.fees += disp.fee;
        chargebackImpactByDay.set(openDate, existing);
      }

      // LOST on a refunded order: subtract remainder on finalizedOn date
      // finalized_on is a YYYY-MM-DD date in the store's timezone (Shopify Date scalar) — no conversion needed
      const isLost = disp.status === 'LOST' || disp.status === 'ACCEPTED';
      if (isLost && disp.finalized_on && orderRefunded > 0) {
        const lostDate = disp.finalized_on.length === 10 ? disp.finalized_on : dayInZone(disp.finalized_on, shopTz);
        const lostSubtract = Math.max(0, disp.amount - subtractedOnOpen);
        if (lostSubtract > 0) {
          const existing = chargebackImpactByDay.get(lostDate) || { revenue_subtract: 0, fees: 0, entries: [] };
          existing.revenue_subtract += lostSubtract;
          existing.entries.push({
            order: disp.order_name, amount: lostSubtract, type: 'chargeback_lost',
            currency: disp.currency || null, dispute_status: disp.status, reason: disp.type || null,
          });
          chargebackImpactByDay.set(lostDate, existing);
        }
      }

      // WON: add back the amount that was subtracted
      // finalized_on is a YYYY-MM-DD date in the store's timezone (Shopify Date scalar) — no conversion needed
      if (disp.status === 'WON' && disp.finalized_on && subtractedOnOpen > 0) {
        const wonDate = disp.finalized_on.length === 10 ? disp.finalized_on : dayInZone(disp.finalized_on, shopTz);
        const existing = chargebackImpactByDay.get(wonDate) || { revenue_subtract: 0, fees: 0, entries: [] };
        existing.revenue_subtract -= subtractedOnOpen; // negative = add back
        existing.entries.push({
          order: disp.order_name, amount: -subtractedOnOpen, type: 'chargeback_won',
          currency: disp.currency || null, dispute_status: disp.status, reason: disp.type || null,
        });
        chargebackImpactByDay.set(wonDate, existing);
      }
    }
  }

  // ── Load server-matched ───────────────────────────────────────────────────
  const serverMatchedByDay = loadServerMatched(db, store, computeFrom, toDate, tz);

  // ── Load server Google (click-based ROAS) ────────────────────────────────
  const serverGoogleByDay = loadServerGoogle(db, store, computeFrom, toDate, tz);

  // Check if refund log has ever been synced for this store
  const hasRefundLog = db.prepare(
    `SELECT 1 FROM tracking_recon_daily WHERE store_slug = ? LIMIT 1`,
  ).get(store);

  // ── Load true profit ──────────────────────────────────────────────────────
  const trueProfitByDay = loadTrueProfit(db, store, computeFrom, toDate);
  // Those runs are per shop day: on another clock they would pair a day's sales with other hours' costs.
  if (clockTz) for (const d of [...trueProfitByDay.keys()]) if (!sameDay(d, clockTz, shopTz)) trueProfitByDay.delete(d);

  // ── Meta spend + server Meta (R79) ────────────────────────────────────────
  const metaByDate = new Map();
  try {
    for (const r of loadMetaSpend(db, store, computeFrom, toDate)) metaByDate.set(r.date, r);
  } catch { /* table missing — no Meta */ }
  let serverMetaByDay = new Map();
  try { serverMetaByDay = loadServerMeta(db, store, computeFrom, toDate, tz); } catch { /* none */ }

  // ── Build per-day objects ─────────────────────────────────────────────────
  const days = [];
  const allDates = dateRange(computeFrom, toDate);

  for (const date of allDates) {
    const { provisional, reason: provisionalReason } = isProvisional(date, nowIso, tz);
    const fxEntry = fxMap.get(date) || null;
    let fxWarn = false;
    if (!fxEntry) fxWarn = true;

    // Carry forward if no FX for this date
    let resolvedFx = fxEntry;
    if (!resolvedFx) {
      // Look for most recent earlier rate
      for (let daysBack = 1; daysBack <= 30; daysBack++) {
        const earlier = dateAdd(date, -daysBack);
        const earlierFx = fxMap.get(earlier);
        if (earlierFx) {
          resolvedFx = { rate: earlierFx.rate, source: 'carry' };
          warnings.push(`fx_carry_forward:${date}`);
          break;
        }
      }
    }

    const shop = shopByDay.get(date) || { gross: null, refunds: null, qty: null, orders: null };
    const serverMatched = serverMatchedByDay.get(date) || {
      orders_paid: 0, orders_with_click: 0, value: 0, refunded_orders: 0, capture_rate_pct: 0, by_status: {},
    };
    const trueProfit = trueProfitByDay.get(date) || { available: false };

    // Ads from GAQL
    let spendEntry = gaqlData?.spendByDay.get(date);
    const moved = clockSpend.get(date);
    if (moved) spendEntry = { ...(spendEntry || { impressions: 0 }), ...moved };
    const purchasesEntry = gaqlData?.purchasesByDay.get(date);
    const purchasesByPdEntry = gaqlData?.purchasesByPurchaseDateByDay?.get(date) ?? null;

    const zeroAds = zeroFillAds && adsValid && gaqlData && !spendEntry;
  const ads = adsValid && (spendEntry || zeroAds) ? {
      spend_cad: spendEntry ? spendEntry.spend_cad : 0,
      clicks: spendEntry ? spendEntry.clicks : 0,
      impressions: spendEntry ? spendEntry.impressions : 0,
      cpc_cad: spendEntry && spendEntry.clicks > 0 ? Math.round(spendEntry.spend_cad / spendEntry.clicks * 10000) / 10000 : null,
      cpc_store: null, // filled in computeDayFields
    } : {
      spend_cad: null, clicks: null, impressions: null, cpc_cad: null, cpc_store: null,
    };

    const purchases = adsValid && purchasesEntry ? purchasesEntry : {
      conversions: null, value_cad: null, by_action: [],
    };

    // Server Google data
    const serverGoogle = serverGoogleByDay.get(date) || null;

    // Per-day disputes
    const dayDisputes = disputesByDay.get(date) || null;
    const disputesAmountsAvailable = disputesResult?.amounts_available === true;

    // R71 Part E: apply chargeback revenue impact to shop refunds
    const cbImpact = chargebackImpactByDay.get(date) || null;
    let shopForDay = shop;
    if (cbImpact && cbImpact.revenue_subtract !== 0) {
      shopForDay = {
        ...shop,
        refunds: (shop.refunds ?? 0) + cbImpact.revenue_subtract,
        refund_list: [...(shop.refund_list || []), ...(cbImpact.entries || [])],
      };
    }

    // R79: Meta spend + server value for the day
    const metaRow = metaByDate.get(date);
    const metaSum = metaRow ? sumMetaSpendStore([metaRow], cfg.currency) : { total: 0, missing: false };
    if (metaSum.missing && !warnings.includes('meta_fx_missing')) warnings.push('meta_fx_missing');
    const metaSrv = serverMetaByDay.get(date) || null;

    const rawDay = {
      date,
      provisional,
      provisional_reason: provisionalReason,
      shop_provisional: shopForDay.shop_provisional ?? false, // R71 Part B
      ads,
      purchases,
      purchases_by_purchase_date: purchasesByPdEntry,
      server_matched: serverMatched,
      server: serverGoogle ? { ...serverGoogle } : null,
      // R71 Part B: emit all shop fields
      shop: {
        gross: shopForDay.gross ?? null,
        refunds: shopForDay.refunds ?? null,
        qty: shopForDay.qty ?? null,
        orders: shopForDay.orders ?? null,
        online: shopForDay.online ?? null,
        shop_app: shopForDay.shop_app ?? null,
        refund_list: shopForDay.refund_list ?? [],
        fetched_at: shopForDay.fetched_at ?? null,
        source: shopForDay._source ?? null,     // R71 F5: stored source
        shop_provisional: shopForDay.shop_provisional ?? false,
      },
      fx: resolvedFx ? { rate: resolvedFx.rate, source: resolvedFx.source } : { rate: null, source: 'missing' },
      true_profit: trueProfit,
      disputes: dayDisputes && disputesAmountsAvailable ? {
        count: dayDisputes.count,
        open_amount: Math.round(dayDisputes.open_amount * 100) / 100,
        lost_amount: Math.round(dayDisputes.lost_amount * 100) / 100,
        fees: Math.round(dayDisputes.fees * 100) / 100,
      } : null,
      chargeback_loss_unknown: (dayDisputes && !disputesAmountsAvailable) ? true : undefined,
      chargeback_impact: cbImpact, // R71 Part E: passed to computeDayFields
      meta: {
        spend_store: metaRow ? metaSum.total : 0,
        server_value: metaSrv ? metaSrv.net_value : 0,
        server_orders: metaSrv ? metaSrv.orders : 0,
        fx_missing: metaSum.missing,
      },
      refunds_shopify: shop.refunds ?? null,
      chargeback_revenue: cbImpact?.revenue_subtract ?? 0,
      chargeback_fees: cbImpact?.fees ?? 0,
      cogs_override: cogsResolver ? cogsResolver(date, { slug: cfg.slug, shop: shopForDay }) : null,
      sources: {
        ads: adsValid ? 'google_ads_gaql' : null,
        shop: shopForDay._source || (shopByDay.has(date) ? 'unknown' : null), // R71 F5
        fx: resolvedFx?.source || 'missing',
        server_matched: 'tracking_upload_queue',
        true_profit: trueProfit.available ? 'pnl_true_runs' : null,
      },
      warnings: fxWarn ? [`fx_missing:${date}`] : [],
    };

    const computedDay = computeDayFields(rawDay, cogsPct, cfg);
    // Fill cpc_store
    if (computedDay.ads.clicks > 0 && computedDay.spend_store != null) {
      computedDay.ads.cpc_store = Math.round(computedDay.spend_store / computedDay.ads.clicks * 10000) / 10000;
    }

    // server_roas per day
    if (computedDay.server && computedDay.spend_store != null && computedDay.spend_store > 0) {
      computedDay.server_roas = Math.round((computedDay.server.net_value / computedDay.spend_store) * 10000) / 10000;
    } else {
      computedDay.server_roas = null;
    }

    days.push(computedDay);
  }

  // ── Provisional / final_through ───────────────────────────────────────────
  const finalThrough = [...days].reverse().find((d) => !d.provisional)?.date || null;

  // ── Rollups (computed from all days including internal range) ─────────────
  const rollups = buildRollups(days, fromDate, toDate, finalThrough);

  // Only return days in the requested range to the client
  const requestedDays = days.filter((d) => d.date >= fromDate && d.date <= toDate);

  const today = dayInZone(nowIso, tz);
  const serverProvisional = toDate >= today || !hasRefundLog;

  if (!hasRefundLog) warnings.push('server_refunds_incomplete');

  return {
    account, shopTz, adsTz, tz, computeFrom, adsValid, days, requestedDays, rollups,
    finalThrough, shopByDay, disputesResult, hasRefundLog, serverProvisional, warnings, sourceStatus,
  };
}
