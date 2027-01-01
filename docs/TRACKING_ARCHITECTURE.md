# Tracking Architecture — ITP / Safari / Cross-domain

No server-set cookie or app proxy (the app is not a Shopify app proxy host; a moarbrands.com cookie would be third-party and blocked by Safari). R84 checked again: there is still no app proxy, so no server-set cookie was added. Persistence relies on first-party storage written on the store's own domain (theme snippet + Customer Events pixel), cart attributes, and the server-side click store below.

## How Safari ITP (7-day JS cookie cap) is handled

1. **gbraid/wbraid** — Google issues these for iOS/Safari clicks; they survive as URL params
2. **Cart attributes** — theme snippet writes `_gclid`/`_moar_click_ts` via `/cart/update.js`; Shopify stores them server-side (not in a 7-day JS cookie), so they survive ITP
3. **`_gcl_*` cookies** — read at order time by the pixel; if the cookie still exists, it's consent evidence and a click source
4. **client_id / email joins** — pixel events are joined by `client_id` or hashed email to match orders even when the click cookie expired

## Shop Pay / Apple Pay / Google Pay / PayPal express

These checkouts still raise `checkout_started`, `checkout_contact_info_submitted`, and `checkout_completed` events with the same `checkout.token` and `clientId`. The join chain covers them. When `checkout_completed` never fires (PayPal off-site return), the `checkout_started`/`contact_info` row already carries the click.

## Bidding signals (R57 §5)

When `send_cart_data=1` and a Merchant Center `merchant_id` is configured, conversion payloads include `cart_data` with item-level product IDs, quantities, and unit prices. Product IDs are formatted using `merchant_item_id_format` (e.g. `shopify_{country}_{product_id}_{variant_id}`). Cart data is only sent with gclid conversions (Google requirement). `local_transaction_cost` is computed as the difference between conversion value and sum of item totals (shipping + tax).

R114: when the tracking config has no Merchant Center ID, the Labelizer's `label_settings.merchant_id` for the same store is used, and an empty feed country falls back to the store's market (`UK` → `GB`), so Adler Bay items go as `shopify_GB_…`. The tracking summary shows `merchant_source` (`tracking` / `labelizer`).

When `send_customer_type=1`, conversions include `customer_type` = `NEW` (first order) or `RETURNING` (2+ orders), derived from Shopify `customer.numberOfOrders`.

A safety net catches Google validation errors mentioning `cart_data` or `customer_type` and retries without those optional fields, preventing orders from getting stuck.

## Click-less orders / hashed-only uploads (R57 §6, changed in R84)

R84: a click-less order is uploaded hashed-only (email/phone, identifiers only, no click field) **only when there is Google evidence**. Orders with no click ID and no Google evidence are never uploaded, even if `hashed_only_fallback=1`.

Google evidence (`server/tracking/googleEvidence.js`, recorded as `evidence:<kind>` in `capture_sources`):

- `click_id` — any gclid/gbraid/wbraid on the order, journey, landing site or cart attributes
- `utm_google_paid` — `utm_source=google` with `utm_medium=cpc|paid|shopping`
- `gad_source` — present on the landing URL / cart attribute
- `stored_click` — an earlier Google click within 90 days for the same visitor id, client id, customer id, email hash or phone hash (the click itself is then uploaded)
- `google_referrer` — weak: a bare google.* referrer with nothing else. Counts only when the per-store `allow_google_referrer_evidence` toggle is on (default off; Config tab → "Count Google referrer").

Consent rules are unchanged: DENIED → no identifiers (UK/EEA with no consent evidence stay `no_consent`).

## Upload queue retries and braid fallback (R84)

- Exactly one click field per conversion (`gclid` OR `gbraid` OR `wbraid`); braids never carry `user_identifiers` or `cart_data`.
- Every partial-failure branch stores Google's real `partial_failure_error` text (400 chars) in `error`.
- Partial-failure `retrying` is capped at `MAX_RETRIES` (5) like thrown errors. After the cap — or when Google permanently rejects a gbraid/wbraid (invalid/expired) — the row is converted **once** to a hashed-only enhanced conversion (click fields cleared, same `order_id`, `fallback_done=1`) if email/phone hashes exist and consent allows; otherwise it is `rejected` with the real error. Account/config errors (PERMISSION_DENIED, conversion action not found…) never fall back.
- Every final failure logs `[tracking] failed <slug>/<order_id>: <reason>`.
- gclid and hashed-only uploads include hashed email + phone, plus `address_info` (hashed first/last name, country code, postal code) when complete. If Google rejects address fields, validation is retried without them (same safety net as `cart_data`).

