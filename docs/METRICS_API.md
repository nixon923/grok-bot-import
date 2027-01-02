# Metrics API

Read-only. Auth: `Authorization: Bearer $METRICS_API_TOKEN`. Token from owner.

## Endpoints

### GET /metrics/v1/media-buyer
Same payload as the MCP `media_buyer_snapshot` tool, for any AI media buyer (Grok, Claude, scripts). SQLite only, zero external calls.

```bash
curl -H "Authorization: Bearer $METRICS_API_TOKEN" \
  "https://moarbrands.com/metrics/v1/media-buyer?store=adler-house&days=14&limit=40"
```

**Query params** — all optional
- `store` — slug; omit for every store
- `days` — window ending on the last synced day (default 14, max 60); `to` — end day YYYY-MM-DD
- `limit` — products per store, by spend (default 40, max 200); `min_spend`
- `product_ids` — comma list to zoom in
- `active_only=1`, `daily=0` (no per-product day arrays), `images=0`

Per store: `dates`, `day.google` / `day.product_rev` (and `day.store`: revenue, orders, Google, Meta, net profit, ROAS from the Command Center snapshot), `be_roas`, `season_now` / `season_ahead`, `totals` (spend, ROAS, flag counts, `draft_hints`). Per product: `id, title, img, status, price, compare, cost, be, season, fit, spend, rev, qty, roas, cpa, clicks, cpc, ctr, d3, d7, flags, hint, d {sp, rv, q}`. Money in store currency. `fit` = now | ahead | all | off. `hint: "draft?"` = code suggests drafting (wrong season, or real spend and no sales).

### GET /metrics/v1/stores
Lists all configured stores with currency, timezone, last sync dates.

### GET /metrics/v1/:store
Returns daily metrics for a store.

```bash
curl -H "Authorization: Bearer $METRICS_API_TOKEN" \
  "https://moarbrands.com/metrics/v1/adler-house?from=2026-11-20&to=2026-12-03&cogs_pct=0.33"
```

