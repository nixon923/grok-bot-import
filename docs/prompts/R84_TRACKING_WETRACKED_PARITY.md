# R84 — Server tracking → WeTracked / Triple Whale parity (Google purchases)

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: `git checkout main && git pull`, then `git checkout -b r84-tracking-parity`.
- Never touch `main`, `.env`, deploy config or Railway. Never open `.env`. Never print secrets.
- Do NOT change the WeTracked (`Purchase (wetracked.io)`) or `Shopify Purchase` conversion actions. Only our `Purchase (Server)` action (UPLOAD_CLICKS) is used.
- Respect existing `enabled`, `live` (Go live), `kill_switch` and test mode (validate_only). Nothing new may upload live when live=0 or kill_switch=1.
- Never credit a plainly organic/direct visit as a Google ad click. Hashed-only uploads need Google evidence (see §3).
- Consent rules stay: DENIED → no identifiers; UK/EEA consent checks unchanged.
- Surgical changes. Keep Meta CAPI, attribution dashboard and recon working.

## Audit findings (Adler House, Dec 7–13 2026)
WeTracked 32 vs our Server 26 Google purchase conversions (click date). Missed orders:
- **gbraid-only (iPhone/Safari):** #AH1430, #AH1440, #AH1446, #AH1464, #AH1469, #AH1472. Order attributes hold a valid 34-char `_gbraid`.
- **Shop-app orders with a gclid:** #AH1453, #AH1470. Logs: `[tracking] skipped adler-house/<id>: excluded_app:shop`.
- **Google referrer, no click ID:** #AH1454.

## Root cause of gbraid "retrying" (diagnosed in code)
1. `server/tracking/queue.js` `processQueueRow`: when the **validate_only** call returns `partial_failure_error` classified `retrying` (~line 123), and when the **live** upload does the same (~line 204), the row is set `retrying` with **no MAX_RETRIES check**. Only the thrown-error paths check `retries > MAX_RETRIES`. So a braid upload that Google keeps failing partial-failure stays `retrying` forever.
2. Those two branches store a generic error (`partial_failure transient in validate` / `... in live upload`) and **throw away Google's real message**, so the Tracking log cannot show why.
3. There is **no fallback**: `buildConversionPayload` (`server/tracking/composio.js` ~127) sends `gbraid`/`wbraid` correctly and, correctly, no `user_identifiers` for braids — but if the braid upload fails there is no second attempt as a hashed-identifier enhanced conversion.
Also check: `captureFromOrder` calls `pickBestClick(..., { validateLength: false })`, so a malformed braid can be queued. Keep length validation on for uploads.

## Steps

### 1. Fix gbraid/wbraid uploads (`server/tracking/queue.js`, `server/tracking/composio.js`)
- Exactly one click field per conversion: `gclid` OR `gbraid` OR `wbraid`. Never combine. No `user_identifiers`, `cart_data` with braids (keep current rule).
- Store the real `partial_failure_error` text (trimmed to 400 chars) in `error` for every partial-failure branch.
- Apply MAX_RETRIES to the partial-failure `retrying` branches too. After the cap: if hashed identifiers exist and Google evidence exists → convert the row to a hashed-only enhanced conversion (clear click fields, keep order_id) and queue it once; otherwise mark `rejected` with the real Google error.
- If Google rejects a braid upload with a permanent error (invalid/expired braid), do the same hashed-only fallback once (flag column e.g. `fallback_done` so it never loops).
- Log each final failure: `[tracking] failed <slug>/<order_id>: <reason>`.

### 2. Shop-app orders (`server/tracking/capture.js` `onlineStoreSkipReason`, used by `webhooks.js` and `backfill.js`)
- If app/channel is `shop` AND the order has a gclid/gbraid/wbraid (attributes `_gclid`/`_gbraid`/`_wbraid`, plain keys, journey, landing site) or Google evidence (§3), do NOT skip. Otherwise keep skipping.
- POS and draft orders stay excluded.

### 3. Enhanced conversions on every upload + evidence-gated hashed-only
- Every upload (gclid and hashed-only) includes hashed email + phone when present and consent allows. Include hashed first/last name, country, postal code as `address_info` only if the API accepts it; if Google rejects those fields, retry without them (same pattern as the existing cart_data safety net). `buildUserDataHashes` already computes name/country/zip.
- New helper `googleEvidence(db, store, order, pixelRow)` returns evidence or null:
  - order/journey/landing has `utm_source=google` + `utm_medium=cpc|paid|shopping`, or `gad_source`, or any gclid/gbraid/wbraid;
  - OR an earlier stored Google click for the same client_id / customer_id / email hash / phone hash within 90 days (`tracking_touchpoints`, `tracking_identity`, `tracking_pixel_events`);
  - A bare `google.com` referrer with no click ID and no stored earlier Google click is **weak**: count it as evidence only if the new per-store column `tracking_config.allow_google_referrer_evidence` = 1 (default 0; Tony decides per store). Record which evidence was used in `capture_sources`.
