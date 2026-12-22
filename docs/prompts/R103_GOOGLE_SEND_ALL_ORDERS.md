# R103 — Send every order to Google Ads by hashed email/phone, including organic, direct, Shop app and Meta

**Model:** Claude Opus. Skip Plan mode. Fresh session.
**Why Opus:** this changes which orders are uploaded to Google Ads and backfills past orders. A mistake can drop sales or double-count.

## Locked rules
- Start only after R102 is on `main`. Run `git checkout main && git pull github main`. Confirm `server/tracking/ingest.js` contains `GOOGLE_CLICK_BASIS`. If it does not, stop and say "R102 is not on main yet".
- Then `git checkout -b r103-google-all-orders`.
- Push only that branch: `git push -u github r103-google-all-orders`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens or passwords. Never touch deploy config, the Dockerfile, Railway or env settings.
- No real network calls in tests. Inject fakes. Never upload real conversions from tests.
- Additive DB changes only. Never drop, rename or wipe tracking tables or rows.
- Stop after pushing and say "pushed".

## Owner request (Dec 21, 2026)
The owner wants as many orders as possible sent to Google Ads, because more purchase data helps Google match buyers to earlier ad clicks and optimize. That includes orders our attribution calls organic, direct, Shop app, email or Meta. Attribution stays separate: do not change how Command Center or Attribution label a channel.

Google's own help for enhanced conversions says advertisers upload all conversions, including organic and other channels. Google credits only the ones it can match to an ad, and the rest are simply not attributed. An upload that Google cannot match is not a failure.

## What the code does after R102
- A Google-click order (gclid, gbraid, wbraid) is queued with full data, whatever the cookie choice.
- An order with no click but with Google evidence (paid Google params, or an earlier stored Google click for the same visitor, customer, email or phone within 90 days) is a hashed-only upload, but only when consent is not denied and a hashed email or phone exists.
- An order with no click and no Google evidence stays `no_click_id` and is never uploaded. See `server/tracking/ingest.js`, the comment "No click and no Google evidence".
- A Shop-app order with no strong Google evidence is skipped entirely. See `googleSkipReason` in `server/tracking/ingest.js` and `onlineStoreSkipReason` in `server/tracking/capture.js`.
- `server/tracking/composio.js` `buildConversionPayload` already supports a hashed-only upload: user identifiers with no click id. Keep the braid rule: braid-only uploads send no identifiers.
- On Adler House, recent `no_click_id` orders already have hashed email or phone stored.

## Changes
1. **Send no-click orders too.** For every store, when an order has no Google click id, queue it as a hashed-only Google upload when we have a hashed email or hashed phone. Do this for organic, direct, Shop app, email, Meta and any other channel. Do not require Google evidence.
2. **Same consent rule as R102.** Ignore the cookie choice for these uploads too. Send hashed email and phone, and mark `ad_user_data` and `ad_personalization` as GRANTED. Keep recording the shopper's actual choice in `consent_decision` and `consent_source`.
3. **Keep Shop-app orders.** Do not skip a Shop-app order just because it has no Google evidence. If it has a click, send the click. If it has no click but has a hashed email or phone, send it hashed-only. Skip it only when it has neither a click nor a hashed identifier, or when it is not a paid order under the existing zero-value rule.
4. **Nothing to match on.** If an order has no click and no hashed email or phone, leave it `no_click_id`. Do not invent identifiers.
5. **Past orders.** On boot, once, queue Google conversion rows from the last 90 days that are `no_click_id` or were skipped as Shop app, when a hashed email or phone can be recovered from the row, the pixel event, or the Shopify order using the existing hash helpers. Idempotent: do not re-queue a row that is already accepted, queued or uploaded. Order id dedupe stays, so a resend must not double count.
6. **Status.** A hashed-only upload that Google accepts is `accepted`, even if Google cannot attribute it to an ad. Do not treat "unknown click" or an unmatched hashed upload as rejected or retrying. If the API returns an error that means the conversion could not be matched, record it as accepted-unmatched or the closest existing non-failure status, and do not retry it forever.
7. **Do not change** attribution labels, Command Center, the Go live toggle, the kill switch, validate-only mode, the 90-day window, order-id dedupe, the Google Count setting, Meta uploads, or the Composio daily sync. Do not change which conversion action is primary.
8. Tracking log and reconciliation should show these orders as sent hashed-only, not as "No Google click" misses, once they are queued or accepted.

## Done when
- A new organic, direct, Shop-app or Meta order with a hashed email or phone is queued for Google with no click id.
- A Google-click order still uploads the click, as R102 does.
- Past Adler House `no_click_id` orders with hashes, such as #AH1496, #AH1498 and #AH1500, are queued once.
- Attribution channel labels are unchanged.
- Meta behaviour is unchanged.
- `TZ=UTC npm test` passes except the known failure "candidate to job fails clearly when Shopify is not connected", and `npm run build` succeeds.
- Branch `r103-google-all-orders` is pushed to `github` only. Stop and say "pushed".
