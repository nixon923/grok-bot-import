# Attribution

Every order gets exactly one `last_click_channel` and one `last_paid_channel`. Google and Meta are never blended.

## Channel classification rules (in order; first match wins)

1. **Click ID**: `gclid`/`gbraid`/`wbraid` → google; `fbclid` → meta; R97: `ttclid` → tiktok, `msclkid` → microsoft, `epik` → pinterest, `ScCid` → snapchat, `rdt_cid` → reddit, `twclid` → x, `li_fat_id` → linkedin
2. **UTM source + medium**: `google`/`adwords`/`youtube` with paid medium → google; `facebook`/`fb`/`instagram`/`ig`/`meta` with paid medium → meta; `tiktok`, `bing`/`microsoft`, `pinterest`, `snapchat`, `reddit`, `twitter`/`x`, `linkedin` with paid medium → that channel; `klaviyo`/`shopify_email`/`omnisend`/`mailchimp`/`postscript`/`attentive` or medium `email`/`sms` → email
3. **UTM source only** (no paid medium): a known platform source → organic (R97; it was direct before)
4. **Referrer host**: search engines (google, bing, etc.) → organic; social (facebook, instagram) → meta (organic)
5. **Shop app / POS / draft orders**: `shop_app` channel (excluded from Google and Meta ROAS)
6. **No signal**: `direct`

## Two models

- **Last click**: the channel of the last touchpoint before the order, regardless of paid status.
- **Last paid click**: within the attribution window (default 7 days, configurable 1–30), the last touchpoint that was a paid click (Google, Meta, TikTok, Microsoft, Pinterest, Snapchat, Reddit, X, LinkedIn). If none, falls back to last click.

## A visit's source is the click that brought it (R97)

The pixel re-sends the stored click (kept 90 days) on every event. A visit only counts as a click visit when the page URL carried the click or the click is under 30 minutes old. Otherwise the visit is classified by its UTMs / referrer. A Klaviyo visit three weeks after a Google click is **email**, not Google. A stored click that was never recorded (for example, consent given later) is recorded once at its own timestamp (`kind = 'click_recovered'`), so last-paid-click still credits it within the window.

## Returning-customer credit

When a customer visits directly but has an earlier paid click (found via identity resolution — shared client_id, customer_id, email_hash, or phone_hash), the `last_paid_channel` is credited to that earlier paid source. The Google upload queue gets the stored gclid with `click_source: identity`.

## Google upload scope

- `any_google_click` (default): any order with a Google click ID is uploaded, regardless of attribution.
- `attributed_only`: only orders where `last_paid_channel = google` are uploaded. Orders attributed to Meta get status `other_channel`.

## Consent

- UK/EU: default `DENIED` (no Meta send, no Google upload without explicit consent).
- US: default `UNSPECIFIED` (sent to both).
- Pixel consent overrides: if the pixel reports `GRANTED` or `DENIED`, that takes precedence.

## Meta CAPI

All paid orders get a Meta CAPI event (not just Meta-attributed ones), because Meta needs the full funnel for optimization. Meta deduplicates by `event_id` = order ID. See `docs/META_CAPI_SETUP.md`.

## UTM templates

IDs are used on purpose. Names change and break joins; the app maps IDs to names from the ad APIs.

### Google Ads

Admin → Account settings → Tracking → **Final URL suffix**. Keep **auto-tagging ON** so the gclid is still captured.

```
utm_source=google&utm_medium=cpc&utm_campaign={campaignid}&utm_id={campaignid}&utm_content={creative}&utm_term={keyword}&gadid={adgroupid}&gnet={network}&gdev={device}
```

### Meta Ads

Set at ad level, under **URL parameters**. Also add it to existing ads — the launcher sets it on new ones automatically.

```
utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_id={{campaign.id}}&utm_content={{ad.id}}&utm_term={{adset.id}}&fb_placement={{placement}}&fb_site={{site_source_name}}
```

### TikTok Ads (R97)

Ad level, URL parameters:

```
utm_source=tiktok&utm_medium=paid&utm_campaign=__CAMPAIGN_ID__&utm_id=__CAMPAIGN_ID__&utm_content=__CID__&utm_term=__AID__
```

### Email / Klaviyo

```
utm_source=klaviyo&utm_medium=email&utm_campaign=<flow-or-campaign>
```

## Which campaign gets the purchase (R113)

The channel comes from the rules above. The campaign is looked for in this order, and left blank when nobody knows it:

1. The visit's own URL: campaign ID first, name second. `gad_campaignid` (added by Google's auto-tagging) counts, so a store with no Final URL suffix still works.
2. The order itself: Shopify's first / last visit and the cart attributes written by the theme snippet (`orderTouches.js`). These join the path only when they add something; the same click is never counted twice.
3. The same click ID seen on another visit.
4. Google's click log (`click_view`, 90 days, Performance Max included): `clickCampaigns.js`. One Composio call covers a whole day of clicks. At most 10 calls in the daily sync and 2 on Refresh, none when nothing is missing. A click Google does not know is tried 3 times.

`attr_match` on the order says which one it was: `url`, `order` or `click_log`. When the table is built, `campaignMap.js` turns names and creative IDs into the platform's campaign and ad group. The page footer shows how many ad purchases were matched.

## Budgets, pause and resume (R113)

The Budget column shows the last synced budget and status, in the ad account's currency (daily sync and Refresh; `ads_entity_settings`). Active campaigns stay listed with zero spend. Tap a budget to change it or to pause / resume.

- Google campaigns: `GOOGLE_ADS_WRITES=1`. Meta campaigns and ad sets: `META_ADS_WRITES=1`. Without the flag the editor says so and changes nothing.
- Limits per change: at most double, at most half, `GOOGLE_ADS_MAX_DAILY_BUDGET` / `META_ADS_MAX_DAILY_BUDGET` (default 1000), 10 minutes between budget changes. Daily budgets only; shared Google budgets are refused.
- The server reads the live value, has the platform validate, writes, then logs to `pnl_change_log` (`server/ads/adControl.js`).
- Meta uses the store's `META_ACCESS_TOKEN` when set, else the Meta Ads login connected in Composio (`server/meta/access.js`). The store also needs its ad account ID saved in Meta Launch. The Conversions API still needs the token.
