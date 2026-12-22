# R102 — Send every Google-click order to Google Ads with as much data as possible, including past missed orders

**Model:** Claude Opus. Skip Plan mode. Fresh session.
**Why Opus:** this changes which orders are uploaded to Google Ads and repairs past held orders. A mistake can drop sales or double-count. If Opus usage is gone, use Sonnet and follow this plan closely.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r102-google-full-send`.
- Push only that branch: `git push -u github r102-google-full-send`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens or passwords. Never touch deploy config, the Dockerfile, Railway or env settings.
- No real network calls in tests (no Google Ads, Shopify, Meta). Inject fakes/mocks only. Never upload real conversions from tests.
- Additive DB changes only. Never drop, rename or wipe tracking tables or rows.
- Stop after pushing and say "pushed".

## Owner request (Dec 21, 2026)
The owner is turning the cookie banner off. They want our software to send as much data as possible to Google, no matter the cookie choice, and to send the past missed orders too.

## What the code does now (main `c76e2b9`, R100)
- `server/tracking/ingest.js`: an order with a Google click id is **not** uploaded when the shopper explicitly declined (`status = no_consent`). A UK/EEA order with a click and no cookie answer is uploaded **click-only**: click id, value, currency, time, order id, with `ad_user_data` and `ad_personalization` DENIED, and no hashed email/phone, cart or new-customer flag.
- Held rows had `user_data_hash_json` cleared to `{}`.
- `server/tracking/composio.js` `buildConversionPayload`: hashed email/phone are attached only when `consent_ad_user_data !== 'DENIED'`, and only for a gclid or a hashed-only upload. Braid-only (gbraid/wbraid) never sends identifiers, because Google ignores them there. Keep that braid rule. Name and address are never sent.
- `server/tracking/consentRepair.js`: "Fix held orders" re-queues held `no_consent` rows with a click id from the last 90 days. Declines stay held. Unanswered rows are queued click-only. It does not run on deploy.
- Dry run on Adler Bay, Dec 21: 17 held orders, all unanswered, 0 declined, all had a click id.
- Meta CAPI consent rules are separate. **Do not change Meta.**

## Changes
1. **Google uploads ignore the cookie choice.** For every store, if the order has a Google click id (gclid, gbraid or wbraid), queue it for Google. Do this for granted, unanswered and declined, and for US opt-out / GPC. Do not hold any Google-click order as `no_consent`.
2. **Send the full data.** Stop click-only stripping. For gclid orders, attach hashed email and hashed phone when we have them, and keep cart data and the new-customer flag when we have them. Send `ad_user_data` and `ad_personalization` as GRANTED so Google can use those identifiers. Braid-only uploads still send the click, value, currency, time and order id, with no identifiers.
3. **Recover identifiers that were cleared.** If a held row's hashes are empty, fill hashed email/phone from the matching pixel event (`tracking_pixel_events.hashed_email` / `hashed_phone`) when present. If still missing, and the order can be read from Shopify the same way normal ingest does, hash the order email/phone with the existing helpers. If neither exists, still send the click and value.
4. **Past missed orders.** On boot, once, queue every Google `no_consent` conversion row that has a click id and whose click (or order) is within 90 days, for every store, using the full-data rules above. Make it idempotent so later boots do not re-queue rows already accepted, queued or uploaded. Google dedupes by order id, so a re-send must not double count. Also make the existing "Fix held orders" repair use these same rules, including declines, and send full data. Keep its dry run.
5. **Still do not invent orders.** An order with no Google click id and no Google evidence stays `no_click_id`. Do not turn on hashed-only uploads for orders that have no Google click, unless that store already has hashed-only fallback on.
6. **Do not change** the Go live toggle, kill switch, validate-only mode, 90-day click window, order-id dedupe, Google Count setting, Meta uploads, Command Center, Attribution, or the Composio daily sync.
7. Health and the Tracking log should stop counting these orders as held for cookie consent once they are queued or accepted. Show them as sent, or as queued.

## Done when
- A new order with a Google click is queued for Google whether the shopper accepted, ignored or declined the banner.
- A gclid order includes hashed email/phone when available.
- The past Adler Bay held orders with a click id from the last 90 days are queued once, with full data when identifiers can be recovered.
- Meta behaviour is unchanged.
- `TZ=UTC npm test` passes except the known failure "candidate to job fails clearly when Shopify is not connected", and `npm run build` succeeds.
- Branch `r102-google-full-send` is pushed to `github` only. Stop and say "pushed".
