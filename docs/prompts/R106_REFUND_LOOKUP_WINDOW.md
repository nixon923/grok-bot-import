# R106 — Metrics API: catch refunds on orders updated later, and backfill stores without Shopify reports access

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r106-refund-window`.
- Push only that branch: `git push -u github r106-refund-window`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens or passwords. Never touch deploy config, the Dockerfile, Railway or env settings.
- Do not call production, do not run the production backfill, and do not write to any real store. Tony deploys and reruns the backfill after merge.
- No real network calls in tests. Inject fake `graphql` functions.
- Additive DB changes only. Never drop or wipe `metrics_shop_daily` or other tables.
- Stop after pushing and say "pushed".

## What R105 got right (keep it)
R105 is live (main `704c57a`). For Adler House, Nov 1 to Dec 21, Shopify Admin matches the metrics API for these Online Store refunds:
- Nov 3: #AH1265, 37.99
- Nov 5: #AH1228, #AH1229, #AH1230, #AH1249, 592.96 total
- Nov 17: #AH1282, 59.99
- Nov 20: #AH1267, #AH1348, 114.98 total
- Nov 26: #AH1171, 13.99
- Dec 16: #AH1323, 89.99
- Dec 20: #AH1326, 206.99

Shop-channel refunds stay excluded from `shop.refunds` and `shop.refund_list`: Nov 8 #AH1293 38.58, Nov 26 #AH1283 26.99, Dec 3 #AH1273 77.20.
Chargeback entries on Nov 1 (#AH1187, 44.99) and Nov 21 (#AH1284, 59.99) stay. Nov 21 net_revenue = 320.00. Dec 9 net_revenue = 506.90.

## Bug 1: refunds on orders updated later are missed
`fetchRefundsForDay` in `server/metrics/refunds.js` finds orders with:
`updated_at:>='<date-1>' updated_at:<='<date+4>'`.
A refund updates the order when it happens, but any later edit moves `updated_at` forward, past `date+4`.

Confirmed case, Adler House:
- #AH1224 refunded $126.00 on Nov 29, 6:58 PM PT (tagged ETHOCA).
- The order was last updated Dec 9, 15:55 UTC, which is after Dec 3 (Nov 29 + 4 days).
- After the R105 backfill, Nov 29 shows `shop.refunds` 0 and an empty `refund_list`. Before R105 it showed 126.

## Bug 2: Urban Parker days fail when Shopify reports access is denied
`computeShopDay` final mode calls `runShopifyQL`. Urban Parker's Shopify app is denied `shopifyqlQuery` (`read_reports` scope missing). The R105 backfill logged `urban-parker ... error: Access denied for shopifyqlQuery field` for 50 days (Nov 1 to Dec 20) and processed only Dec 21, which was still live. Those days were not rebuilt. The boot marker `shop_refunds_r105` was not written because a store had errors.

## Changes
1. **Lookup window.** In `fetchRefundsForDay`, keep the lower bound `updated_at >= date - 1 day`, and remove the upper bound of `date + 4 days` (or set the upper bound to now). An order refunded on `date` has `updated_at` on or after the refund, so dropping the upper bound cannot drop that refund. Keep paging until done, keep `REFUND_PAGE_CAP`, and keep the warning if the cap is hit. Still keep a refund only when `dayInZone(refund.createdAt, shopTz) === date`, so a wider search does not put a refund on the wrong day.
2. **Reports denied.** When final mode's `runShopifyQL` fails because ShopifyQL is denied or unavailable, fall back to the Admin API path (`fetchDayRevenueAdmin`), the same source live mode uses, and still apply the Admin refund helper result. Save the day instead of counting it as an error. Mark the source so it is clear the day came from the Admin API (for example `admin_live` or a new `admin_final`), and do not break readers of `source`. Log one warning per store per run, not one per day, if practical.
3. **Backfill again after deploy.** Add a one-time boot job like `startRefundsBackfillJob`, gated by a new marker `shop_refunds_r106`, about 120 s after boot, skipped when `NODE_ENV=test`. Force-refresh `2026-11-01` through yesterday for every configured store. Write the marker only if no store had errors. Do not reuse or delete the `shop_refunds_r105` marker. Do not run the backfill yourself.
4. Do not change attribution, tracking uploads, P&L output, Meta, Google, disputes, or the Shop-channel exclusion. Do not change refund amounts or the refund `createdAt` bucketing.

## Tests (`test/r106-refund-window.test.js`)
- An Online Store refund created on 2026-11-29 whose order `updated_at` is 2026-12-09 is counted on Nov 29 in `shop.refunds` and `refund_list` (amount 126.00, order #AH1224).
- A refund created on a different shop day is not counted on this day, even if the order is returned by the wider search.
- Shop-channel refunds stay out of `shop.refunds` and `shop.refund_list`.
- Final mode where `runShopifyQL` throws the `read_reports` access-denied error still saves the day from the Admin API, with refunds from the Admin refund helper, and does not increment `errors`.
- Boot backfill runs once with force for all stores and writes marker `shop_refunds_r106` only when no store errored.
- Existing tests still pass, especially `test/r105-metrics-refunds.test.js`, `test/r73-disputes.test.js`, `test/r71-chargebacks.test.js`, `test/r67-metrics-shop-refunds.test.js`.

## Done when
- Nov 29 Adler House includes #AH1224, 126.00, after the backfill.
- Refunds on orders updated long after the refund day are found.
- A store without Shopify reports access still gets its days and refunds saved.
- The R105 matches listed above, the Shop-channel exclusions, Nov 21 net 320.00 and Dec 9 net 506.90 are unchanged.
- `TZ=UTC npm test` passes except the known failure "candidate to job fails clearly when Shopify is not connected", and `npm run build` succeeds.
- Branch `r106-refund-window` is pushed to `github` only. Stop and say "pushed".
