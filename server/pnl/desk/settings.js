// Per-store PNL desk settings. Stored as JSON so new knobs need no migration.
import { findStoreConfig } from '../config.js';

export const BASE_DEFAULTS = {
  cogs_target_pct: 0.33,        // estimate when no invoice / top-up covers the day
  mb_fee_pct: 0,                // media-buyer fee on Google spend (store currency)
  mb_fee_from: '',              // first day the media-buyer fee applies ('' = always)
  ads_fx_mode: 'daily',         // 'daily' (ECB CAD→store) | 'fixed'
  ads_fx_fixed: null,           // CAD → store currency when fixed (or no daily rate yet)
  ads_fx_fee_pct: 0,            // card / bank foreign-transaction fee on Ads charges
  ads_day: 'shop',              // store time only: 'shop' = Google spend moved onto the store's day (hourly) | 'ads'
  hist_fee_pct: 0.029,          // fees on imported/historic days: (rev + shop) × pct + fixed / day
  hist_fee_fixed: 0.3,
  profit_minus_refunds: true,   // the old sheet did not subtract refunds (D); the desk does by default
  cogs_on: 'gross',             // COGS % applies to 'gross' (Revenue + Shop) or 'net' (after refunds)
  invoice_start: '',            // first order day billed by supplier invoice (exact COGS)
  roas_good: 2,                 // ROAS cell turns green at this
  roas_great: 3,                // and dark green here (the line that matters)
  shop_cac: 0,                  // Shop campaigns: cost per Shop order (no API) — 0 = off
  shop_cac_small: 0,            // lower CAC for small orders…
  shop_cac_small_under: 0,      // …under this order value
  paypal_fee_pct: 0.0349,       // PayPal orders (no fee data from Shopify)
  paypal_fee_fixed: 0.49,
  targets: [0.1, 0.2, 0.3, 0.4],
  topup_pool: '',               // stores with the same pool share 'shared' top-ups by revenue (USD)
  // R109
  channels: ['google'],         // channels this store runs (google, shop, meta, email) — columns + overview
  cogs_low_pct: 0.30,           // product alerts: actual COGS under this = room to lower price for volume
  cogs_high_pct: 0.33,          // …over this = raise price (the ones that cost money)
  price_target_pct: null,       // COGS % suggested prices aim for (null = COGS target)
  local_fx_fee_pct: 0.015,      // estimate only: Shopify conversion fee when the customer pays in a local currency
};

export const CHANNELS = ['google', 'shop', 'meta', 'email'];

const STORE_DEFAULTS = {
  // Daily ECB CAD → store rate; the fixed rate is only the fallback when a day has none.
  'adler-house': { cogs_target_pct: 0.33, mb_fee_pct: 0.1, mb_fee_from: '2026-10-14', ads_fx_mode: 'daily', ads_fx_fixed: 0.71, topup_pool: 'buckydrop', shop_cac: 30, shop_cac_small: 16.5, shop_cac_small_under: 40, channels: ['google', 'shop'] },
  'adler-bay': { cogs_target_pct: 0.36, mb_fee_pct: 0, ads_fx_mode: 'daily', ads_fx_fixed: 0.5371, topup_pool: 'buckydrop', channels: ['google', 'meta'] },
};

const NUM_KEYS = ['cogs_target_pct', 'mb_fee_pct', 'ads_fx_fixed', 'ads_fx_fee_pct', 'hist_fee_pct', 'hist_fee_fixed', 'roas_good', 'roas_great',
  'shop_cac', 'shop_cac_small', 'shop_cac_small_under', 'paypal_fee_pct', 'paypal_fee_fixed', 'cogs_low_pct', 'cogs_high_pct', 'price_target_pct', 'local_fx_fee_pct'];
const ENUMS = { ads_fx_mode: ['daily', 'fixed'], ads_day: ['shop', 'ads'], cogs_on: ['gross', 'net'] };
const DATE_KEYS = ['mb_fee_from', 'invoice_start'];

export function defaultSettings(slug, db = null) {
  const cfg = findStoreConfig(slug, db);
  const out = { ...BASE_DEFAULTS, ...(STORE_DEFAULTS[slug] || {}) };
  if (!STORE_DEFAULTS[slug] && cfg) {
    out.cogs_target_pct = cfg.cogsPctFallback ?? out.cogs_target_pct;
    out.mb_fee_pct = cfg.mbFeePct ?? 0;
    out.ads_fx_fixed = cfg.cadToStoreFxFallback ?? null;
  }
  return out;
}

export function getSettings(db, slug) {
  const base = defaultSettings(slug, db);
  let saved = {};
  try {
    const row = db.prepare('SELECT json FROM pnl_desk_settings WHERE store_slug = ?').get(slug);
    saved = row ? JSON.parse(row.json || '{}') : {};
  } catch { saved = {}; }
  return { ...base, ...saved };
}

/** Validate a partial patch; returns { ok, settings | error }. */
export function saveSettings(db, slug, patch = {}) {
  const clean = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in BASE_DEFAULTS)) continue;
    if (NUM_KEYS.includes(k)) {
      if (v === null || v === '') { clean[k] = null; continue; }
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0 || n > (k === 'shop_cac_small_under' ? 100000 : 1000)) return { ok: false, error: `${k} must be a number.` };
      clean[k] = n;
    } else if (ENUMS[k]) {
      if (!ENUMS[k].includes(v)) return { ok: false, error: `${k} must be ${ENUMS[k].join(' or ')}.` };
      clean[k] = v;
    } else if (DATE_KEYS.includes(k)) {
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) return { ok: false, error: `${k} must be YYYY-MM-DD.` };
      clean[k] = v || '';
    } else if (k === 'topup_pool') {
      clean[k] = String(v || '').trim().toLowerCase().slice(0, 40);
    } else if (k === 'profit_minus_refunds') {
      clean[k] = Boolean(v);
    } else if (k === 'channels') {
      if (!Array.isArray(v) || v.some((c) => !CHANNELS.includes(c))) return { ok: false, error: `channels are ${CHANNELS.join(', ')}.` };
      clean[k] = CHANNELS.filter((c) => v.includes(c));
    } else if (k === 'targets') {
      if (!Array.isArray(v) || v.length > 6 || v.some((t) => !(Number(t) >= 0 && Number(t) < 1))) return { ok: false, error: 'targets are fractions under 1.' };
      clean[k] = v.map(Number);
    }
  }
  let saved = {};
  try { saved = JSON.parse(db.prepare('SELECT json FROM pnl_desk_settings WHERE store_slug = ?').get(slug)?.json || '{}'); } catch { saved = {}; }
  const next = { ...saved, ...clean };
  db.prepare('INSERT OR REPLACE INTO pnl_desk_settings (store_slug, json, updated_at) VALUES (?, ?, ?)')
    .run(slug, JSON.stringify(next), new Date().toISOString());
  return { ok: true, settings: getSettings(db, slug) };
}
