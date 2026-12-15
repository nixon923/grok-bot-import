// Static P&L store configuration. Null fields are TBD — logged/skipped at runtime.
export const PNL_STORES = [
  {
    slug: 'adler-house',
    shopifyDomain: 'mijgiu-xs.myshopify.com',
    currency: 'USD',
    timezone: 'America/Los_Angeles',
    adsCustomerId: '5957841942',
    adsCurrency: 'CAD',
    metaAdAccountId: null, // TBD — owner to provide
    sheetId: '15C0IpVxpunjC5WO2BABjWdc5bB2TMH4_Gaqy2NrnoCs',
    sheetTitle: 'ADLER HOUSE - P/L',
    cogsPctFallback: 0.33,
    mbFeePct: 0.10, // Adler House has a media buyer (10% of Google spend)
    cadToStoreFxFallback: 0.71, // CAD → USD approximate fallback
    // Payout currency-conversion fee — owner-confirmed 1.5%; verify per store, see go-live checklist
    payoutFxFeePct: 0.015, // USD store paid out in CAD domestic — 1.5% conversion fee
    payoutCurrency: null, // TBD — owner to confirm payout currency
    feePct: 0.035, // Shopify Payments fee estimate (% of revenue)
    feeFixed: 0.21, // Shopify Payments fixed fee per paid order
    disputeFee: 15, // Dispute/chargeback fee estimate per dispute
    disputesAffect: 'revenue', // R71: chargebacks reduce net_revenue (owner decision)
  },
  {
    slug: 'adler-bay',
    shopifyDomain: 'dbsn1p-tm.myshopify.com',
    currency: 'GBP',
    timezone: 'Europe/London',
    adsCustomerId: '5563750550',
    adsCurrency: 'CAD',
    metaAdAccountId: null, // TBD
    sheetId: null, // TBD
    sheetTitle: null,
    cogsPctFallback: 0.33,
    mbFeePct: 0, // Adler Bay has no media buyer; MB fee must be 0
    cadToStoreFxFallback: null, // TBD — owner to provide CAD→GBP rate
    // Payout currency-conversion fee — owner-confirmed 1.5%; verify per store, see go-live checklist
    payoutFxFeePct: 0.015, // GBP store paid out in CAD domestic — 1.5% conversion fee
    payoutCurrency: null, // TBD — owner to confirm payout currency
    feePct: 0.035, // Shopify Payments fee estimate (% of revenue)
    feeFixed: 0.21, // Shopify Payments fixed fee per paid order
    disputeFee: 15, // Dispute/chargeback fee estimate per dispute
    disputesAffect: 'revenue', // R71: chargebacks reduce net_revenue (owner decision)
  },
];

const TZ_BY_MARKET = {
  US: 'America/Los_Angeles', CA: 'America/Toronto', UK: 'Europe/London', DE: 'Europe/Berlin',
};

function hasTable(db, name) {
  try { return Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name)); } catch { return false; }
}

// R86: build a config for a store that is not in the static seed list, from the
// stores table + ads_accounts + store_pnl_settings. Returns null when unknown.
function dynamicConfig(slug, db) {
  if (!db || !hasTable(db, 'stores')) return null;
  const store = db.prepare('SELECT slug, market, currency, shopify_domain FROM stores WHERE slug = ?').get(slug);
  if (!store) return null;
  const ads = hasTable(db, 'ads_accounts')
    ? db.prepare(`SELECT customer_id, ads_currency, ads_time_zone FROM ads_accounts WHERE store_slug = ? AND channel = 'google'`).get(slug)
    : null;
  const st = hasTable(db, 'store_pnl_settings')
    ? db.prepare('SELECT * FROM store_pnl_settings WHERE store_slug = ?').get(slug)
    : null;
  const num = (v, d) => (v === null || v === undefined || v === '' ? d : Number(v));
  return {
    slug: store.slug,
    shopifyDomain: store.shopify_domain || null,
    currency: store.currency,
    timezone: ads?.ads_time_zone || TZ_BY_MARKET[store.market] || 'America/Los_Angeles',
    adsCustomerId: ads?.customer_id || null,
    adsCurrency: ads?.ads_currency || null,
    metaAdAccountId: st?.meta_ad_account_id || null,
    sheetId: st?.sheet_id || null, // null = skip the sheet write
    sheetTitle: st?.sheet_title || null,
    cogsPctFallback: num(st?.cogs_pct_fallback, 0.33),
    mbFeePct: num(st?.mb_fee_pct, 0),
    cadToStoreFxFallback: st?.cad_to_store_fx_fallback == null ? null : Number(st.cad_to_store_fx_fallback),
    payoutFxFeePct: num(st?.payout_fx_fee_pct, 0.015),
    payoutCurrency: st?.payout_currency || null,
    feePct: num(st?.fee_pct, 0.035),
    feeFixed: num(st?.fee_fixed, 0.21),
    disputeFee: num(st?.dispute_fee, 15),
    disputesAffect: 'revenue',
  };
}

/** Config for `slug`, or null when the store is unknown (never throws). */
export function findStoreConfig(slug, db = null) {
  return PNL_STORES.find((s) => s.slug === slug) || dynamicConfig(slug, db);
}

/** Returns the config for `slug`; throws "not configured" only when the store is unknown. */
export function getStoreConfig(slug, db = null) {
  const cfg = findStoreConfig(slug, db);
  if (!cfg) throw new Error(`Unknown PNL store: ${slug}`);
  return cfg;
}

/** All configured stores: the seeded Adlers (unchanged) plus every other store in the DB. */
export function getStores(db = null) {
  if (!db || !hasTable(db, 'stores')) return PNL_STORES;
  const extra = db.prepare('SELECT slug FROM stores ORDER BY rowid').all()
    .map((r) => r.slug)
    .filter((slug) => !PNL_STORES.some((s) => s.slug === slug))
    .map((slug) => dynamicConfig(slug, db))
    .filter(Boolean);
  return [...PNL_STORES, ...extra];
}
