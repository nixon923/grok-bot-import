# Meta Conversions API (CAPI) Setup

Server-side Purchase events sent to Meta via the Conversions API for better match quality and attribution.

## Owner checklist

1. **Shopify Facebook & Instagram app**: set data sharing level. Turn down or off browser-side Purchase events so they don't double-fire. After setup, check that Purchase shows "Deduplicated" in Events Manager.

2. **Events Manager → Dataset (Pixel) ID**: copy the numeric ID and paste it into Tracking → Meta CAPI → Dataset ID in the dashboard.

3. **Access token**: Tony adds `META_ACCESS_TOKEN_ADLER_HOUSE` and/or `META_ACCESS_TOKEN_ADLER_BAY` as env vars in Railway. The token needs `ads_management` (for CAPI sends) and `ads_read` (for spend pulls). Never stored in the DB.

4. **Test event code**: in Events Manager → Test Events, copy the test code and paste it in the dashboard. Click **Send test event** and confirm it appears in Events Manager's test panel.

5. **Go live**: once the test event shows up correctly, click **Go live** in the dashboard. This can be turned off at any time.

6. **Kill switch**: set env `META_CAPI_DISABLED=1` to stop all Meta sends globally (mirrors the Google kill switch).

## How it works

- Every `orders/paid` webhook and backfill order is ingested into `tracking_meta_events` with status `queued`.
- The queue runner (every 15 min, or manual) sends one event per request to `POST /{dataset_id}/events`.
- Events are deduplicated by `event_id` = the Shopify order ID (numeric). If the Shopify browser pixel also fires a Purchase, Meta deduplicates them.
- User data is SHA-256 hashed per Meta's normalization rules (lowercase, trim, country-code phone, etc.). Raw PII never leaves the server.
- Consent: UK/EU orders default to denied (no send). US orders default to unspecified (sent). Pixel consent overrides.
- With `test_event_code` set, events include the test code and get status `test_sent`. Without it and `live=1`, events get status `sent`.
- With defaults (no dataset, no token, live=0), zero Meta API calls are made.

## Content IDs format

`content_ids` in the Purchase event use the same format as the Google Merchant Center feed:
```
shopify_{feedLabel}_{productId}_{variantId}
```
where `feedLabel` comes from the store's label_settings (default `GB`, lowercased).

## Docs

- [Meta CAPI overview](https://developers.facebook.com/docs/marketing-api/conversions-api/)
- [Event parameters](https://developers.facebook.com/docs/marketing-api/conversions-api/parameters/)
- [Server event deduplication](https://developers.facebook.com/docs/marketing-api/conversions-api/deduplicate-pixel-and-server-events)
- [Test events](https://developers.facebook.com/docs/marketing-api/conversions-api/using-the-api#testevents)
