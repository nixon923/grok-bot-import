# Tracking Architecture — ITP / Safari / Cross-domain

No server-set cookie or app proxy (the app is not a Shopify app proxy host; a moarbrands.com cookie would be third-party and blocked by Safari).

## How Safari ITP (7-day JS cookie cap) is handled

1. **gbraid/wbraid** — Google issues these for iOS/Safari clicks; they survive as URL params
2. **Cart attributes** — theme snippet writes `_gclid`/`_moar_click_ts` via `/cart/update.js`; Shopify stores them server-side (not in a 7-day JS cookie), so they survive ITP
3. **`_gcl_*` cookies** — read at order time by the pixel; if the cookie still exists, it's consent evidence and a click source
4. **client_id / email joins** — pixel events are joined by `client_id` or hashed email to match orders even when the click cookie expired

## Shop Pay / Apple Pay / Google Pay / PayPal express

These checkouts still raise `checkout_started`, `checkout_contact_info_submitted`, and `checkout_completed` events with the same `checkout.token` and `clientId`. The join chain covers them. When `checkout_completed` never fires (PayPal off-site return), the `checkout_started`/`contact_info` row already carries the click.
