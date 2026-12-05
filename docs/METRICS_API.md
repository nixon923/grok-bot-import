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
| `server_matched.orders_paid` | Orders in tracking_upload_queue for this day |
| `server_matched.capture_rate_pct` | % of orders that had a click ID |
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