- Orders with no click ID but Google evidence → upload hashed-only (identifiers only, no click field). Orders with no click ID and no Google evidence are never uploaded hashed-only, even if `hashed_only_fallback` is on.

### 4. Triple Whale-style persistence (`server/tracking/pixel.js`, `docs/theme/moar-click-capture.liquid`, `server/tracking/attribution.js`, `webhooks.js`, `recheck.js`)
- Pixel + theme snippet: on every page view read `gclid`, `gbraid`, `wbraid` from the landing URL; store them with timestamp in a first-party cookie AND localStorage (`moar_click`, 90 days), plus a stable visitor id (`moar_vid`). Keep writing cart attributes.
- Server store: save click touches keyed by visitor id and, once known, by customer id / email hash / phone hash (extend `tracking_identity` / `tracking_touchpoints`; additive columns/tables only).
- Order with no click ID: look up the latest Google click for that visitor/customer/email/phone within **90 days** (today identity recovery in `webhooks.js` ~R68 D1 only promotes `no_click_id` rows and attribution window defaults to 7 days — use 90 days for click recovery).
- Server-set cookie: `docs/TRACKING_ARCHITECTURE.md` says there is no Shopify app proxy, so a moarbrands.com cookie is third-party. Do NOT add one unless an app proxy already exists; rely on cart attributes + server store. Note this in the docs.
- Update the theme snippet file in `docs/theme/` and document the re-paste step for the user.

### 5. One-time re-send / backfill (`server/tracking/backfill.js`, `routes.js`)
- `ingestBackfillOrder` returns `already_in_queue` for any existing row, so stuck `retrying`/`rejected`/`no_click_id` rows are never repaired. Add a repair mode: for existing rows not `accepted`, re-evaluate click ID / evidence with the new rules and re-queue (reset retries). Never touch `accepted` rows.
- Add `POST /api/tracking/repair/:slug` (admin, same auth as other tracking routes) with `{ days: 90, dry_run: true|false }` returning per-order planned action. Dry run by default.
- Targets: Adler House #AH1430, #AH1440, #AH1446, #AH1453, #AH1454, #AH1464, #AH1469, #AH1470, #AH1472, plus Adler Bay orders in the last 90 days that are gbraid/wbraid stuck, Shop-app with click ID, or no-click with Google evidence.
- Dedupe by `order_id` (existing unique index + Google `DUPLICATE_ORDER_ID` treated as accepted). Do not run the repair yourself; Tony runs it after deploy.

### 6. Daily reconciliation on the Tracking page (`server/tracking/recon.js`, `routes.js` `/tracking/recon/:slug`, `src/tracking/TrackingPage.jsx`)
- Per day (store/ads timezone): Shopify orders | with Google evidence | uploaded | accepted | missed, and for each missed order: order name + reason (`gbraid_retrying`, `shop_app_skipped`, `no_click_id`, `no_evidence`, `rejected: <google error>`, `not_live`).
- Extend `RECON_ORDER_QUERY` with the fields needed for click IDs/evidence (customAttributes, customerJourneySummary). Compact table, last 14 days.

## Tests (add `test/r84-tracking-parity.test.js`)
- gbraid-only order → payload has `gbraid`, no `gclid`, no `user_identifiers`.
- Partial-failure `retrying` on validate and live stops after MAX_RETRIES; real Google error saved; falls back once to hashed-only when identifiers + evidence exist; otherwise `rejected`.
- Shop-app order with gclid → queued; Shop-app order without evidence → skipped; POS → skipped.
- gclid upload includes hashed email/phone.
- No click ID + earlier Google click by same email within 90 days → uploaded with that click or hashed-only; 91 days → not uploaded.
- No click ID + direct/organic, no stored Google click → not uploaded.
- Returning visitor: click stored by visitor id, later order without click → recovered.
- Repair: stuck retrying row re-queued; accepted row untouched; running twice does not duplicate.
- live=0 → validate only; kill_switch=1 → nothing processed.
- Recon returns per-day counts and miss reasons.
- Run full suite (`npm test`) + `npm run build`. Ignore only pre-existing failures: "candidate to job fails clearly when Shopify is not connected", "go live blocked without token even with test". Restore any `tmp/*.png` tests modify; do not commit them.

## Done when
All steps implemented, tests + build pass, recon visible on the Tracking page. Commit, `git push -u origin r84-tracking-parity` (also push the branch to `github` if configured), then STOP and reply "pushed". Do not merge, deploy, or run the repair.
