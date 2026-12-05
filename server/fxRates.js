/**
 * Daily 30-day average USD→GBP and USD→EUR from Frankfurter (ECB reference rates).
 * No network calls on import — call initFxRates(db) at server startup.
 *
 * TO_USD.GBP and TO_USD.EUR in server/spy/fx.js are mutated in place so all
 * callers (charmPricing, pipelineEconomics, storeSettings, etc.) see the live rate.
 */
import { getSetting, setSetting, listStores } from './db.js';
import { setLiveFxRates } from './spy/fx.js';

// Hard-coded fallbacks: 30-day ECB averages as of 2026-12-05.
// TO_USD shape: USD per unit (e.g. 1.3172 means 1 GBP = $1.3172).
export const FALLBACK_GBP_USD_PER = 1.3172;
export const FALLBACK_EUR_USD_PER = 1.1002;

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function daysAgoIso(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

function loadStored(db) {
  const gbp = parseFloat(getSetting(db, 'fx_usd_to_gbp_avg') || '0');
  const eur = parseFloat(getSetting(db, 'fx_usd_to_eur_avg') || '0');
  const fetchedAt = getSetting(db, 'fx_fetched_at') || '';
  return { gbp, eur, fetchedAt };
}

async function fetchFromFrankfurter() {
  const today = todayIso();
  const from = daysAgoIso(30);
  const url = `https://api.frankfurter.dev/v1/${from}..${today}?base=USD&symbols=GBP,EUR`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  const dailyRates = json?.rates || {};
  const dates = Object.keys(dailyRates).sort();
  if (!dates.length) throw new Error('No rate data returned');
  const gbpVals = [];
  const eurVals = [];
  for (const date of dates) {
    const r = dailyRates[date];
    if (r?.GBP > 0) gbpVals.push(r.GBP);
    if (r?.EUR > 0) eurVals.push(r.EUR);
  }
  if (!gbpVals.length || !eurVals.length) throw new Error('GBP or EUR missing from response');
  const gbpAvg = gbpVals.reduce((a, b) => a + b, 0) / gbpVals.length;
  const eurAvg = eurVals.reduce((a, b) => a + b, 0) / eurVals.length;
  return {
    gbpAvg,
    eurAvg,
    windowFrom: dates[0],
    windowTo: dates[dates.length - 1],
    days: gbpVals.length,
  };
}

async function fetchAndStore(db) {
  let result;
  try {
    result = await fetchFromFrankfurter();
  } catch (err) {
    console.error(`[fxRates] fetch failed: ${err.message}`);
    return null;
  }
  const { gbpAvg, eurAvg, windowFrom, windowTo, days } = result;
  setSetting(db, 'fx_usd_to_gbp_avg', gbpAvg.toFixed(6));
  setSetting(db, 'fx_usd_to_eur_avg', eurAvg.toFixed(6));
  setSetting(db, 'fx_window_from', windowFrom);
  setSetting(db, 'fx_window_to', windowTo);
  setSetting(db, 'fx_days', String(days));
  setSetting(db, 'fx_fetched_at', new Date().toISOString());
  return result;
}

/** Returns the current FX status for the settings page. */
export function getFxStatus(db) {
  const gbpAvg = parseFloat(getSetting(db, 'fx_usd_to_gbp_avg') || '0');
  const eurAvg = parseFloat(getSetting(db, 'fx_usd_to_eur_avg') || '0');
  const windowFrom = getSetting(db, 'fx_window_from') || '';
  const windowTo = getSetting(db, 'fx_window_to') || '';
  const days = parseInt(getSetting(db, 'fx_days') || '0', 10);
  const fetchedAt = getSetting(db, 'fx_fetched_at') || '';
  return {
    usd_to_gbp_avg: gbpAvg || null,
    usd_to_eur_avg: eurAvg || null,
    gbp_usd_per: gbpAvg > 0 ? Math.round((1 / gbpAvg) * 10000) / 10000 : FALLBACK_GBP_USD_PER,
    eur_usd_per: eurAvg > 0 ? Math.round((1 / eurAvg) * 10000) / 10000 : FALLBACK_EUR_USD_PER,
    window_from: windowFrom,
    window_to: windowTo,
    days,
    fetched_at: fetchedAt,
    fallback: !gbpAvg,
  };
}

/**
 * Load rates from DB (apply immediately), fetch from Frankfurter if stale (>24h),
 * and schedule a daily check. Returns { stop } to cancel the interval.
 */
export function initFxRates(db) {
  const stored = loadStored(db);

  // Apply whatever we have immediately (stored or fallback) so pricing is never blocked.
  if (stored.gbp > 0 && stored.eur > 0) {
    setLiveFxRates(stored.gbp, stored.eur);
  } else {
    setLiveFxRates(1 / FALLBACK_GBP_USD_PER, 1 / FALLBACK_EUR_USD_PER);
  }

  const isStale = !stored.gbp
    || !stored.fetchedAt
    || (Date.now() - new Date(stored.fetchedAt).getTime() > 24 * 60 * 60 * 1000);

  async function tryFetch() {
    const prevGbp = stored.gbp > 0 ? stored.gbp : 1 / FALLBACK_GBP_USD_PER;
    const prevEur = stored.eur > 0 ? stored.eur : 1 / FALLBACK_EUR_USD_PER;
    const result = await fetchAndStore(db);
    if (!result) return;
    const { gbpAvg, eurAvg } = result;
    setLiveFxRates(gbpAvg, eurAvg);

    // Auto-requote unpushed listings across all stores when rate shifts by >0.5%.
    const gbpShift = Math.abs(gbpAvg - prevGbp) / prevGbp;
    const eurShift = Math.abs(eurAvg - prevEur) / prevEur;
    if (gbpShift > 0.005 || eurShift > 0.005) {
      try {
        const { requoteAllUnpushed } = await import('./storeSettings.js');
        const updated = requoteAllUnpushed(db);
        if (updated > 0) console.log(`[fxRates] rate shift >0.5% — requoted ${updated} listings`);
      } catch (err) {
        console.error('[fxRates] auto-requote failed:', err.message);
      }
    }
  }

  if (isStale) {
    setImmediate(() => tryFetch().catch((err) => console.error('[fxRates] startup fetch error:', err.message)));
  }

  // Check every hour; re-fetch if the stored rate is older than 23h.
  const timer = setInterval(() => {
    const fresh = loadStored(db);
    const age = Date.now() - new Date(fresh.fetchedAt || 0).getTime();
    if (age > 23 * 60 * 60 * 1000) {
      tryFetch().catch((err) => console.error('[fxRates] scheduled fetch error:', err.message));
    }
  }, 60 * 60 * 1000);
  if (timer.unref) timer.unref();

  return { stop: () => clearInterval(timer) };
}

/** Manual refresh triggered by the Settings "Refresh rate" button. */
export async function refreshFxRates(db) {
  const result = await fetchAndStore(db);
  if (!result) {
    // Ensure fallback is applied if nothing stored
    const stored = loadStored(db);
    if (!stored.gbp) setLiveFxRates(1 / FALLBACK_GBP_USD_PER, 1 / FALLBACK_EUR_USD_PER);
    throw new Error('FX rate fetch failed. Using last stored or fallback rate.');
  }
  setLiveFxRates(result.gbpAvg, result.eurAvg);
  return getFxStatus(db);
}
