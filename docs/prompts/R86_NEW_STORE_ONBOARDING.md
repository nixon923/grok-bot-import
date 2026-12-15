# R86 — Add a new store once, get every feature

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: \`git checkout main && git pull github main\`, then \`git checkout -b r86-new-store-onboarding\`.
- Push only that branch: \`git push -u github r86-new-store-onboarding\`. Never push or merge to \`main\`.
- Never open \`.env\`. Never print secrets or tokens. Never touch deploy config or Railway.
- No writes to Composio, Google Ads, Meta or Shopify from this task (no conversion actions, no webhooks, no product pushes).
- Additive DB changes only. Adler House and Adler Bay must behave exactly as today. Do not change R84/R85 tracking behaviour.
- A store with no Google Ads Composio mapping must be **blocked** for Google Ads reads and uploads. It must never fall back to the Adler House login.
- Stop after pushing.

## Goal
Adding a store (e.g. Urban Parker \`urban-parker\`, Ava Greene \`ava-greene\`, DE) is one flow: enter store details → connect Shopify → pick the Composio Google Ads account → a per-store Setup checklist shows green/red per feature with what is missing. Every feature the Adlers have then works for that store.

Known: Composio Google Ads connection \`googleads_eared-hull\` (active) reaches customer \`4865513156\` — for Urban Parker. Existing: \`googleads_coft-refall\` = Adler House (5957841942), \`googleads_chest-damped\` = Adler Bay (5563750550).

## Findings on main 0ff5616 (verify, then fix)

**Composio mapping**
- \`server/ads/composioMcp.js\`: \`STORE_GOOGLEADS_COMPOSIO_DEFAULTS\` hardcoded per Adler (lines 21–24). \`composioGoogleAdsAccount\` (36) and \`defaultComposioGoogleAdsAccount\` (26) fall back to \`googleads_coft-refall\` (Adler House) for any other store. \`strictComposioGoogleAdsAccount\` (49) is R85 tracking-only.
- \`server/ads/composio.js\` line 18 and \`composioMcp.js\` line 382 (ads read path) use the non-strict function → new stores read through the Adler House login.
- \`server/tracking/composio.js\` line 88 (REST upload path) calls \`composioGoogleAdsAccount\` without the slug → env/Adler House fallback.
- \`server/ads/routes.js\` line 93 \`POST /ads/detect-accounts/:store\` uses \`defaultComposioGoogleAdsAccount\`.
- \`server/ads/schema.js\` lines 88–102 seed Adler accounts/logins (keep as migration source).
- \`src/ads/AdsSetup.jsx\` lines 113–116: Composio account dropdown is hardcoded to the two Adler accounts.
- \`src/tracking/SetupCard.jsx\` line 141: Composio account is a free-text input.

**P&L / metrics**
- \`server/pnl/config.js\`: static \`PNL_STORES\` (2 Adlers); \`getStoreConfig\` throws for others. Used by \`pnl/run.js\`, \`pnl/schedule.js\`, \`pnl/routes.js\` (\`/pnl/stores\`), \`pnl/true/index.js\`, \`metrics/routes.js\`, \`metrics/sources.js\`, \`metrics/commandSummary.js\`.
- \`server/metrics/shopDay.js\` (14, 223, 302, 344, 394), \`metrics/attributionTable.js\` (49, 374, 407), \`metrics/channels.js\` (21) iterate \`PNL_STORES\`.
- \`src/PnlPanel.jsx\` lines 80–81: hardcoded options.

**Importer / store rules**
- \`server/importv2/schema.js\` \`seedStoreRules\` seeds only the Adlers. \`createStore\` (\`server/db.js\`) creates no \`store_rules\` row → new store gets US defaults (\`Size\`/\`Color\`), and \`PATCH /v2/store-rules/:slug\` returns 404 when missing.
- \`server/importv2/shopifyCollections.js\` line 126: GMC collection only for \`adler-house\` (keep; make it a store rule if trivial).
- \`server/app.js\` lines 533, 1240, 1299, 1312: default \`store\` = \`adler-house\`.
- \`server/db.js\` seeds the two Adler stores and prompts (keep).

**Ads / Meta / labelizer / other UI**
- \`server/ads/routes.js\` lines 132, 151, 179, 195, 207: default \`adler-house\`.
- \`src/ads/AdsPage.jsx\` lines 14, 46, 239, 286; \`src/ads/AdsSetup.jsx\` line 4: hardcoded Adler lists/labels.
- \`server/meta/routes.js\` \`getToken\`: \`META_ACCESS_TOKEN_<SLUG>\`, else global \`META_ACCESS_TOKEN\` for every store.
- \`src/meta/MetaLaunchPage.jsx\` lines 4–6, 238: hardcoded stores, names, countries.
- \`server/labelizer/schema.js\` seeds \`label_settings\` only for \`adler-bay\`; \`labelizer/routes.js\` has ~23 \`store = 'adler-bay'\` defaults and returns "Store not found in label_settings" otherwise. \`src/labels/LabelsPage.jsx\` line 4 \`STORE = 'adler-bay'\`.
- \`src/lookup/LookupPage.jsx\` lines 4–5, 57–58 (admin URLs by slug); \`src/FindsPage.jsx\` line 10; \`src/SpyPage.jsx\` line 47.
- \`src/tracking/TrackingPage.jsx\` lines 71, 84: default \`adler-house\` (fine as default if present).
- Customer support already supports new stores (\`cs_stores\`, \`available_stores\`) — only include in the checklist.
- Locale: \`server/markets.js\` MARKETS has US/CA/UK/DE with language + currency; \`defaultBrand\` handles UK/DE. \`server/importv2/locale.js\` supports \`de\`.

## Steps

### 1. Per-store Composio mapping (\`server/ads/*\`, \`server/tracking/*\`)
- Single source: \`ads_accounts.composio_googleads_account\` per store. Migration: if empty for \`adler-house\`/\`adler-bay\`, fill from today's hardcoded defaults (same values, no behaviour change). Then stop using slug defaults at runtime.
- Replace fallbacks with one resolver \`googleAdsAccountForStore(db, slug)\` → saved value or \`''\`. When \`''\`: ads reads, detect-accounts, sync and tracking uploads return/skip with \`not_configured: missing Google Ads connection\` (no Composio call).
- \`server/tracking/composio.js\` line 88: use the resolved per-store account; refuse if empty.
- Add \`GET /api/composio/googleads-accounts\` (admin): list connected Google Ads accounts from Composio (id/alias, status, accessible customer IDs) read-only. If listing isn't available with the server key, fall back to the distinct saved accounts plus any accounts seen; never expose keys.

### 2. Store defaults on create (\`server/app.js\`, \`server/db.js\`, \`server/importv2/schema.js\`, \`server/labelizer/schema.js\`)
- New \`ensureStoreFeatures(db, slug)\`, called from \`POST /api/stores\`, from \`PUT /api/stores/:slug/shopify\`, and on startup for every store. It creates missing rows only (\`INSERT OR IGNORE\`): R85 tracking rows, \`store_rules\` from the store's market (US → en, SIZE (US), Color; UK → en-GB, SIZE (UK), Colour; DE → de, Größe, Farbe; CA → en), \`label_settings\`, and an \`ads_accounts\` row with empty Composio account. Never modify existing rows. Adler rows unchanged.

### 3. P&L and metrics from the stores table (\`server/pnl/config.js\` and callers)
- \`getStoreConfig(slug, db)\` / \`getStores(db)\`: build config from \`stores\` (+ \`ads_accounts\`): currency, Shopify domain, ads customer ID, timezone (ads time zone → market default: US America/Los_Angeles, UK Europe/London, DE Europe/Berlin). Keep the Adler values exactly (sheetId, mbFeePct, payoutFxFeePct, feePct, feeFixed, disputeFee, fallbacks) via seeded per-store P&L settings (new table or columns) that default sensibly for new stores (mbFeePct 0, sheetId null = skip sheet write).
- Unknown store → clear "not configured" result, not a thrown crash. Update callers listed above; pass \`db\`.

### 4. Remove hardcoded defaults and lists
- Server routes that default \`store\` to \`adler-house\`/\`adler-bay\`: require \`store\`, or default to the first store in \`stores\`. Keep responses the same for existing callers that pass a store.
- Frontend: one hook \`useStores()\` reading \`GET /api/stores\` (slug, name, market, currency, shopify_domain). Use it in PnlPanel, AdsPage, AdsSetup, MetaLaunchPage, LabelsPage, LookupPage (admin URL from \`shopify_domain\`), FindsPage, SpyPage. Labels page gets a store picker.
- Composio dropdowns (AdsSetup, SetupCard, new-store wizard) list accounts from \`/api/composio/googleads-accounts\`.

### 5. Meta token
- \`getToken(slug)\`: use \`META_ACCESS_TOKEN_<SLUG>\`; allow the global \`META_ACCESS_TOKEN\` fallback only for stores that used it before (the Adlers), unless a setting opts a new store in. Checklist shows "Meta token missing: set META_ACCESS_TOKEN_<SLUG>".

### 6. Add-store flow + Setup checklist (\`src/SettingsPage.jsx\`, new \`src/StoreSetup*.jsx\`, \`server/app.js\`)
- "Add store" form: name, slug (auto from name), storefront domain, country/market (sets currency + language), Shopify domain + credentials. On save: create store, run \`ensureStoreFeatures\`, then go to the store's Setup page.
- Setup page per store, checklist with green/red and the missing item + fix link/field:
  1. Store details (currency, language) 2. Shopify connected (test) 3. Importer rules (store_rules exist, language) 4. Composio Google Ads account (dropdown) + customer ID (detect from the chosen account) 5. Tracking: webhooks, conversion action ID, snippet/pixel status + copy buttons (reuse R85 \`/api/tracking/setup/:slug\`), enabled/live 6. Meta: dataset + token 7. P&L settings 8. Labelizer settings 9. Customer support store (link to Support settings).
- Add \`GET /api/stores/:slug/setup-checklist\` returning these items as \`{key, status: ok|missing|optional, detail}\`. Never return secrets.

## Tests (add \`test/r86-new-store-onboarding.test.js\`)
- Create \`urban-parker\` → tracking, store_rules (US), label_settings, ads_accounts rows exist.
- Create a DE store → store_rules de / Größe / Farbe.
- New store with no Composio mapping: ads read, detect-accounts and tracking upload do not call Composio and report not_configured; never use \`googleads_coft-refall\`.
- Adler House/Bay resolve to coft-refall / chest-damped after migration; running startup twice changes nothing.
- P&L/metrics config for a new store resolves without throwing; Adler configs identical to before.
- Labelizer works for a new store.
- Meta token: new store without its own env var → not set; Adlers unchanged.
- Setup checklist returns items and no secrets.
- Run \`npm test\` and \`npm run build\`. If \`META_ACCESS_TOKEN\` is set in the shell, one R85 test (\`GET /api/tracking/setup/:slug returns statuses and no secrets\`) and "go live blocked without token even with test" can fail; rerun with \`env -u META_ACCESS_TOKEN npm test\`. Ignore only the 2 pre-existing failures: "candidate to job fails clearly when Shopify is not connected" and "go live blocked without token even with test". Restore \`tmp/*.png\` changed by tests; do not commit them or \`dist\`.

## Done when
- [ ] No runtime fallback to the Adler House Composio login; unmapped stores are blocked with a clear reason.
- [ ] New store gets all per-store rows automatically.
- [ ] P&L, metrics, command center, ads, labelizer, Meta launcher, lookup, finds, spy list every store from \`/api/stores\`.
- [ ] Add-store form + per-store Setup checklist with green/red per feature.
- [ ] Adler House and Adler Bay unchanged.
- [ ] Tests (minus known failures) and build pass.
- [ ] Committed, pushed to \`github r86-new-store-onboarding\`. STOP and reply "pushed". Do not merge or deploy.
