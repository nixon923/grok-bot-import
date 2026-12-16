# R88 — Server tracking: Google purchases stuck since R84 (address_info rejected, gbraid blocked by one-per-click)

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r88-tracking-upload-fixes`.
- Push only that branch: `git push -u github r88-tracking-upload-fixes`. Never push or merge to `main`.
- Never open `.env`. Never print secrets or tokens. Never touch deploy config or Railway.
- No real Google Ads, Composio or Shopify calls. Tests use mocks only. Never upload a conversion, run the queue against production, or call the repair endpoint.
- Tracking rules (do not break): upload only orders with a Google click ID (gclid/gbraid/wbraid) or recorded Google evidence; never upload organic/direct orders. Exactly one click field per upload. Consent DENIED never sends user identifiers. Shop-app orders stay skipped unless they carry Google evidence. Validate-only first; live upload only when `live=1` and kill switch off. Meta CAPI untouched. Snippet/pixel capture untouched.
- Surgical changes. Additive DB changes only. Stop after pushing.

## Goal
Since R84 went live (Dec 14, 17:14 PT) **zero** Google purchases reached Google Ads from any store. Capture is fine (every paid-likely order has its click ID); the uploads fail. Fix the two upload bugs, recover the stuck rows automatically, and make the daily reconciliation flag upload misses.

## Production evidence (Dec 16, from the tracking log, Railway logs and Google Ads)
- Adler House, orders since R84: 9 Shopify orders. 7 paid Google orders captured a gclid (#AH1476–#AH1482), all **retrying**. #AH1475 = organic Google visit, no evidence (correctly not sent). #AH1483 = Shop app, no evidence (correctly skipped).
- Adler Bay, orders since R84: 3. #ABAY2586 gclid **retrying**. #ABAY2584 (gbraid) and #ABAY2585 (gclid) are `no_consent` (UK store, consent denied) — leave consent behaviour unchanged.
- Urban Parker: snippet and pixel present, webhooks registered, 0 orders, Go live off. Nothing to fix in code.
- Google Ads "Purchase (Server)" by conversion date: Adler House Dec 15 = 0 (WeTracked 7, Shopify Purchase 6). Last server conversion: Dec 14.
- Older gbraid rows re-queued by repair (#AH1425, #AH1430, #AH1440, #AH1446) are now **rejected**; #AH1464, #AH1469, #AH1472 (gbraid) still **retrying**.

## Findings on main 1cc2629 (verify, then fix)

### A. Every gclid upload is rejected by Google because of `address_info` (main bug)
- R84 added `address_info` (hashed first/last name, country, postal code) to `user_identifiers` in `buildConversionPayload` (`server/tracking/composio.js` ~155-166).
- Google answers every one: `partial_failure in validate: The provided user identifiers are not supported. Use only hashed email or phone number and try again., at conversions[0].user_identifiers[1|2]`. Seen on all 7 Adler House gclid orders and on #ABAY2586.
- The safety net does not catch it: `ADDRESS_FIELD_RE` (`server/tracking/queue.js` ~94) matches `address_info|hashed_first_name|...`, not this message. So `stripOptionalFields` returns null, the row goes `retrying`, retries the same payload, and will end `rejected` after MAX_RETRIES.
- Hashed-only uploads (no click ID) send the same identifiers, so they fail the same way.

### B. gbraid/wbraid uploads are refused: "Purchase (Server)" counts ONE_PER_CLICK
- Google: `Conversion actions that use one-per-click counting can't be used with gbraid or wbraid parameters.` All three stores' "Purchase (Server)" actions are `UPLOAD_CLICKS`, `ONE_PER_CLICK` (Adler House 7928684871, Adler Bay 7924482888, Urban Parker 7946574621).
- Our create call hard-codes it: `buildMutateConversionActionArgs` (`server/tracking/composio.js` ~265-289) sets `counting_type: 'ONE_PER_CLICK'`, and the guard (~25) only allows that shape.
- The R84 hashed-only fallback never runs for this error: `CONFIG_ERROR_RE` (`queue.js` ~111) matches `conversion[_ ]?action`, which appears in this message, so `canFallbackToHashedOnly` returns false.

### C. Reconciliation says "ok" while uploads fail
- `server/tracking/recon.js` ~226: `status` is `warn` only when orders are missing from the tracker or paid-likely capture < 90%. Adler House Dec 15 shows `status: ok` with `missed: 7` (all retrying).
- `uploaded` counts pending statuses (`PENDING_STATUSES`), so `uploaded: 7` while `accepted: 0`.

