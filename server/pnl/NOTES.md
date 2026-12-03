# P&L Module Notes

## Reused (zero new deps)
- `makeGraphql` (server/ads/shopify.js) — Shopify Admin GraphQL factory, per-store
- `shopifyAdminFetch` (server/shopifyAuth.js) — Shopify auth (used by makeGraphql internally)
- `getStore` / `listStores` (server/db.js) — store record + decrypted token
- `searchGaql` + `getAccount` (server/ads/composio.js, server/ads/sync.js) — Composio Google Ads
- `getToken` + `metaFetch` (server/meta/routes.js) — Meta Graph API client
- `dayInZone` (server/ads/shopify.js) — IANA timezone → 'YYYY-MM-DD'
- Admin router pattern (`requireAdmin` via `api` router, `asyncRoute` wrapper)
- Scheduler pattern from server/ads/schedule.js (setInterval + unref + test guard)

## Added (new code in this module)
- Google Sheets plain REST client with service-account JWT (no googleapis)
- RS256 JWT signer via node:crypto createSign (no external package)
- ShopifyQL revenue parsing + cancelled-order subtraction
- Per-order channel classifier (meta / google / other) via UTM + referrer heuristics
- P&L row computation (profit, ROAS, CPC in store currency)
- Sheet writer: find/create month tab, assert date serial, skip formula cells
- Recap text builder
- pnl_runs + pnl_writes DB schema

## Missing / TBD
- Adler Bay sheetId + timezone (cfg.sheetId = null, cfg.timezone = null; both logged/skipped at runtime)
- Meta ad account IDs (cfg.metaAdAccountId = null for both stores; metaGet = null, skipped)
- CAD→GBP FX rate for Adler Bay (cadToStoreFxFallback = null; must be supplied)
- PNL_ENABLED defaults to '0'; set to '1' to allow scheduler live runs
- PNL_RECAP_WEBHOOK_URL is optional; if unset, no webhook is posted
- GOOGLE_SERVICE_ACCOUNT_JSON must be set for Sheets writes (dry-run still works without it)
