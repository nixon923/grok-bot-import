# Tracking Consent Policy (UK/EEA)

R100: we store the shopper's real cookie choice and send every order Google is allowed to use.

## The consent choice (per order)

`consent_decision` on `tracking_pixel_events` and `tracking_upload_queue`, with `consent_source`:

| Decision | Meaning | Sources |
| --- | --- | --- |
| `granted` | Marketing allowed (analytics is **not** needed) | `consent_event` (shopper clicked Accept), `consent_cookie` (Shopify `_tracking_consent`), `init` (Shopify says marketing allowed), `cart_attr` (theme snippet), `legacy_pixel` (old pixel: marketing = 1 or GRANTED) |
| `declined` | Shopper chose no, or opted out of sale / sharing (US, Global Privacy Control) | `consent_event`, `consent_cookie`, `sale_of_data`, `cart_attr` |
| `unanswered` | Cookie banner never answered | `consent_cookie`, `cart_attr`, `legacy_pixel` |

- A later pixel event never downgrades `granted` (or a GRANTED ad signal) to unanswered. An explicit decline later does win; a later accept wins over an earlier decline.
- Old pixels and rows from before R100 cannot tell declined from unanswered. They count as **unanswered unless an explicit decline is recorded** (pixel decision, `_moar_consent` = no, or opt-out of sale).
- The gcl cookie rule stays: a `_gcl_aw` / `_gcl_gb` / `_gcl_dc` cookie means Google's tag had ad storage, so it counts as granted when there is no explicit choice.

## Upload rules

| Choice | Google upload |
| --- | --- |
| `declined` (any market) | **Never** uploaded (`no_consent`), no hashed identifiers stored (`user_data_hash_json = {}`). Not sent to Meta. |
| `granted` | Click id plus hashed email / phone (gclid only), `ad_user_data = GRANTED`. Unchanged. |
| UK/EEA `unanswered`, setting **Send click only** (default) | Click id (gclid / gbraid / wbraid), value, currency, time and order id, with `ad_user_data = DENIED`, `ad_personalization = DENIED`. **No hashed identifiers**, no cart data, no customer type. Row has `consent_basis = click_only`. |
| UK/EEA `unanswered`, setting **Hold** | Held (`no_consent`), as before R100. |
| No click id | Hashed-only rules unchanged: needs Google evidence, identifiers and consent that is not DENIED. |

US (non-EEA) orders without a choice keep the old rule (market default, Google treats UNSPECIFIED as granted).

Meta CAPI is unchanged: UK/EEA orders without granted consent are not sent to Meta.

## Setting: "UK orders without a cookie answer"

Per store, on the Tracking page (`tracking_config.unanswered_consent_mode`: `click_only` | `hold`; empty = `click_only`).

The old `upload_without_consent` flag was never read. It now maps onto this setting: the API writes both, and sending `upload_without_consent: 1 / 0` sets `click_only` / `hold`. Its old default (0) was never acted on, so existing stores start on the new default, **Send click only**.

## `no_consent` rows

Kept in the DB with the click id intact. The re-check (every 15 min, 72h window) re-applies these rules with the latest pixel data: a decline is never queued; an unanswered row is queued click-only only when the store is on Send click only; a later accept queues it with identifiers from the pixel.

**Fix held orders** (Reconciliation tab, `POST /api/tracking/consent-repair/:slug`) re-evaluates held rows with a click id from the last 90 days. Dry run first (nothing written), then confirm. Declines stay held; clicks older than 90 days stay held. Google dedupes by order id, so a re-send cannot double count. Nothing runs on deploy.

## Health

The Health tab shows uploaded / held (declined) / held (not answered) / no click id / rejected per store with the order list. A live store with Google-click orders that sent nothing to Google for 48 hours shows an alert on the Tracking page and the Health tab.

## US: opt-out of sale / sharing (R97)

When Shopify reports `saleOfDataAllowed === false` (the visitor opted out, including through Global Privacy Control where state law requires it), the order is an explicit decline: no Google upload, no hashed identifiers, no Meta CAPI event, no funnel forwarding.