## Fix

### 1. Stop sending address_info
- In `buildConversionPayload`, never add `address_info`. Send only `hashed_email` and/or `hashed_phone_number` (consent allowing), for gclid and hashed-only uploads. Keep the hash data stored; just don't send the address block.
- Keep `send_address_info` config harmless (ignored) — no migration needed.
- Belt and braces: add to `ADDRESS_FIELD_RE` the phrases `user identifiers are not supported`, `only hashed email or phone`, `USER_IDENTIFIER`. If Google ever returns that, strip and retry at once instead of backing off.

### 2. Make gbraid/wbraid uploads accepted
- New conversion actions: create "Purchase (Server)" with `counting_type: 'MANY_PER_CLICK'` (update the guard's allowed shape to match, and keep every other restriction: exact name, UPLOAD_CLICKS, PURCHASE, ENABLED, secondary).
- Existing actions: add a startup recovery (runs once per boot, per store, idempotent) that finds queue rows with status `retrying` or `rejected`, `event_type='conversion'`, not accepted, whose error contains `one-per-click` **or** `user identifiers are not supported`, and resets them to `queued`, `retries=0`, `next_retry_at=''`. Accepted rows are never touched. Rows older than 90 days since the click stay expired. Log one line per store: `[tracking] recovery <slug>: requeued=<n>`.
- Fallback for braids: when Google returns the one-per-click braid error, and the row has a hashed email or phone, consent not DENIED, and Google evidence, convert it once to a hashed-only upload (existing `convertToHashedOnly`). Remove this error from the `CONFIG_ERROR_RE` block (match only real config errors such as conversion action not found / not enabled). Hashed-only sends no braid, so the one-per-click action accepts it.
- If a braid row has no identifiers, keep it rejected with the real Google message.
- Do not change any Google Ads conversion action from code. (Tony decides whether to switch existing actions to "Every" counting in the Google Ads UI.)

### 3. Reconciliation tells the truth
- `status` = `warn` when `missed > 0` (any Google-evidence order not accepted), in addition to the current rules.
- Keep `uploaded` meaning "accepted or still pending" only if the UI labels it that way; otherwise show `accepted` as the uploaded count. Check `src/tracking/TrackingPage.jsx` and label clearly: Captured / Sent to Google / Missed.

## Tests (add `test/r88-tracking-upload-fixes.test.js`)
- gclid payload and hashed-only payload never contain `address_info`, even when all address hashes are present.
- Mock validate returning "The provided user identifiers are not supported. Use only hashed email or phone number" → address stripped and retried in the same pass (not left retrying).
- New conversion action args use `MANY_PER_CLICK`; guard rejects any other shape.
- gbraid row + one-per-click error + email hash → converted once to hashed-only, payload has no gbraid/wbraid and no address_info. Without identifiers → rejected with Google's message.
- Startup recovery requeues retrying/rejected rows with those two errors, leaves accepted rows and unrelated rejections untouched, and is idempotent on a second run.
- Recon: a day with captured orders all retrying → `status: warn`.
- Run `TZ=UTC npm test` and `npm run build`. If `META_ACCESS_TOKEN` is set in the shell, rerun with `env -u META_ACCESS_TOKEN`. Ignore only the known pre-existing failures: "candidate to job fails clearly when Shopify is not connected", "go live blocked without token even with test", and the R85 setup test that fails when META_ACCESS_TOKEN is set. Restore any `tmp/*.png` changed by tests; do not commit them or `dist`.

## Done when
- [ ] No upload sends `address_info`; gclid and hashed-only uploads validate.
- [ ] New "Purchase (Server)" actions are MANY_PER_CLICK.
- [ ] gbraid/wbraid rows refused for one-per-click fall back once to hashed-only when identifiers exist.
- [ ] On boot, stuck rows from these two errors are requeued once; accepted rows untouched.
- [ ] Recon shows `warn` when Google-evidence orders were not sent.
- [ ] Consent, Shop-app, organic and Meta behaviour unchanged.
- [ ] Tests (minus known failures) and build pass.
- [ ] Committed, pushed to `github r88-tracking-upload-fixes`. STOP and reply "pushed". Do not merge or deploy.
