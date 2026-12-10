# Tracking Architecture — ITP / Safari / Cross-domain

No server-set cookie or app proxy (the app is not a Shopify app proxy host; a moarbrands.com cookie would be third-party and blocked by Safari).

## How Safari ITP (7-day JS cookie cap) is handled

1. **gbraid/wbraid** — Google issues these for iOS/Safari clicks; they survive as URL params
2. **Cart attributes** — theme snippet writes `_gclid`/`_moar_click_ts` via `/cart/update.js`; Shopify stores them server-side (not in a 7-day JS cookie), so they survive ITP
3. **`_gcl_*` cookies** — read at order time by the pixel; if the cookie still exists, it's consent evidence and a click source
4. **client_id / email joins** — pixel events are joined by `client_id` or hashed email to match orders even when the click cookie expired

## Shop Pay / Apple Pay / Google Pay / PayPal express

These checkouts still raise `checkout_started`, `checkout_contact_info_submitted`, and `checkout_completed` events with the same `checkout.token` and `clientId`. The join chain covers them. When `checkout_completed` never fires (PayPal off-site return), the `checkout_started`/`contact_info` row already carries the click.

## Bidding signals (R57 §5)

When `send_cart_data=1` and a Merchant Center `merchant_id` is configured, conversion payloads include `cart_data` with item-level product IDs, quantities, and unit prices. Product IDs are formatted using `merchant_item_id_format` (e.g. `shopify_{country}_{product_id}_{variant_id}`). Cart data is only sent with gclid conversions (Google requirement). `local_transaction_cost` is computed as the difference between conversion value and sum of item totals (shipping + tax).

When `send_customer_type=1`, conversions include `customer_type` = `NEW` (first order) or `RETURNING` (2+ orders), derived from Shopify `customer.numberOfOrders`.

A safety net catches Google validation errors mentioning `cart_data` or `customer_type` and retries without those optional fields, preventing orders from getting stuck.

## Click-less orders / hashed_only_fallback (R57 §6)

When `hashed_only_fallback=1` on tracking_config, orders without a click ID (gclid/gbraid/wbraid) but with valid user data hashes (email/phone) are queued for upload instead of staying at `no_click_id`. Google Enhanced Conversions can match these using hashed PII alone. This improves capture rate for organic-looking orders where the click cookie expired or was blocked.

The recheck scheduler also promotes existing `no_click_id` rows that have hashes when the fallback is enabled.

## Daily reconciliation (R57 §4)

A daily recon job compares Shopify paid orders against the tracker for each date. It computes capture % (tracker orders / Shopify orders), identifies missing orders, and stores results in `tracking_recon_daily`. A refund sweep syncs the last 30 days of refunds into `tracking_refund_log`.

When capture drops below 90% or orders are missing, a webhook alert is posted. The recon scheduler runs every 15 minutes, checking yesterday once local time passes 07:00, and fills missed days of the last 3 days. Gated by `TRACKING_RECON_ENABLED` env var.

## Server Google ROAS (R57 §2)

Server ROAS is computed from actually-uploaded conversion values divided by ad spend. Unlike Google's reported ROAS (which uses click-date attribution), server ROAS uses the order date. This gives a more accurate same-day picture. The `server` object in daily metrics includes `orders`, `net_value` (uploads minus adjustments), and `server_roas` = net_value / spend_store.

## Multi-channel attribution (R68)

Every order gets one `last_click_channel` and one `last_paid_channel` via `server/tracking/attribution.js`. Channel classification uses click IDs, UTMs, referrer, and identity resolution (see `docs/ATTRIBUTION.md`). The two models:

- **Last click**: channel of the last touchpoint before order
- **Last paid click**: within a configurable window (1–30d, default 7), the last paid touchpoint; falls back to last click

Identity resolution links client_ids, customer_ids, email_hashes and phone_hashes to credit returning customers to their original paid click. Tables: `tracking_touchpoints`, `tracking_identity`, `tracking_order_attribution`.

## Meta Conversions API (R68)

Server-side Purchase events to Meta via `server/tracking/metaCapi.js`. All paid orders are ingested (not just Meta-attributed), deduped by `event_id` = order ID. User data is SHA-256 hashed per Meta normalization. Gated by per-store `tracking_meta_config` (live=0 by default) and global `META_CAPI_DISABLED=1`. See `docs/META_CAPI_SETUP.md`.

## Per-channel metrics (R68)

The metrics feed includes a `channels` key with per-channel order counts, revenue, and ROAS for both attribution models. Google and Meta ROAS are computed separately — never blended. Meta ad spend is fetched from the Insights API and cached in `metrics_meta_spend_daily`.
