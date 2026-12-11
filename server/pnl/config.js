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

/** Returns the config for `slug` or throws if unknown. */
export function getStoreConfig(slug) {
  const cfg = PNL_STORES.find((s) => s.slug === slug);
  if (!cfg) throw new Error(`Unknown PNL store: ${slug}`);
  return cfg;
}

/** All configured stores. */
export function getStores() {
  return PNL_STORES;
}