## Shop-app orders (R84)

Shop-app orders are skipped (`excluded_app:shop`) unless they carry a Google click ID (`_gclid`/`_gbraid`/`_wbraid`, plain keys, journey, landing site), Google paid params, or a stored Google click (DB evidence). POS and draft orders stay excluded. Meta CAPI and attribution keep the old rule.

## Triple Whale-style persistence (R84)

1. **Theme snippet** (`docs/theme/moar-click-capture.liquid`) — on every page view reads `gclid`/`gbraid`/`wbraid` from the URL and `_gcl_*` cookies, keeps the newest click for 90 days in a first-party cookie **and** localStorage (`moar_click`, `type:id:ts`), creates a stable visitor id (`moar_vid`), and writes cart attributes `_gclid`/`_gbraid`/`_wbraid`, `_moar_click_ts`, `_moar_vid`, `_gad_source` and UTMs. A new cart after an order gets the stored click again.
2. **Customer Events pixel** — reads `moar_vid` (cookie → localStorage → new id) and sends `visitor_id` on every post.
3. **Server store** — `visitor_id` is saved on `tracking_pixel_events`, `tracking_touchpoints` and `tracking_identity` (additive columns). Click touches are keyed by client id and visitor id, and linked to customer id / email hash / phone hash through `tracking_identity`.
4. **Recovery** — an order with no click ID looks up the latest Google click for its visitor / customer / email / phone within **90 days** before the order (`findStoredGoogleClick`). The attribution window (default 7 days) is not used for click recovery.

**Re-paste step (Tony, once per store):** Shopify admin → Online Store → Themes → ⋯ → Edit code → Snippets → `moar-click-capture` → replace everything with the current `docs/theme/moar-click-capture.liquid` (also shown on the Tracking page) → Save. Then Settings → Customer events → MOAR pixel → replace with the current pixel code from the Tracking page → Save → Connect.

## One-time repair (R84)

`POST /api/tracking/repair/:slug` with `{ "days": 90, "dry_run": true }` (dry run is the default) lists, per order, the planned action: `requeue` (stuck `retrying`/`rejected`/`no_click_id`/… row re-evaluated with the R84 rules, retries reset), `queue`/`add` (order missing from the queue, e.g. Shop-app orders), `unchanged`, or `untouched` (accepted / already pending). Accepted rows are never touched; one row per order (unique index), and Google `DUPLICATE_ORDER_ID` counts as accepted. Send `"dry_run": false` to apply. Run it after deploy; the queue then validates (and uploads only when live=1 and the kill switch is off).

## Daily reconciliation (R57 §4)

A daily recon job compares Shopify paid orders against the tracker for each date. R84 adds, per day: orders with Google evidence, uploaded, accepted and missed, with a reason for each missed order (`gbraid_retrying`, `shop_app_skipped`, `not_in_tracker`, `no_click_id`, `no_consent`, `no_evidence`, `rejected: <google error>`, `not_live`, `pending`). The Tracking page Recon tab shows the last 14 days; "Run check now" re-checks all 14. It computes capture % (tracker orders / Shopify orders), identifies missing orders, and stores results in `tracking_recon_daily`. A refund sweep syncs the last 30 days of refunds into `tracking_refund_log`.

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

## R97: coverage, health and survey

- **More ad platforms.** The pixel and the theme snippet keep the latest TikTok / Microsoft / Pinterest / Snap / Reddit / X / LinkedIn click id for 90 days (`moar_aux`, cart attribute `_moar_aux` = `type:id:ts`). It is stored on its own (`aux_click_*` on `tracking_pixel_events`) and never replaces the Google or Meta click, so Google uploads are unchanged. These clicks are attribution only: no conversions are sent to those platforms yet.
- **Fresh-click touchpoints.** See `docs/ATTRIBUTION.md`. This fixes Google being credited for later email, TikTok or organic visits.
- **US opt-out of sale (GPC).** The pixel reads `customerPrivacy.saleOfDataAllowed`. When it is `false` (Shopify sets this for Global Privacy Control in states that require it), consent becomes DENIED: no Google upload, no Meta CAPI, no funnel forwarding. Stored as `consent_sale_of_data`.
- **Health tab** (`GET /api/tracking/diagnostics/:slug?days=7`, `server/tracking/diagnostics.js`): attributed share (everything but direct), source mix, how each order was matched (click ID, UTM, referrer, returning customer, no signal), theme snippet and pixel coverage per order (`signals_json` on `tracking_order_attribution`), declined cookies, GPC opt-outs, Shopify capture from the daily recon, and Meta-reported vs server-credited purchases. Alerts: snippet < 80%, pixel < 80%, no source > 30%, capture < 95%, Meta over-reports by 40%+.
- **Meta-reported purchases.** The Meta spend sync also stores Insights `omni_purchase` count and value (`reported_purchases`, `reported_value`, `reported_value_store` on `metrics_meta_spend_daily`).
- **Post-purchase survey** (`server/tracking/survey.js`). Off by default. One-tap "How did you hear about us?" page at `/survey/:slug/:orderId/:sig`. The link is signed per order with HMAC-SHA256 of `<slug>:<order id>`. The Shopify email template signs it itself with Liquid's `hmac_sha256` filter. Answers go to `tracking_survey_responses`. The Health tab shows the answer mix, how many direct / organic orders the survey explained, and how often it agrees with tracking. Admin: `GET/PUT /api/tracking/survey/:slug`, `GET /api/tracking/survey/:slug/link?order_id=`.

