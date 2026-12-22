# R105 — Metrics API: count every Online Store refund, including amount-only and Ethoca / chargeback auto-prevention refunds

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r105-metrics-refunds`.
- Push only that branch: `git push -u github r105-metrics-refunds`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens or passwords. Never touch deploy config, the Dockerfile, Railway or env settings.
- Do not call production, do not run the production backfill, and do not write to any real store. Tony deploys and runs the backfill after merge.
- No real network calls in tests. Inject fake `graphql` functions.
- Additive DB changes only. Never drop or wipe `metrics_shop_daily` or other tables.
- Stop after pushing and say "pushed".

## Owner request (Dec 21, 2026)
Refunds must be caught reliably for every store (Adler House, Adler Bay, Urban Parker, and future stores). `shop.refunds` and `shop.refund_list` in `GET /metrics/v1/:store` must include every Online Store refund, including Ethoca / chargeback auto-prevention refunds and amount-only refunds (a custom amount refunded with no refunded line items). Bucket each refund by its `createdAt` in the shop timezone. Shop-channel (Shop app) refunds stay excluded. December must be backfilled so past days are correct.

Evidence from Shopify Admin, Adler House:
- #AH1323: refunded $89.99, refund createdAt 2026-12-17T02:21:48Z = Dec 16, 6:21 PM PT. Tagged ETHOCA. No refund line items.
- #AH1326: refunded $206.99, refund createdAt 2026-12-20T16:49:17Z = Dec 20, 8:49 AM PT. Tagged ETHOCA. Timeline: "Chargeback: Auto Prevention refunded $206.99 USD". Refund completed 2026-12-21 17:02 UTC. No refund line items; the adjustments are REFUND_DISCREPANCY.

Live API on Dec 21 shows Adler House `shop.refunds` = 0 and `refund_list` = [] on every December day.

## What the code does today (diagnosis)
1. **Settled days use ShopifyQL `returns`.** `computeShopDay` in `server/metrics/shopDay.js`, final mode, sets `online.refunds = ql.onlineReturns` from `runShopifyQL` in `server/pnl/shopify.js`. Shopify sales reports count returns, not refunds: a custom-amount refund with no returned products does not appear in the Sales report (Shopify Help Center, "Sales discrepancies"). So amount-only refunds are missing from `shop.refunds` on final days. Adler Bay December days and Adler House Dec 1–9 are `shopifyql_final`.
2. **Live days never store the refund list.** `computeShopDay` live mode (`source: 'admin_live'`) returns `refund_list: []` always. Adler House Dec 10–21 are `admin_live`, so their `refund_list` is always empty.
3. **Live refund amount comes from `fetchDayRevenueAdmin` pass 2** in `server/pnl/shopify.js`, which sums `refund.totalRefundedSet`. #AH1326 was still pending when Dec 20 was cached (fetched 2026-12-21T09:15:56Z; refund completed 2026-12-21T17:02Z). Whether `totalRefundedSet` is 0 while a refund is pending, or these refunds are missed for another reason, is not confirmed. Make the amount robust (step 2 below).
4. **`isDayFinal` is wrong for timezones behind UTC.** In `server/metrics/shopDay.js`, `isDayFinal` builds the local date string but drops the local hour, so for America/Los_Angeles and America/Vancouver it puts the end of a shop day about 24 hours late. Checked locally: end of 2026-12-20 in America/Los_Angeles comes out as 2026-12-22T00:00:00Z instead of 2026-12-21T08:00:00Z. Europe/London is correct. Result: the morning-after refresh stores Adler House and Urban Parker days as `admin_live` provisional.
5. **Provisional days are never refreshed again.** In `server/pnl/schedule.js` `tick`, `if (hasStableOkRun(...)) continue;` skips the metrics refresh too. Once the P&L run for a day is stable, that day is never refreshed, so an `admin_live` provisional row stays provisional forever, and a refund that completes later is never picked up. Adler House rows from Dec 10 on are still `shop_provisional: true`.
6. **Cached rows win.** `loadShopData` in `server/metrics/sources.js` reads `metrics_shop_daily` `schema_v = 2` rows first, and `refreshShopDays` skips rows with `schema_v = 2 AND finalized = 1` unless `force`. So past days only change after a forced backfill.
7. There is no Ethoca-tag filter and no chargeback filter in the refund code. #AH1323 and #AH1326 are not in the disputes list, so the R71/R73 chargeback logic never added them.

Not broken, keep it: live Nov 21 Adler House `net_revenue` = 320.00 (#AH1284 chargeback 59.99 on gross 379.99) and Dec 9 `net_revenue` = 506.90 (#AH1224 dispute not subtracted because the order was already refunded $126).

## Changes
1. **One refund source for every day, live or final.** Add a shared helper (for example `fetchRefundsForDay(graphql, date, shopTz)` in `server/metrics/shopDay.js`, or a small new file under `server/metrics/`) that reads refunds from the Admin API orders query and returns per-refund entries. Use it in both final and live modes of `computeShopDay`, and for the on-demand live read in `loadShopData` (`sources.js`), so `refund_list` is filled on `admin_live` days too.
   - Find candidate orders with a window wide enough to catch late updates: orders whose `updated_at` is from 1 day before the date to at least 3 days after it (a refund can complete, or the order can be edited, after the refund day). Keep paging until done; raise the page cap if needed and log if it is hit.
   - Query per refund: `id`, `createdAt`, `note`, `totalRefundedSet { shopMoney { amount } }`, `transactions(first: 20) { nodes { kind status amountSet { shopMoney { amount } } } }`, `refundLineItems(first: 1) { nodes { id } }`, and the order's `name`, `sourceName`, `app { name }`, `tags`.
   - Keep a refund only when `dayInZone(refund.createdAt, shopTz) === date`.
2. **Refund amount.** Use `totalRefundedSet`. If it is 0, use the sum of that refund's `REFUND` transactions with status `SUCCESS`. Ignore `PENDING`, `FAILURE` and `ERROR` transactions. Skip a refund whose amount is still 0. Do not compute the amount from refund line items, because amount-only refunds have none.
3. **Channel.** Classify the order with the same Online Store rule as `isOnlineStore` in `server/pnl/shopify.js` (export it or share it; do not duplicate a different rule). Online Store refunds go to `shop.refunds` / `shop.online.refunds` and to `shop.refund_list`. Shop-channel refunds stay out of `shop.refunds` and `shop.refund_list`, and go to `shop.shop_app.refunds` as today.
4. **`shop.refunds` = sum of the Online Store refund entries for that day** from this helper, in both live and final mode. Keep ShopifyQL for gross, discounts, net and orders. Recompute `online.net` so that `gross = net + refunds` still holds (`gross` stays after-discount, before refunds, as R71 defined). Keep `returns` column = Online Store refunds.
   - If the refund helper fails for a day, keep the previous behaviour for that day (ShopifyQL `returns` or Admin pass 2), keep the old cached `refund_list` if any, and log a warning. Do not write 0 refunds because of a failed fetch.
5. **Late refunds on cached days.** Store a refund-check version or timestamp if useful, but at minimum make sure days are re-checked after they end:
   - Fix `isDayFinal` so the end of a shop day is the real next midnight in the shop timezone for every timezone (include the local hour, minute and second in the offset calculation, or use a simpler correct method). Add tests for America/Los_Angeles, America/Vancouver, Europe/London and UTC.
   - In `server/pnl/schedule.js`, run the metrics shop refresh for yesterday and the previous days even when `hasStableOkRun` skips the P&L run. Also refresh the last 7 days for each store once per day with `force: true`, so refunds created or completed later are picked up. Keep the existing 500 ms throttle.
6. **No double counting with chargebacks.** Keep the R71/R73 revenue-mode logic in `server/metrics/storeDays.js` unchanged in behaviour: a dispute subtracts only `max(0, dispute amount − order refunded)`, using `order_refunded_amount` (the order's `totalRefundedSet`) first. Because amount-only refunds are now in `refund_list`, the fallback `orderRefundTotals` from `refund_list` also sees them. An Ethoca refund that prevented a chargeback must be counted once, as the refund on its refund date.
7. **Backfill December, all stores, automatically after deploy.** Add a one-time boot job (same pattern as `startShopBackfillJob`, about 120 s after boot, skipped when `NODE_ENV=test`), gated by a new marker `metrics_backfill_state.key = 'shop_refunds_r105'`. It runs `refreshShopDays(db, { slug, from: '2026-11-01', to: yesterday, force: true })` for every configured store, then writes the marker only if no store had errors. Use the existing manual route `POST /api/metrics/shop-backfill { from, to, force: true }` as the fallback. Do not run any backfill yourself.
8. **Docs.** Update `docs/METRICS_API.md` refund section: `shop.refunds` and `shop.refund_list` come from Admin API refunds (money actually refunded, including amount-only and Ethoca / auto-prevention refunds), by refund `createdAt` in shop timezone, Online Store only; the 7-day re-check; the R105 backfill marker.
9. Do not change attribution, Command Center, tracking uploads, P&L output, Meta, Google, or the disputes fetch.

## Tests (new file `test/r105-metrics-refunds.test.js`)
- Amount-only refund, no line items, REFUND_DISCREPANCY adjustment, tag ETHOCA, Online Store: counted in `shop.refunds` and `shop.refund_list` on the refund `createdAt` day in shop tz, in both final and live mode.
- Refund created 2026-12-17T02:21:48Z on an America/Los_Angeles store lands on 2026-12-16. Refund created 2026-12-20T16:49:17Z lands on 2026-12-20.
- `totalRefundedSet` = 0 but a SUCCESS REFUND transaction of 206.99: counted as 206.99. Only PENDING transactions: not counted yet.
- Live mode fills `refund_list`.
- Shop-channel refund (sourceName `shop_app` or app "Shop"): excluded from `shop.refunds` and `shop.refund_list`, still in `shop.shop_app.refunds`.
- Refund helper throws: the day keeps the old refund value, not 0.
- `isDayFinal`: at 2026-12-21T09:15Z, 2026-12-20 is final for America/Los_Angeles, America/Vancouver and Europe/London.
- Scheduler refreshes metrics shop days even when the P&L run is stable.
- Boot backfill runs once with force for all stores and writes marker `shop_refunds_r105`.
- Existing tests still pass, especially `test/r73-disputes.test.js` (Nov 21 net_revenue 320.00; Dec 9 net_revenue 506.90), `test/r71-chargebacks.test.js`, `test/r71-wiring.test.js`, `test/r70-*.test.js`, `test/r67-metrics-shop-refunds.test.js`. Update a fixture only if it relied on live mode returning an empty `refund_list`, and say so in the final message.

## Done when
- For every store, `shop.refunds` and `shop.refund_list` include every Online Store refund, including amount-only and Ethoca / chargeback auto-prevention refunds, on the refund `createdAt` day in the shop timezone.
- Shop-channel refunds stay excluded.
- `admin_live` days have a filled `refund_list`, and US-timezone days become final the morning after.
- A one-time forced backfill from 2026-11-01 to yesterday for all stores runs on boot after deploy.
- R73 checks still hold: Nov 21 net_revenue 320.00, Dec 9 net_revenue 506.90.
- `TZ=UTC npm test` passes except the known failure "candidate to job fails clearly when Shopify is not connected", and `npm run build` succeeds.
- Branch `r105-metrics-refunds` is pushed to `github` only. Stop and say "pushed".
