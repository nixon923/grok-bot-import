// Static P&L store configuration. Null fields are TBD — logged/skipped at runtime.
export const PNL_STORES = [
  {
    slug: 'adler-house',
    shopifyDomain: 'mijgiu-xs.myshopify.com',
    currency: 'USD',
    timezone: 'America/Vancouver',
    adsCustomerId: '5957841942',
    adsCurrency: 'CAD',
    metaAdAccountId: null, // TBD — owner to provide
    sheetId: '15C0IpVxpunjC5WO2BABjWdc5bB2TMH4_Gaqy2NrnoCs',
    sheetTitle: 'ADLER HOUSE - P/L',
    cogsPctFallback: 0.33,
    mbFeePct: 0.10,
    cadToStoreFxFallback: 0.71, // CAD → USD approximate fallback
  },
  {
    slug: 'adler-bay',
    shopifyDomain: 'dbsn1p-tm.myshopify.com',
    currency: 'GBP',
    timezone: null, // TBD — asserted vs shop.ianaTimezone at runtime
    adsCustomerId: '5563750550',
    adsCurrency: 'CAD',
    metaAdAccountId: null, // TBD
    sheetId: null, // TBD
    sheetTitle: null,
    cogsPctFallback: 0.33,
    mbFeePct: 0.10,
    cadToStoreFxFallback: null, // TBD — owner to provide CAD→GBP rate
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