### Owner steps (once per store)

1. Re-paste the theme snippet (`moar-click-capture`) and the Customer Events pixel from the Tracking page, then click Connect. Old versions keep working; they just miss the new click ids and GPC.
2. Tracking → Health → Post-purchase survey → **On**, copy the Liquid, then paste it into Shopify → Settings → Notifications → Order confirmation. Place a test order and open the link. Shopify's "Send test notification" uses a fake order, so its link opens as "not valid".
3. Add the TikTok UTM template (Attribution tab) to TikTok ads if you run them.

## Cost: Composio calls and batching (R108)

Composio's free plan allows about **10,000 calls a month** across every feature (tracking, Google Ads reports, Merchant Center, P&L sync). Every call is now counted in `composio_call_log` (month × source) by `server/composioMeter.js`, hooked into the MCP transport (`mcpCall`) and both REST clients. Budget: `COMPOSIO_MONTHLY_BUDGET` (default 10000). The Tracking summary card, `GET /api/tracking/summary` and the MCP tool `tracking_summary` show used / limit / projected and calls by source.

Google uploads (`server/tracking/queue.js`):

- **One call per batch**, up to 200 conversions (Google allows 2,000). Refund adjustments are batched the same way.
- **Live mode skips the separate validate call.** `partial_failure: true` already checks each conversion; before R108 every order cost two calls (validate + live).
- Google's per-row errors are mapped back to each order by index (`partialFailureByIndex`): duplicate → accepted, unmatched email-only → accepted, too recent → retry with backoff, invalid → rejected / one-time braid → hashed-only fallback. A refused cart or address field re-sends only the affected rows without it (one extra call). An error that cannot be placed on a row falls back to one call per row (Google dedupes by order id, so a re-send never double counts).
- **Accepted needs proof.** Google sends one filled result per accepted conversion and an empty one for a refused row. A row with no result and no error, or in a batch where some error names no row, is sent again alone and never marked accepted on a guess (`no_confirmation`).
- **Rejected at once:** errors that waiting cannot fix (`UNPARSEABLE_GCLID`, `EXPIRED_EVENT`, `INVALID_CUSTOMER_FOR_CLICK`, `NO_CONVERSION_ACTION_FOUND`, … see `PERMANENT_UPLOAD_RE`) show as Rejected with Google's message. A dead gclid still gets its one hashed-only try; a consent, policy or setup refusal never does.
- **Re-send is safe:** `ORDER_ID_ALREADY_IN_USE` / `CLICK_CONVERSION_ALREADY_EXISTS` mean Google already has the order → accepted (`duplicate`). Re-send failed rows from Tracking → Orders not sent to Google (Dry run, then Re-send).
- **"Accepted here, not in Google Ads"?** Google books a sale on the day of the ad **click**, not the order. Look at the click day (the upload log shows it), or add the column "Conversions (by conv. time)". Google's own upload log (`offline_conversion_upload_client_summary`) can also run a day behind.
- **Batch wait** (scheduler only): a store's queue is sent when the oldest waiting order is 3 hours old (`TRACKING_BATCH_WAIT_MIN`, minutes) or 25 orders are waiting, or a retry is due. Near 90% of the monthly budget the wait becomes 12 hours. "Run queue now" sends at once. Three hours also avoids most `TOO_RECENT_CLICK` answers.

Rough monthly Composio use for tracking: about 8 batches a day per store (≈ 250 / store / month), down from 2 calls per order.

Storage: raw `tracking_pixel_events` rows older than 120 days are pruned with the funnel data (hourly maintenance job); orders already copied what they need onto `tracking_upload_queue`, and click recovery looks back 90 days. New indexes cover the pixel join by cart / phone, the prune by date and the queue by store + status.