**Query params**
- `from` / `to` — YYYY-MM-DD. Defaults: `to` = yesterday in Ads tz, `from` = to−13. Max 62 days.
- `cogs_pct` — 0–1 (default from store config, usually 0.33). Pass your sheet's COGS % if you have actuals.
- `fx` — `daily` (default, ECB via fx_daily table) or `fixed` (uses config fallback; Adler Bay returns 400 until set).
- `nocache=1` — bypass the 5-min GAQL cache.
- `tz` — optional. An IANA zone, or `reporting` for the desk's one clock (Settings → Reporting time zone). Without it nothing changes: shop data by shop day, ads by Ads-account day. With it, every number is on that zone's days and `shop_day_tz` / `ads_day_tz` say so. Unknown zone = 400. Google spend can only move where the desk saved it by hour (the reporting zone and the store's own zone); otherwise `ads_day_tz` stays the Ads zone with the warning `ads_spend_on_ads_account_day`. Google's own conversions stay on the Ads account's day.

### GET /metrics/v1/report
Quick-reference summary for all stores. Returns one object per store with today's key numbers.

```bash
curl -H "Authorization: Bearer $METRICS_API_TOKEN" \
  "https://moarbrands.com/metrics/v1/report?date=2026-12-03"
```

**Query params**
- `date` — YYYY-MM-DD. Defaults to yesterday in Ads timezone.
- `tz` — optional, as above. The response then carries `tz`.

**Response shape**
```json
{
  "date": "2026-12-03",
  "generated_at": "2026-12-04T...",
  "stores": [
    {
      "store": "adler-house",
      "date": "2026-12-03",
      "currency": "USD",
      "revenue_net": 1234.56,
      "returns": 56.78,
      "google_roas_1d": 2.34,
      "google_roas_3d": 2.56,
      "google_roas_7d": 2.78,
      "google_roas_3d_settled": 2.45,
      "google_roas_7d_settled": 2.67,
      "server_roas_1d": 3.12,
      "server_roas_3d": 3.05,
      "server_roas_7d": 2.98,
      "server_orders": 15,
      "google_conversions": 12,
      "shopify_orders": 18,
      "capture_pct": 83.3,
      "recon": { "status": "ok", "shopify": 18, "tracker": 15, "with_click": 12, "missing": 3 },
      "flags": ["google_provisional"]
    }
  ]
}
```

**Flags**: `google_provisional`, `server_refunds_incomplete`, `low_capture`, `shopify_orders_missing_from_tracker`, `shop_data_unavailable`, `google_unavailable`, `live_uploads_off`.

## Timezone semantics (R67)

Shop timezone and Ads timezone are **separate** and may differ:

| Store | Shop tz | Ads tz |
|---|---|---|
| adler-house | `America/Los_Angeles` | `America/Vancouver` (Google Ads account) |
| adler-bay | `Europe/London` | `America/Vancouver` (Google Ads account) |

- **Shop data** (revenue, refunds, orders) is bucketed by **shop timezone** (Shopify store tz).
- **Ads data** (spend, conversions, ROAS) is bucketed by **ads account timezone** (from Google Ads).
- These are intentionally different; `shop_day_tz` and `ads_day_tz` are both returned in the response.
- Adler Bay: `fx=daily` required; `fx=fixed` returns 400 (no CAD→GBP fallback configured).

**The desk's own pages are different.** Command Center, Attribution, Performance, Pulse, P&L, `/widget` and `/media-buyer` use one reporting clock for every store (`server/lib/reportingDay.js`, default `America/Vancouver`), so spend and sales share a day. `/metrics/v1/:store` and `/report` keep the days above unless you pass `tz`.

## Shop data timing (R67/R70/R71)

- **Source priority per day** (R71):
  1. `metrics_shop_daily` with `schema_v=2` (ShopifyQL data — both final and provisional are preferred over pnl_runs)
  2. `pnl_runs` ok row **only** if its JSON has `onlineReturns` defined (legacy rows without channel-split refunds are skipped)
  3. `metrics_shop_daily` non-v2 cache (older schema without full channel split)
  4. Live Admin API read (real-time, no ShopifyQL lag) — cap 8 per request; written with ON CONFLICT preserving `schema_v=2`
  5. null (`shop_data_unavailable`)
- **Final vs Provisional mode** (R70): A day is `final` when day+1 midnight in shopTz occurred ≥ 60 min ago. Final rows are written with `finalized=1` and never recomputed unless `force=true`.
- **Live mode**: rows written with `shop_provisional=1`, refreshed on each request if `fetched_at` is stale.
- **P&L midnight schedule**: provisional run at +5 min, stable run at +60 min after local midnight.
- **Backfill job** (R70): runs 120 s after boot (once only, gated by `metrics_backfill_state.key='shop_v2'`). Env `METRICS_SHOP_BACKFILL=0` disables; `=force` re-runs.

## Refund accounting (R67/R70/R71)

- `shop.refunds` = **Online Store refunds only** (bucketed by refund `createdAt` in shop timezone). **R71**: includes chargeback amounts (injected as synthetic refunds when `disputesAffect='revenue'`).
- **R105 refund source**: `shop.refunds` and `shop.refund_list` come from Admin API order refunds (money actually refunded), for live and final days alike, bucketed by refund `createdAt` in the shop timezone, **Online Store only**. This includes amount-only refunds (no refunded line items) and Ethoca / chargeback auto-prevention refunds, which ShopifyQL `returns` misses. Amount = `totalRefundedSet`, else the sum of that refund's `SUCCESS` `REFUND` transactions (`PENDING`/`FAILURE`/`ERROR` ignored; a zero refund is skipped). ShopifyQL still supplies gross, discounts, net and orders; `net = gross − refunds` (gross stays after-discount, before refunds). If the refund fetch fails, the day keeps its previous refund value and list (never 0).
- **Re-check**: the scheduler refreshes yesterday and the 2 days before even when the P&L run is stable, and force-refreshes the last 7 days once per local day per store, so refunds created or completed later are picked up. `isDayFinal` now uses the real next local midnight in every timezone, so US days become final the morning after.
- **R105 backfill**: one-time boot job (~120 s after boot) force-refreshes 2026-11-01 → yesterday for every store, then writes marker `metrics_backfill_state.key = 'shop_refunds_r105'` (only if no store errored). Fallback: `POST /api/metrics/shop-backfill { from, to, force: true }`.
- Shop channel (Shop app) refunds are **excluded** from `shop.refunds` and from `shop.net_revenue`.
- `shop.gross` = Online Store gross **after discounts, before refunds** = `online_net + online_returns` (R71 fix: ShopifyQL `gross_sales` is pre-discount; `online_net + returns` is post-discount).
- `shop.online.gross_sales_pre_discount` = raw ShopifyQL `gross_sales` (pre-discount) — stored for auditing.
- `shop.online.discounts` = ShopifyQL discounts (negative number; available in `schema_v=2` rows).
- `shop.net_revenue` = gross − refunds = Online Store net_sales ✓
- `shop.online.*` = Online Store channel sub-object: `{gross_sales, gross_sales_pre_discount, discounts, refunds, net, orders}`.
- `shop.shop_app.*` = Shop channel gross/refunds/net/orders (R70, excluded from online totals).
- `shop.refund_list` = per-refund detail `[{order, refund_created_at, amount, channel, note}]` plus **R71** chargeback entries `{order, amount, type: 'chargeback'|'chargeback_lost'|'chargeback_won', dispute_status, reason}`.
- `shop.fetched_at` = ISO timestamp when this day's data was fetched.
- `shop.source` = data source: `shopifyql_final` | `admin_live` | `pnl_runs` | `metrics_shop_daily`.
- `shop.shop_provisional` = true when this day's shop data is provisional (not settled).
- **Admin API fix (R70)**: gross uses `subtotalPriceSet` (before refunds), includes cancelled orders with outstanding deduction, skips test orders.

## Disputes / chargebacks (R70/R71)

Top-level `disputes` field — **never null** (always present, even on error):

```json
{
  "count": 2,
  "amounts_available": true,
  "amounts_source": "shopify_payments_disputes",
  "amount": 185.99,
  "open_amount": 185.99,
  "lost_amount": 0,
  "won_amount": 0,
  "fees": 30.00,
  "missing_scope": false,
  "list": [
    {
      "dispute_id": "...",
      "order_name": "#AH1284",
      "status": "UNDER_REVIEW",
      "type": "CHARGEBACK",
      "amount": 59.99,
      "currency": "USD",
      "order_total": 59.99,
      "order_currency": "USD",
      "partial": false,
      "fee": 15,
      "initiated_at": "2026-11-01T...",
      "evidence_due_by": "...",
      "finalized_on": null
    }
  ]
}
```

- **R71 new fields**:
  - `amounts_source`: `'shopify_payments_disputes'` when amounts available; `'unavailable'` otherwise.
  - `currency`: dispute currency code from Shopify Payments.
  - `order_total`: order total at time of dispute (from `totalPriceSet.shopMoney`).
  - `order_currency`: currency of the order total.
  - `partial`: `true` when `amount < order_total − 0.005` (partial chargeback).
- **Valid GraphQL fields** (R70 fix, R73 updated): `id, status, type, amount{amount currencyCode}, initiatedAt, evidenceDueBy, finalizedOn, order{id, name, totalPriceSet{shopMoney{amount currencyCode}}}`. `order.id` added in R73 for order refund fetch.
- **Fee estimate**: `cfg.disputeFee` (default 15) per dispute item — `disputeFee` field not available via GraphQL.
- **Scope detection** (R70 fix): `missing_scope: true` only when error code is `ACCESS_DENIED` or message matches `/access denied|read_shopify_payments/i`. Other errors → `warning: 'disputes_query_failed'` (R73: not cached when query failed).
- **Fallback query** (when scope missing): uses `chargeback_status:...` filter on orders. Provides order name and status; `amounts_available: false`, amounts are null.
- **Cache**: successful results cached via `_cache_empty_` marker or per-row. Cache TTL = 5 min. R71: `currency`, `order_total`, `order_currency`. R73: `order_refunded_amount`. **R73 bug fix**: failed queries (`disputes_query_failed`) are NOT cached — next request retries immediately.
- **R73 bug fix**: disputes API now uses `makeGraphqlWithErrors` (returns `{data, errors}`) instead of `makeGraphql` (returns plain `json.data`). The old code destructured `{data, errors}` from plain data, getting `undefined` for both → all disputes were silently dropped. Fixed.
- **`order_refunded_amount`**: each dispute row now caches the order's total refunded amount fetched independently (not range-limited). Used by the revenue-mode chargeback calculator so out-of-range refunds (e.g. Nov 29 refund on a Dec 9 query) correctly block the revenue deduction.
- **Per-day disputes map**: disputes grouped by `initiated_at` day in shopTz. Each `days[i]` has:
  - `disputes: {count, open_amount, lost_amount, fees}` — only when `amounts_available: true`
  - `chargeback_loss_unknown: true` — when disputes exist but `amounts_available: false`
- On error: `{ count: null, amounts_available: false, error: 'disputes_unavailable', list: [] }`.

## Chargeback revenue mode (R71)

Chargebacks default to **revenue mode** (`disputesAffect: 'revenue'` in store config). Profit mode is a legacy opt-in.

### Revenue mode (default)

Pre-computed in `routes.js` before the per-day loop. For each dispute:

1. **Open date** (`initiated_at` day in shopTz): `netSubtract = max(0, amount − already_refunded_for_order)`. Added to `shop.refunds` and `shop.refund_list` as a `chargeback` entry. Already-refunded orders (e.g. #AH1224 refunded $126 before $67.50 dispute) get no revenue impact at open. **R73**: `already_refunded_for_order` = `order_refunded_amount` (fetched independently from Shopify, not range-limited) falling back to range-visible refunds.
2. **Fees**: always hit `profit_est` directly (not revenue) on the open date.
3. **LOST on refunded order**: on `finalizedOn` date, subtract the full dispute amount (minus what was already subtracted at open) as a `chargeback_lost` entry.
4. **WON reversal**: on `finalizedOn` date, reverse the open-date subtraction via a negative `chargeback_won` entry (effectively adds back to revenue).

`chargeback_loss` (display field on day) = `revenue_subtract + fees`. `profit_est_before_disputes` is set when different.

`finalized_on` from Shopify is a YYYY-MM-DD date in the store's timezone (Shopify `Date` scalar) and is used as-is.

### Profit mode (legacy, `disputesAffect: 'profit'`)

Revenue is unchanged. `lost_amount + open_amount + fees` from disputes subtracted from `profit_est` directly.

### `/stores` response (R71)

Each store entry now includes:
```json
{ "shop_backfill": { "done_at": "...", "days_final": 42, "days_provisional": 3 } }
```

## Response honesty (R70)

- **`source_status.shop`** (always present): `{ status: 'ok'|'partial'|'error', missing: [...], provisional_days: [...] }`.
  - `status: error` = one or more requested dates have no shop data.
  - `status: partial` = all requested dates have data, but some are provisional.
  - `status: ok` = all requested dates have final shop data.
- **Lookback gaps** (days before `from` fetched for rollup): go into `source_status.shop_lookback_missing: [dates]` (informational only). Never cause `source_status.shop = error`.
- **`complete`** (R70 fix): `true` when google_ads=ok AND all requested days have FX AND shop=ok AND no disputes error.

## Backfill routes (R70)

Requires admin password (`X-Admin-Password` header).

### POST /api/metrics/shop-backfill

```json
{ "store": "adler-house", "from": "2026-11-01", "to": "2026-12-09", "force": false }
```

All fields optional. Defaults: all stores, `from=2026-11-01`, `to=yesterday`. Responds immediately (async). Pass `{"force": true}` to recompute all days including finalized ones — this fills `shop.online.discounts` and `gross_sales_pre_discount` on rows backfilled before R71.

### GET /api/metrics/shop-backfill

Returns `{ state: [{key, done_at, detail}], stores: [{slug, days_final, days_provisional}] }`.

## Meta spend currency (R78)

`channels.meta_spend` (and `channels.roas.*.meta_server_roas`) is now in the **store currency**. Each `metrics_meta_spend_daily` row keeps the raw Meta account `spend` + `currency` and adds `spend_store`, `store_currency` and `fx_rate`. A row with no FX rate yet counts as 0 and adds the warning `meta_fx_missing` (once). Sync status: `GET /api/metrics/sync-status`; manual sync: `POST /api/metrics/sync`. See `docs/R78_FUNNEL_SETUP.md`.

## Per-day fields

| Field | Meaning |
|---|---|
| `date` | Calendar day in **ads account timezone** (see `ads_day_tz`) |
| `provisional` | true if conversion data is still growing (today = not ended; < 48h = lag) |
| `ads.spend_cad` | Google Ads spend in CAD (account currency) |
| `ads.clicks` | Clicks for the day |
| `purchases.conversions` | PURCHASE-category conversions (Google primary actions) |
| `purchases.value_cad` | Conversion value in CAD (Google converts store currency at upload time) |
| `purchases.by_action` | All conversion actions including secondary; sums match purchases totals |
| `purchases_by_purchase_date` | Conversions attributed to the purchase date (not click date); null if unavailable |
| `server_matched.orders_paid` | Orders in tracking_upload_queue for this day (conversion rows only) |
| `server_matched.orders_with_click` | Orders that had a click ID |
| `server_matched.capture_rate_pct` | % of orders that had a click ID |
| `server_matched.value` | Total conversion value for the day |
| `server_matched.refunded_orders` | Orders refunded (from tracking_refund_log) |
| `server_matched.by_status` | Breakdown by queue status (queued, validated, accepted, etc.) |
| `server.orders` | Server-tracked orders with accepted/uploaded conversions |
| `server.net_value` | Net conversion value (uploaded − adjustments) |
| `server_roas` | Server ROAS = server.net_value / spend_store |
| `shop.gross` | Online Store gross (before returns; Shop channel excluded, cancelled excluded) |
| `shop.refunds` | Online Store refunds on this date (by refund date, not order date; Shop app excluded) |
| `shop.net_revenue` | gross − refunds = ShopifyQL Online Store net_sales |
| `fx.rate` | CAD → store currency for this day |
| `spend_store` | Google spend converted to store currency |
| `mb_fee` | Media buyer fee (10% of spend_store; Adler House only) |
| `cogs_est` | Estimated COGS = net_revenue × cogs_pct |
| `fees_est` | Payment processing fees (actual from true-profit layer when available, else estimate) |
| `payout_fx_fee` | Payout conversion fee = gross × 1.5% (owner-confirmed; on gross not net) |
| `profit_est` | net_revenue − cogs_est − fees_est − spend_store − mb_fee − chargeback_loss |
| `profit_est_before_disputes` | profit_est before chargeback deduction (only set when different) |
| `chargeback_loss` | Display: revenue_subtract + fees (revenue mode) or lost+open+fees (profit mode); only set when > 0 |
| `open_disputes` | true when disputes.count > 0 (only set when true) |
| `roas_google` | purchases.value_cad / ads.spend_cad (both CAD; fx-free) |
| `roas_blended` | shop.net_revenue / spend_store |
| `true_profit` | Exact P&L row from pnl_true_runs when available |

## Top-level fields

| Field | Meaning |
|---|---|
| `timezone` | Ads account timezone (used for GAQL day alignment) |
| `shop_day_tz` | Shopify store timezone (used for shop data bucketing) |
| `ads_day_tz` | Google Ads account timezone (same as `timezone`) |
| `roas_3d` / `roas_7d` | Settled (non-provisional) 3d / 7d ROAS for budget decisions |
| `roas_3d_provisional` / `roas_7d_provisional` | Same windows including provisional days |
| `final_through` | Last date that is no longer provisional |
| `complete` | true if all data sources succeeded |
| `rollups` | d1, d3, d7, range, d3_final, d7_final — sums and ratios over each window |
| `report` | Reed's quick-reference object (same shape as /report per-store entry) |
| `disputes` | Top-level dispute summary (chargebacks; best-effort) |

## Tracking config fields (PUT /api/tracking/config/:slug)

| Field | Type | Meaning |
|---|---|---|
| `hashed_only_fallback` | boolean | Queue click-less orders with email/phone hashes (Enhanced Conversions without click ID) |
| `send_cart_data` | boolean | Include cart_data (Merchant Center items) in conversion payloads |
| `send_customer_type` | boolean | Include customer_type (NEW/RETURNING) in conversion payloads |
| `merchant_id` | string | Google Merchant Center account ID (digits only) |
| `feed_country_code` | string | Merchant feed country (e.g. US, GB) |
| `feed_language_code` | string | Merchant feed language (e.g. en) |
| `merchant_item_id_format` | string | Template for item IDs (e.g. `shopify_{country}_{product_id}_{variant_id}`) |

## Reconciliation

### GET /api/tracking/recon/:slug?days=14
Returns daily reconciliation rows comparing Shopify paid orders vs tracker.

### POST /api/tracking/recon/:slug/run
Triggers a manual recon run for yesterday. Returns the recon result.

## Meta in profit + Command Center (R79)

- Meta spend (store currency, from `metrics_meta_spend_daily`) is now included in `ad_cost_store` and `profit_est`; `mb_fee` stays Google-only.
- New day fields: `meta_spend_store`, `ad_cost_store`, `cogs_source`, `refunds_shopify`, `chargeback_revenue`, `chargeback_fees`, `meta.{spend_store,server_value,server_orders,fx_missing}`. Rollups add `meta_spend_store`, `ad_cost_store`, `meta_server_value`, `meta_server_orders`, `meta_server_roas`. Without Meta spend, existing values are unchanged.
- COGS is still `cogsPct × net revenue`; `buildStoreDays` accepts a `cogsResolver` seam (`{ amount, source }`) for future supplier-invoice COGS.
- `GET /api/command/summary` (admin-gated, `x-admin-password`): all-stores USD rollup + one card per store (totals native/USD, Google/Meta server ROAS Today/3d/7d, channels, funnel, sync). Query: `range=today|yesterday|3d|7d|14d|30d|mtd` or `from`+`to`, `stores=`, `nocache=1`. Cached 20 s.

## Attribution table (R80)

`GET /api/attribution/table` (admin-gated, `x-admin-password`): Channel → Campaign → Ad set / Ad group → Ad with Spend, Clicks, CPC, Sessions, ATC, IC, Purchases, Revenue, CPA, Server ROAS, Platform ROAS. Cached 20 s per query; `nocache=1` bypasses.

Query: `store=all|adler-house|adler-bay` (default `all`, always USD), `range=today|yesterday|3d|7d|14d|30d|mtd` (default `today`) or `from`+`to` (YYYY-MM-DD, ≤ 62 days), `model=last_paid|last_click|first_click` (default `last_paid`), `currency=native|USD` (single store only; a missing FX day falls back to native with warning `usd_fx_missing`; in `all` that store is listed in `stores_excluded`).

Models (columns of `tracking_order_attribution` used for channel / campaign / ad set / ad):

- `last_paid`: `last_paid_channel` + `attr_campaign`, `attr_adset`, `attr_ad`.
- `last_click`: `last_click_channel` + `last_click_campaign/adset/ad` (when `attr_v2 = 1`; legacy rows use `attr_*` only if last-click channel = last-paid channel, else no campaign).
- `first_click`: `first_click_channel` + `first_click_campaign/adset/ad` (when `attr_v2 = 1`; legacy rows fall back to last click and the response warns `first_click_backfill_pending`).

Notes:

- Sessions, ATC and IC are touch metrics from `tracking_funnel_daily` / raw funnel rows by the touch's own channel and UTMs. They do **not** change with the model; Purchases, Revenue, CPA and Server ROAS do.
- Revenue = `max(0, order value − refunds)` per order (order-cohort basis, whatever the refund date). Purchases count every attributed order, even fully refunded ones.
- Today comes only from raw `tracking_touchpoints` / `tracking_funnel_events` (the daily rollup for today is up to 1 h stale and is ignored). Earlier days use the daily rollup.
- Spend / clicks / platform values come from the entity tables; channel rows use campaign-level rows only. Ids from orders/funnel are matched to entity ids per level; unknown ids show as `unmatched`. Google has no ad-level attribution (no UTM), so Google ad rows show spend only.
- Ratios are computed from sums and are `null` when the denominator is missing/zero. CPA is also `null` when spend is 0.
- Backfill: `backfillOrderAttributionV2` runs at boot and fills first/last click columns for old orders from `path_json` + `tracking_touchpoints` (or the stored first/last touch JSON). Known limit: `path_json` keeps only the last 50 touches, so for old orders "first click" is the earliest of those.
- Server ROAS here (attributed revenue ÷ spend) is not the same source as Command Center's Google server ROAS (click-id uploads).
