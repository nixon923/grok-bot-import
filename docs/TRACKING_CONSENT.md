# Tracking Consent Policy (UK/EEA)

Conservative and compliant. Default: do not upload without evidence.

## Consent evidence for a row

1. **pixel_marketing** — pixel reported `marketingAllowed === true`
2. **gcl_cookie** — pixel saw a `_gcl_aw`, `_gcl_gb`, or `_gcl_dc` cookie (Google's tag only writes these when `ad_storage` consent is granted)
3. **market_default** — non-EEA markets (US): `UNSPECIFIED` allowed, Google treats as granted

## Rules

- UK/EU + `consent_basis = none` (including pixel `UNSPECIFIED`) → **DENIED** → status `no_consent`, not uploaded
- `GRANTED` → upload with click ID; `consent.ad_user_data = GRANTED`; hashed identifiers allowed (gclid only)
- Explicit `DENIED` → never uploaded (`no_consent`), no hashed identifiers stored (`user_data_hash_json = {}`)

## Config flag: `upload_without_consent`

Default **0** (off). When on: allows gclid-only uploads with `ad_user_data=DENIED` for UK rows lacking evidence. **Off — decide with your lawyer and Google consent mode documentation.**

## `no_consent` rows

Kept in the DB with the click ID intact. If a later pixel event within the `recheck_until` window (72h) provides consent evidence, the row is promoted to `queued`.

## US: opt-out of sale / sharing (R97)

When Shopify reports `saleOfDataAllowed === false` (the visitor opted out, including through Global Privacy Control where state law requires it), the pixel sends `ad_user_data = DENIED`. The order is then treated like an explicit deny: no Google upload, no hashed identifiers, no Meta CAPI event, no funnel forwarding.
