# Tracking Consent Policy (UK/EEA)

R108: this page describes what the code sends **today** (R102 / R103 / R108). The older R100 rules ("click only, no identifiers" for UK orders with no cookie answer) are no longer what Google receives.

Tony turned the Shopify cookie banner off, and the MOAR Customer Events pixel is set to "not required" for permissions. So most UK orders have **no cookie answer**. The goal is maximum signal for Google (bidding) and Meta, with accurate attribution.

## What is recorded per order

`consent_decision` + `consent_source` on `tracking_pixel_events` and `tracking_upload_queue`:

| Decision | Meaning |
| --- | --- |
| `granted` | Shopper allowed marketing (banner, Shopify `_tracking_consent`, init, `_moar_consent` cart attribute, gcl cookie) |
| `declined` | Shopper said no, or opted out of sale / sharing (US, Global Privacy Control) |
| `unanswered` | No answer (the normal case with the banner off) |

This is stored for reporting. It does not change what Google gets (below).

## Google (R102 / R103)

Every paid order goes to Google, whatever the cookie choice:

| Order | Sent |
| --- | --- |
| Google click id (gclid) | click id, value, currency, order id, time, hashed email + phone, consent `GRANTED`, new / returning, cart items (needs `merchant_id` + `send_cart_data`) |
| gbraid / wbraid (iPhone) | click id, value, currency, order id, time (Google's API refuses identifiers and cart data on braids) |
| No Google click (Meta, Shop app, organic, email, direct) | hashed email + phone, consent `GRANTED`: an enhanced conversion. Google credits what it can match to someone who saw or clicked an ad, which is how sales from other channels feed Google's learning |
| No click and no email / phone | nothing (`no_click_id`); there is nothing to match |

POS, draft and $0 orders are skipped. `unanswered_consent_mode` (`click_only` / `hold`) is kept for the settings API but no longer limits Google-click orders.

Google answers "could not match" for some email-only uploads. That is stored as `accepted` with `error = accepted_unmatched` and never retried.

## Meta (R108)

`tracking_meta_config.unanswered_mode`:

| Mode | UK/EEA order with no cookie answer |
| --- | --- |
| `send` (default, empty = send) | sent to Meta CAPI like any other order |
| `hold` | `no_consent`, the pre-R108 rule |

Always kept back from Meta, in every mode: an explicit decline and a US opt-out of sale / sharing (GPC). Add-to-cart / checkout forwarding follows the same rule. Set it with `PUT /api/tracking/meta-config/:slug` `{ "unanswered_mode": "hold" }`.

## Legal note

UK PECR / UK GDPR expect consent before marketing cookies and before sharing hashed customer data with ad platforms. Turning the banner off and sending every order as `GRANTED` is a business decision that Tony made. The code records each shopper's real choice (`consent_decision`) so the rules can be tightened per store without losing history: Meta `unanswered_mode = hold`, Google `unanswered_consent_mode = hold`.

## Health

The Tracking page summary card (`GET /api/tracking/summary/:slug`) shows per store: orders, % sent to Google, % matched to a Google click, % sent to Meta, why anything was not sent, and what to fix. The Health tab keeps the per-order list.
