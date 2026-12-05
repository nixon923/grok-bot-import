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

## Per-day fields

| Field | Meaning |
|---|---|
| `date` | Calendar day in Ads account timezone (America/Vancouver) |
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
| `shop.gross` | Online Store net sales (column C rule: Shop channel excluded, cancelled excluded) |
| `shop.refunds` | Refunds processed on this date (by refund date, not order date) |
| `shop.net_revenue` | gross − refunds |
| `fx.rate` | CAD → store currency for this day |
| `spend_store` | Google spend converted to store currency |
| `mb_fee` | Media buyer fee (10% of spend_store; Adler House only) |
| `cogs_est` | Estimated COGS = net_revenue × cogs_pct |
| `fees_est` | Payment processing fees (actual from true-profit layer when available, else estimate) |
| `payout_fx_fee` | Payout conversion fee = gross × 1.5% (owner-confirmed; on gross not net) |
| `profit_est` | net_revenue − cogs_est − fees_est − spend_store − mb_fee |
| `roas_google` | purchases.value_cad / ads.spend_cad (both CAD; fx-free) |
| `roas_blended` | shop.net_revenue / spend_store |
| `true_profit` | Exact P&L row from pnl_true_runs when available |

## Top-level fields

| Field | Meaning |
|---|---|
| `roas_3d` / `roas_7d` | Settled (non-provisional) 3d / 7d ROAS for budget decisions |
| `roas_3d_provisional` / `roas_7d_provisional` | Same windows including provisional days |
| `final_through` | Last date that is no longer provisional |
| `complete` | true if all data sources succeeded |
| `rollups` | d1, d3, d7, range, d3_final, d7_final — sums and ratios over each window |
| `report` | Reed's quick-reference object (same shape as /report per-store entry) |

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
