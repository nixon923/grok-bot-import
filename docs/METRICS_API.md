# Metrics API

Read-only. Auth: `Authorization: Bearer $METRICS_API_TOKEN`. Token from owner.

## Endpoints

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

### GET /metrics/v1/report
Quick-reference summary for all stores. Returns one object per store with today's key numbers.

```bash
curl -H "Authorization: Bearer $METRICS_API_TOKEN" \
  "https://moarbrands.com/metrics/v1/report?date=2026-12-03"
```

**Query params**
- `date` — YYYY-MM-DD. Defaults to yesterday in Ads timezone.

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

## Shop data timing (R67/R70)

- **Source priority per day** (R70):
  1. `metrics_shop_daily` with `schema_v=2` and `finalized=1` (ShopifyQL settled, immutable)
  2. `metrics_shop_daily` with `schema_v=2` and `shop_provisional=1` and `fetched_at` fresh (< 10 min)
  3. `pnl_runs` ok row **only** if its JSON has `onlineReturns` defined (legacy rows without channel-split refunds are skipped)
  4. Live Admin API read (real-time, no ShopifyQL lag) — cap 8 per request
  5. null (`shop_data_unavailable`)
- **Final vs Provisional mode** (R70): A day is `final` when day+1 midnight in shopTz occurred ≥ 60 min ago. Final rows are written with `finalized=1` and never recomputed unless `force=true`.
- **Live mode**: rows written with `shop_provisional=1`, refreshed on each request if `fetched_at` is stale.
- **P&L midnight schedule**: provisional run at +5 min, stable run at +60 min after local midnight.
- **Backfill job** (R70): runs 120 s after boot (once only, gated by `metrics_backfill_state.key='shop_v2'`). Env `METRICS_SHOP_BACKFILL=0` disables; `=force` re-runs.

## Refund accounting (R67/R70)

- `shop.refunds` = **Online Store refunds only** (bucketed by refund `createdAt` in shop timezone).
- Shop channel (Shop app) refunds are **excluded** from `shop.refunds` and from `shop.net_revenue`.
- `shop.gross` = Online Store gross_sales (before returns, ShopifyQL `gross_sales` column).
- `shop.net_revenue` = gross − refunds = Online Store `net_sales` ✓
- `shop.discounts` = discounts applied (available in `schema_v=2` rows).
- `shop.shop_app.*` = Shop channel gross/refunds/net/orders (R70, excluded from online totals).
- `shop.refund_list` = per-refund detail `[{order, refund_created_at, amount, channel, note}]` (R70, final mode only).
- `shop.source` = data source: `shopifyql_final` | `admin_live` | `pnl_runs` | `metrics_shop_daily`.
- **Admin API fix (R70)**: gross uses `subtotalPriceSet` (before refunds), includes cancelled orders with outstanding deduction, skips test orders.

## Disputes / chargebacks (R70)

Top-level `disputes` field — **never null** (always present, even on error):

```json
{
  "count": 2,
  "amounts_available": true,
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
      "fee": 15,
      "initiated_at": "2026-11-01T...",
      "evidence_due_by": "...",
      "finalized_on": null
    }
  ]
}
```

- **Valid GraphQL fields** (R70 fix): `id, status, type, amount{amount currencyCode}, initiatedAt, evidenceDueBy, finalizedOn, order{name}`. Fields `initiatedAs`, `issuedAt`, `disputeFee` were invalid and have been removed.
- **Fee estimate**: `cfg.disputeFee` (default 15) per dispute item — `disputeFee` field not available via GraphQL.
- **Scope detection** (R70 fix): `missing_scope: true` only when error code is `ACCESS_DENIED` or message matches `/access denied|read_shopify_payments/i`. Other errors → `warning: 'disputes_query_failed'`, fall through to empty list (not `missing_scope`).
- **Fallback query** (when scope missing): uses `chargeback_status:...` filter on orders. Provides order name and status; `amounts_available: false`, amounts are null.
- **Cache** (R70 fix): empty results are cached via `_cache_empty_` marker so repeated requests don't re-query. Cache TTL = 5 min.
- **Per-day disputes map**: disputes are grouped by `initiated_at` day in shopTz. Each `days[i]` has:
  - `disputes: {count, open_amount, lost_amount, fees}` — only when `amounts_available: true`
  - `chargeback_loss_unknown: true` — when disputes exist but `amounts_available: false`
- Disputes are **never** included in `shop.refunds`.
- `profit_est` subtracts `lost_amount + open_amount + fees` from disputes on that day.
- On error: `{ count: null, amounts_available: false, error: 'disputes_unavailable', list: [] }`.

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

All fields optional. Defaults: all stores, `from=2026-11-01`, `to=yesterday`. Responds immediately (async).

### GET /api/metrics/shop-backfill

Returns `{ state: [{key, done_at, detail}], stores: [{slug, days_final, days_provisional}] }`.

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
| `chargeback_loss` | lost_amount + open_amount + fees from disputes (only set when > 0) |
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
