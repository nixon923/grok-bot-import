# R85 — Server-side tracking for every store

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: \`git checkout main && git pull github main\`, then \`git checkout -b r85-tracking-all-stores\`.
- Push only that branch: \`git push -u github r85-tracking-all-stores\`. Never push or merge to \`main\`.
- Never open \`.env\`. Never print secrets. Never touch deploy config or Railway.
- Do not change R84 behaviour (retry cap, hashed-email fallback, Shop-app rule, 90-day click memory, Google-referrer switch default off, repair dry-run default).
- Respect \`enabled\`, \`live\`, \`kill_switch\` and test mode. A new store must never upload live by itself.
- Additive DB changes only (new rows / new columns). Never rewrite existing Adler House or Adler Bay tracking rows.
- Surgical changes. Stop after pushing.

## Goal
Tracking today is wired for Adler House and Adler Bay only. Make it work for every store in the \`stores\` table, including future ones (urban-parker, ava-greene, ~20 stores), with no code change per store.

## What is hardcoded today (verified on main fe8b1a2)
- \`src/tracking/TrackingPage.jsx\`: line 6 \`const STORES = ['adler-house', 'adler-bay']\`, line 7 \`STORE_LABELS\`, line 70 default store \`'adler-house'\`, line 756 \`otherStorePrefix\` assumes the other store is one of the two Adlers.
- \`server/tracking/schedule.js\`: lines 22 (queue cron) and 78 (recon cron) loop \`['adler-house', 'adler-bay']\`. Line 78 also calls \`getStoreConfig(slug)\` from \`server/pnl/config.js\`, which **throws** for any store not in \`PNL_STORES\`.
- \`server/tracking/recheck.js\`: line 169 loops \`['adler-house', 'adler-bay']\`.
- \`server/tracking/schema.js\`: lines 542 (meta config seed) and 655 (tracking_config seed + pixel_key) only cover the two Adlers. A store added later gets **no \`tracking_config\` row**, so \`GET /api/tracking/config/:slug\` returns 404 "Store not found."
- \`server/app.js\` \`POST /api/stores\` → \`createStore\` (\`server/db.js\` ~954) creates no tracking config.
- \`server/ads/composioMcp.js\` \`composioGoogleAdsAccount\`: a store with no saved Composio account falls back to the **Adler House login** (\`googleads_coft-refall\`). New stores must not silently use another store's login.
- Already per-store (keep): webhooks map by \`x-shopify-shop-domain\`; pixel maps by \`body.shop\`; theme snippet and MOAR pixel are identical for every store (pixel posts to moarbrands.com and sends the shop domain); queue, repair, recon, Meta CAPI config are keyed by slug. Webhooks (\`orders/paid\`, \`refunds/create\`, \`orders/cancelled\`) are registered only by the manual \`POST /api/tracking/webhooks/register/:slug\`.

## Steps

### 1. Tracking config for every store (\`server/tracking/schema.js\`, \`server/app.js\`, \`server/db.js\`)
- Add \`ensureTrackingForStore(db, slug)\`: \`INSERT OR IGNORE\` a \`tracking_config\` row (with a random \`pixel_key\`) and a \`tracking_meta_config\` row. Safe defaults: \`enabled=0\`, \`live=0\`, \`kill_switch=0\`, \`allow_google_referrer_evidence=0\`, Meta \`live=0\`. Never update an existing row except filling an empty \`pixel_key\`.
- On startup, call it for every row in \`stores\`. Replace the two hardcoded seed loops with this; existing Adler rows must stay byte-for-byte the same.
- Call it from \`POST /api/stores\` after \`createStore\`, and from \`PUT /api/stores/:slug/shopify\` after the Shopify connection is saved.
- \`GET /api/tracking/config/:slug\`: if the store exists but has no config row, create it and return it (404 only when the store itself does not exist).

### 2. Auto-register webhooks (\`server/tracking/webhooks.js\`, \`server/app.js\`)
- After Shopify is connected/saved for a store (\`PUT /api/stores/:slug/shopify\`), call \`registerWebhooksForStore(db, store, baseUrl)\` with \`baseUrl = TRACKING_BASE_URL || 'https://moarbrands.com'\`. It is already idempotent (skips existing topics).
- Run it in the background: a webhook failure must never fail the Shopify save. Log \`[tracking] webhooks <slug>: registered N, existing N, errors ...\`.
- Add a "Register webhooks" retry button on the Tracking page setup card if one is not already there.

### 3. Background jobs for every store (\`schedule.js\`, \`recheck.js\`)
- Replace the hardcoded lists with stores that have a \`tracking_config\` row (\`SELECT store_slug FROM tracking_config\`), or all \`stores\`.
- Recon cron: do not call \`getStoreConfig\` for unknown stores. Time zone order: \`ads_accounts.ads_time_zone\`, then PNL config if present, then \`America/Vancouver\`. One store failing must not stop the others.

### 4. Incomplete config = skip with a reason (\`queue.js\`)
- Today \`processQueueRow\` marks a row \`rejected\` with "Missing ads_customer_id or conversion_action_id...". Change: leave the row \`queued\` (not rejected, retries not increased) and record \`error = 'not_configured: missing Google Ads customer ID'\` / \`'... conversion action ID'\`. \`runQueue\` returns \`reason: 'not_configured'\` with that text.
- Repair and reconciliation must accept any store slug and report \`not_configured\` instead of failing.
- Google Ads login: for a store with no \`ads_accounts.composio_googleads_account\` and not in \`STORE_GOOGLEADS_COMPOSIO_DEFAULTS\`, do not fall back to the Adler House login. Treat it as \`not_configured: missing Google Ads connection\`. Adler House and Adler Bay behaviour stays exactly as now.

### 5. Setup status (\`server/tracking/routes.js\`)
- Add \`GET /api/tracking/setup/:slug\` returning: \`shopify_connected\`, \`webhooks\` {registered topics, missing}, \`google_ads\` {customer_id set, conversion_action_id set, connection set}, \`meta\` {dataset_id set, token set (boolean only), live}, \`theme_snippet\` and \`pixel\` status (\`installed\` if an event was seen in the last 7 days, \`stale\` if seen earlier, \`not_installed\` if never), \`last_event_seen_at\`, \`last_webhook_at\`, \`enabled\`, \`live\`. Use existing signals (\`pixel_last_event_at\`, \`theme_snippet_seen\` in diag, \`tracking_webhooks\`). Never return tokens or \`pixel_key\`.

### 6. Tracking page (\`src/tracking/TrackingPage.jsx\`)
- Store picker loads \`GET /api/stores\` and lists every store by name. Default: Adler House if present, else the first store. Keep the selected store in the URL/localStorage if easy.
- Add a compact "Setup" card for the selected store: status chips from \`/api/tracking/setup/:slug\`, fields for Google Ads customer ID, conversion action ID (and Composio Google Ads connection), Meta dataset ID if Meta exists, plus copy buttons for the theme snippet (\`moar-click-capture\`) and the MOAR pixel code, each with short paste instructions (theme: Online Store → Themes → Edit code; pixel: Settings → Customer events → Add custom pixel → Save → Connect).
- Show a clear "Not configured: …" banner when uploads are skipped for missing config.
- Fix line 756: \`otherStorePrefix\` → treat any conversion action named after another store in the store list as the other store's.
- Keep the UI compact; no redesign.

### 7. Migration
- Existing Adler House and Adler Bay rows and settings are unchanged. Verify with a test that runs startup twice and compares their \`tracking_config\` and \`tracking_meta_config\` rows.

## Tests (add \`test/r85-tracking-all-stores.test.js\`)
- Creating a store via \`POST /api/stores\` creates tracking_config (enabled=0, live=0) and tracking_meta_config rows.
- Startup creates config rows for stores that have none; running twice changes nothing; Adler rows unchanged.
- Saving Shopify connection tries webhook registration; a Shopify error does not fail the save.
- Queue/recheck/recon schedulers include a third store; recon does not throw for a store missing from PNL config.
- Store with missing customer ID / conversion action / connection: row stays queued with \`not_configured\` reason, no upload call, no error.
- New store never uses the Adler House Composio login.
- \`GET /api/tracking/setup/:slug\` returns statuses and no secrets.
- \`GET /api/tracking/config/:slug\` for a new store returns 200.
- Repair and recon work for a third store slug.
- Run \`npm test\` and \`npm run build\`. Ignore only the 2 pre-existing failures: "candidate to job fails clearly when Shopify is not connected" and "go live blocked without token even with test". Restore any \`tmp/*.png\` the tests change; do not commit them.

## Done when
- [ ] No \`adler-house\`/\`adler-bay\` lists remain in \`server/tracking/*\` or \`src/tracking/*\` except the Google Ads login defaults for the two existing stores.
- [ ] New store → tracking config exists automatically; appears in the Tracking page picker.
- [ ] Webhooks auto-register on Shopify connect; manual retry available.
- [ ] Setup card shows install status, last event seen, and copy buttons for snippet and pixel.
- [ ] Incomplete config → skipped with clear reason, not rejected or error.
- [ ] Adler House and Adler Bay behave exactly as before.
- [ ] \`npm test\` (minus the 2 known failures) and build pass.
- [ ] Committed and pushed to \`github r85-tracking-all-stores\`. Then STOP and reply "pushed". Do not merge or deploy.
