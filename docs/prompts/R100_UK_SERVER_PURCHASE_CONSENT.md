# R100 — Adler Bay (UK) Purchase (Server): stop losing orders to the consent hold, tell "declined" from "not answered", show held orders, clear the enhanced-conversion warnings

**Model:** Claude Opus. Skip Plan mode. Fresh session.
**Why Opus:** this touches consent logic, the pixel, uploads to Google Ads, repair of held orders and the Health tab, and a mistake can either drop sales or upload orders a shopper declined. If Opus usage is gone, use Sonnet and follow this plan closely.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r100-uk-consent`.
- Push only that branch: `git push -u github r100-uk-consent`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens or passwords. Never touch deploy config, the Dockerfile, Railway or env settings.
- No real network calls in tests (no Google Ads, Shopify, Meta). Inject fakes/mocks only. Never upload real conversions.
- **Additive DB changes only** (`CREATE TABLE IF NOT EXISTS`, the existing add-column helper). Never drop, rename or wipe tracking tables or rows.
- Surgical, clean code. Stop after pushing.

### Keep these existing behaviours (locked)
- An order where the shopper **explicitly declined** marketing/cookies is never uploaded to Google or Meta, and no hashed identifiers are stored for it.
- US opt-out of sale / sharing (R97, `saleOfDataAllowed === false`, including Global Privacy Control) stays treated as an explicit decline.
- Adler House (US) upload behaviour must not change, except where this prompt says so.
- Hashed identifiers are only sent with a gclid and only when consent is granted. Name and address are never sent (R88).
- Go live toggle, kill switch, validate-only mode, 90-day click window, order id dedupe, and the Count setting in Google Ads are unchanged.
- Urban Parker stays validate-only unless the owner changes it.

---

## Owner request (Dec 21, 2026)
> why acceptance rate so low? first is UK, second is US.
> in the past 7 days UK did not get fed a single order. I need it for optimization. give claude to fix. The warnings are also for UK, whereas our main Adler House didn't get those.
> I need it to work 100%, as it's used for optimization.

Owner's screenshots (Google Ads, Dec 1–21):
- **UK:** "Purchase (Server)" (Import from clicks) shows **Needs attention**, Primary, Count Every, **5.00** conversions / 457.17. "Google Shopping App Purchase (1)" shows 13.33 / 3,123.72. Its details page: last recorded conversion **Dec 16, 2026 at 5:00 AM**, with three enhanced-conversion warnings: "Improve performance with Tag user-provided data — The Google tag is firing, but is not capturing user-provided data"; "No user-provided data matches — imported user-provided data (eg, email addresses) has no matches to web events"; "Importing limited user-provided data — only importing events that have both user-provided data and a click ID (such as GCLID)".
- **US:** "Purchase (Server)" Active, Secondary, Count One, 45.96 / 4,970.82; "Shopify Purchase" 59.90; "Purchase (wetracked.io)" Primary 66.88. No such warnings reported.

---

## Diagnosis (verified Dec 21, 2026 on production at `359ad11`; re-check after pulling)
- **Nothing failed.** Adler Bay is enabled and live, kill switch off, webhooks registered, Google Ads customer and conversion action (7924482888) set. 0 queued, 0 retrying, 0 rejected, no errors. Google recorded every upload we sent: 5.00 matches our 5 accepted Adler Bay uploads.
- **Our own consent rule held the orders.** Adler Bay orders Dec 14–21 PT: 10 orders, all with a Google click id. 2 accepted (#ABAY2583, #ABAY2586). 8 held as `no_consent` (#ABAY2584, 2585, 2587, 2588, 2589, 2590, 2591, 2592). Every order after Dec 16 was held, so Google recorded nothing after Dec 16. Adler House in the same window: 27 orders, 21 accepted, 0 held for consent. All-time Adler Bay: 28 orders, 5 accepted, 17 held for consent, 6 with no click id (Nov 28–Dec 2, before capture).
- **Rule:** `server/tracking/ingest.js` ~118–124: a UK/EEA order with a click id gets `no_consent` when `consent.consent_basis === 'none'`. `resolveConsent` in `server/tracking/capture.js` ~370–405 returns DENIED / basis `none` for UK when there is no consent evidence.
- **Unanswered banner looks like a decline.** The pixel (`server/tracking/pixel.js` ~256–275) reads Shopify `init.customerPrivacy.marketingAllowed`. In the UK that is `false` until the shopper clicks Accept, so a shopper who ignored the banner is stored as DENIED. Held rows also have their customer data cleared.
- **Consent needs both marketing and analytics** (`pixel.js` ~271: granted only when `marketing === '1' && analytics === '1'`). A shopper who accepts marketing but not analytics is not counted as granted.
- `docs/TRACKING_CONSENT.md` describes `upload_without_consent` (default 0) as allowing gclid-only uploads with `ad_user_data=DENIED` for UK rows lacking evidence. The column exists (`schema.js` ~186) and can be saved (`routes.js` ~433), but **nothing reads it**.
- Possible bugs to check: a later pixel event can overwrite an earlier consent value, even GRANTED (`pixel.js` ~926). The re-check can move a held order back to queued when it finds a click, without checking consent (`recheck.js` ~122–133).
- Adler Bay pixel match is low: only 1 of 3 measured orders matched a pixel event, vs 8 of 9 for Adler House. Both stores run the older theme snippet (pre-R97), which still captures gclid/gbraid/wbraid.
- Enhanced-conversion warnings: our uploads send hashed email/phone only with a gclid and granted consent; UK held orders carry no customer data, so almost no UK upload had user-provided data. Adler House also has a "Wetracked.io Google Tracking" custom pixel; Adler Bay doesn't. Exact cause on Google's side not verified.

---

## Part A — Record the real consent choice
- Pixel: also read Shopify's visitor consent choices (e.g. `customerPrivacy` / the `visitorConsentCollected` event, which reports `marketing`, `analytics`, `preferences`, `sale_of_data` as `yes` / `no` / empty). Store a consent decision per order/checkout: **granted**, **declined** (shopper chose no), or **unanswered** (banner never answered). Keep `marketingAllowed` as a fallback, but never map "false because unanswered" to declined when the choice data says unanswered.
- Marketing consent granted counts as granted even if analytics is declined.
- A later pixel event must never downgrade a GRANTED consent to unanswered; an explicit decline later does win.
- Theme snippet / cart attributes: if the snippet can read the consent choice, pass it through cart attributes as a fallback for orders the pixel misses. Keep it backward compatible with the snippet already pasted.
- Additive columns for the consent decision and its source.

## Part B — Upload rule for UK/EEA (owner wants every order Google can use)
Per-store setting, shown on the Tracking page as **"UK orders without a cookie answer"**, with two choices:
1. **Hold** (current behaviour).
2. **Send click only** (new default for UK/EEA stores): upload the order with its click id (gclid/gbraid/wbraid), value, currency, time and order id, with consent signals `ad_user_data = DENIED` and `ad_personalization = DENIED`, and **no hashed identifiers**.
- Explicitly declined orders: never uploaded, in either mode.
- Granted consent: unchanged, click id plus hashed identifiers allowed.
- Make the existing `upload_without_consent` flag actually drive this (or replace it cleanly with the new setting, migrating its value), and update `docs/TRACKING_CONSENT.md`.
- Orders with no click id follow the existing hashed-only rules and still need granted consent.

## Part C — Fix held orders already stored
- Repair tool (reuse R89 repair UI): for Adler Bay `no_consent` rows from the last 90 days that have a click id, re-evaluate with the new rule. Queue the ones that were unanswered or granted, in "send click only" mode where unanswered. Leave explicit declines held.
- Old rows where declined and unanswered cannot be told apart: treat them as **unanswered** only if the stored data shows no explicit decline; show the count in a dry-run preview before anything is queued. Do not upload automatically on deploy; the repair runs from the UI (dry run, then confirm). Google dedupes by order id, so a re-send cannot double count.
- Fix the re-check so it never moves a held order to queued without applying the consent rule.

## Part D — Make held orders visible
- Health tab per store: counts of uploaded, held (declined), held (unanswered), no click id, rejected, with the order list and reason.
- Alert on the Tracking page and Health tab when a live store has orders with click ids but has sent nothing to Google for 48 hours.
- Log endpoint shows the consent decision and hold reason (no raw customer data).

## Part E — Enhanced-conversion warnings (UK)
- For granted-consent orders, always include the hashed email and, when present, hashed phone, normalized per Google's rules (lowercase, trim, Gmail dot rules, E.164 phone).
- Investigate why Adler Bay pixel events match so few orders and fix capture if it is our bug.
- List in the summary anything the owner must change in Google Ads or Shopify (for example turning on user-provided data in the Google tag / Google & YouTube app for the UK account). Do not change Google Ads settings.

## Part F — Pixel match and snippet
- Keep compatibility with the snippet and pixel already pasted. If a re-paste is required for Part A, say exactly which stores and which file, and make the server work correctly with the old pasted versions in the meantime (old pixel = cannot tell unanswered from declined; in "send click only" mode treat that as unanswered unless an explicit decline is recorded).

## Tests (add `test/r100-uk-consent.test.js`, mocks only)
1. UK order, click id, banner unanswered → "send click only" mode queues it with DENIED consent signals and no hashed identifiers; "hold" mode keeps `no_consent`.
2. UK order, explicit decline → never queued in either mode, no hashes stored.
3. UK order, marketing granted (analytics declined) → queued as granted, hashes allowed with gclid.
4. US opt-out of sale / GPC → still never uploaded.
5. Adler House behaviour unchanged for normal orders.
6. Later unanswered pixel event does not downgrade GRANTED.
7. Re-check never queues a held explicit decline.
8. Repair dry run classifies held rows and queues nothing; confirm queues only eligible rows.
9. Health counts and the 48-hour "sent nothing" alert.
10. `upload_without_consent` / new setting is read by the upload path.
11. Existing tests still pass.

## Done-when checklist
- [ ] Consent is stored as granted, declined or unanswered, not just allowed/denied.
- [ ] UK orders with a click id and an unanswered banner are sent click-only by default; explicit declines are never sent.
- [ ] Repair can re-send eligible held Adler Bay orders from the last 90 days after a dry-run preview.
- [ ] Health tab shows held orders by reason, and alerts when a live store sends nothing for 48 hours.
- [ ] Granted-consent uploads carry hashed email/phone correctly.
- [ ] `TZ=UTC npm test`: no new failures (known env-dependent tests: "candidate to job fails clearly when Shopify is not connected", go-live blocked without token, and the R85 setup test when `META_ACCESS_TOKEN` is set). `npm run build` succeeds. Restore any `tmp/*.png` dirtied by tests (`git checkout -- tmp/`).
- [ ] Commit on `r100-uk-consent`, `git push -u github r100-uk-consent`, stop and reply with a short summary ending in **"pushed"**. Never merge, never touch `main`, `.env` or deploy.
