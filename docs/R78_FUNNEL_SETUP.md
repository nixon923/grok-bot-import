# R78 funnel data — one-time setup

R78 only adds data. No new screens; R79 / R80 build the dashboards on top.

## What R78 collects

- **Meta spend** per day (hourly sync), converted to the store currency (`metrics_meta_spend_daily.spend_store`).
- **Add to cart** and **initiate checkout** events from the pixel (`tracking_funnel_events`), each with its channel and UTMs.
- **Sessions** are classified as google / meta / email / organic / other / direct (email and organic were all "direct" before).
- **Winning campaign / ad set / ad** on every order (`tracking_order_attribution.attr_campaign / attr_adset / attr_ad`). Old orders are backfilled once.
- **Campaign, ad set and ad spend + platform purchases** per day from Meta and Google (`metrics_meta_entities_daily`, `metrics_google_entities_daily`).
- **Daily funnel rollup** per channel + campaign (`tracking_funnel_daily`). Raw touchpoints and funnel events older than 120 days are deleted after they are rolled up.

## Owner steps (once, after deploy)

1. **Re-paste the pixel in each store.** Shopify admin → Settings → Customer events → the MOAR custom pixel. Replace the code with the current source (`/pixel/moar-pixel.js?shop=<myshopify domain>`, or the snippet on the Tracking page). Save, then Connect. The new code starts with `// R78: adds product_added_to_cart + checkout value`.
2. **Google Ads tracking template, in each account.** Admin → Account settings → Tracking → Tracking template:
   `{lpurl}?utm_source=google&utm_medium=cpc&utm_campaign={campaignid}&utm_content={adgroupid}`
3. **Meta.** Ads made with Meta Launch are already tagged. Ads made by hand in Ads Manager need these URL parameters, or they show as "Meta, campaign unknown":
   `utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_term={{adset.id}}&utm_content={{ad.id}}`
4. **Meta ad account.** Set it in Meta Launch settings for each store (`act_…` or digits). The token comes from `META_ACCESS_TOKEN_<STORE>` or `META_ACCESS_TOKEN`.

## Jobs and switches

- Metrics sync: first run 45 s after boot, then hourly (yesterday + today). The first run per store also backfills the last 30 days of Meta spend + entities once.
- Funnel maintenance: 60 s after boot (reclassify old sessions, backfill order campaigns, roll up 120 days), then hourly rollup and a daily prune after 03:00.
- Turn off with `METRICS_SYNC_CRON=0` and `FUNNEL_MAINTENANCE_CRON=0` (both on by default).
- Manual sync (admin): `POST /api/metrics/sync` with `{ store?, from?, to?, jobs? }` (max 31 days; jobs: `meta_spend`, `meta_entities`, `google_entities`, `funnel_rollup`).
- Status: `GET /api/metrics/sync-status?store=<slug>`.
