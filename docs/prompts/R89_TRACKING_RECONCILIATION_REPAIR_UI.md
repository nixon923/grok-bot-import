# R89 — Tracking page: all-stores health strip, per-order miss reasons, Dry run / Re-send, one-per-click warning

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: \`git checkout main && git pull github main\`, then \`git checkout -b r89-tracking-reconciliation-repair-ui\`.
- Push only that branch: \`git push -u github r89-tracking-reconciliation-repair-ui\`. Never push or merge to \`main\`.
- Never open \`.env\`. Never print secrets, tokens or \`pixel_key\`. Never touch deploy config or Railway.
- No real Google Ads, Composio or Shopify calls. Tests use mocks only. Never call the repair endpoint against production, never upload a conversion, never run the queue against production.
- Tracking rules (do not break): upload only orders with a Google click ID (gclid/gbraid/wbraid) or recorded Google evidence; never upload organic/direct orders. Exactly one click field per upload. Consent DENIED never sends identifiers. Shop-app orders stay skipped unless they carry Google evidence. Validate-only first; live upload only when \`live=1\` and kill switch off. Meta CAPI untouched. Snippet/pixel capture untouched. R88 fixes (no \`address_info\`, MANY_PER_CLICK on new actions, braid hashed-only fallback, boot recovery, recon \`warn\`) stay as they are.
- Consent: never re-send a \`no_consent\` order from the new UI. Do not change how consent is decided (UK unanswered banner = policy decision for Tony, out of scope).
- Read-only by default: every new GET is read-only and makes no outside API calls. Repair stays dry run by default.
- Surgical changes. Additive DB changes only (none should be needed). Stop after pushing.

## Goal
After R88, uploads work again, but the Tracking page does not show at a glance what is healthy and what is not, why an order was not sent, or offer a safe way to re-send a specific order. Build:
1. An all-stores health strip at the top of the Tracking page.
2. A reconciliation view that lists every missed / unsent / held order with a plain-English reason, filters, and the daily ok/warn status from R88.
3. Per-order and per-store Dry run and Re-send buttons wired to the existing repair endpoint, with an explicit confirmation before any real re-send.
4. A warning banner when the store's "Purchase (Server)" conversion action still counts one per click, with the exact steps to switch it to Every.

## Current code on main 8606be3 (verify line numbers, then build)

### Backend
- Routes are mounted under \`/api\` in \`mountTracking(api, db)\` (\`server/tracking/routes.js\`), admin auth required.
- \`POST /api/tracking/repair/:slug\` (\`routes.js:636-651\`). Body: \`{ days?, dry_run? }\`. \`days\` clamped 1–90 (default 90). \`dryRun\` is true unless \`dry_run\` is \`false\`, \`'false'\` or \`0\`. Calls \`runRepair(db, slug, { days, dryRun })\` and returns its result. Errors: 404 store not found, 400 \`NO_SHOP\` (no Shopify domain), else 500 \`{ error }\`.
- \`runRepair\` / \`runRepairWithStore\` (\`server/tracking/backfill.js:183-218\`): pages Shopify paid orders for the window and calls \`planRepairOrder\` (\`backfill.js:142-181\`) per order. Returns \`{ store, days, dry_run, since, counts: { found, queue, requeue, update, add, unchanged, untouched, skip }, orders: [plan] }\`. Each plan: \`{ order_id, order_name, current, new_status?, click_id_type?, upload?, evidence?, reason, action }\` where \`action\` is \`queue | requeue | update | add | unchanged | untouched | skip\`.
- \`REPAIRABLE_STATUSES\` (\`backfill.js:140\`) = \`retrying, rejected, no_click_id, no_consent, expired, other_channel\`. So today a store-wide repair **re-evaluates \`no_consent\` rows** and can requeue them if consent now resolves. Accepted rows are always \`untouched\`. Pending rows (\`queued/validated\`) are \`untouched\` with reason \`pending:<status>\`.
- \`GET /api/tracking/recon/:slug?days=14\` (\`routes.js:741-755\`): rows from \`tracking_recon_daily\` newest first, each with \`missed_list\` parsed from \`missed_json\` (\`[{ name, reason }]\`). \`POST /api/tracking/recon/:slug/run\` (\`routes.js:757-782\`) with \`{ date?, days? }\`.
- \`classifyReconOrder\` (\`server/tracking/recon.js:49-74\`): missed reasons \`gbraid_retrying | wbraid_retrying | retrying | shop_app_skipped | not_in_tracker | no_click_id | no_consent | no_evidence | rejected: <google error> | not_live | pending | expired | other_channel\`. Recon \`status\` = \`warn\` when orders are missing from the tracker, paid-likely capture < 90%, or \`missed > 0\` (\`recon.js:226-229\`). Recon columns: \`date, shopify_orders, tracker_orders, missing_from_tracker, with_click, paid_likely, paid_likely_with_click, capture_pct, accepted, uploaded_pending, rejected, no_consent, no_click_id, with_evidence, uploaded, missed, missed_json, status, error\`.
- \`GET /api/tracking/diag/:slug\` (\`routes.js:472-573\`), \`GET /api/tracking/stats/:slug\` (\`routes.js:575\`, \`queueStats\` \`queue.js:415\`), \`GET /api/tracking/alerts/:slug\` (\`routes.js:581\`, \`computeAlerts\` \`queue.js:457\`).
- \`GET /api/tracking/discovery/:slug\` (\`routes.js:453\`) returns the cached Phase 0 report from \`tracking_discovery_cache\` (\`getCachedDiscovery\`, \`discovery.js:474\`). Its \`checks[]\` entry with \`id === 'conversion_actions'\` has \`actions[]\` of \`{ id, name, category, primary, counting, type, status }\` (\`discovery.js:144-152\`). \`counting\` is \`ONE_PER_CLICK\` or \`MANY_PER_CLICK\`. \`POST /api/tracking/discovery/:slug\` re-runs it (calls Google Ads) — the UI already has a Run button for this.
- One-per-click braid refusal: \`ONE_PER_CLICK_BRAID_RE\` (\`queue.js:117\`). After the R88 fallback the row keeps \`click_source = 'hashed_fallback'\`, \`fallback_done = 1\` and \`capture_sources\` containing \`"fallback_from:gbraid"\` / \`"fallback_from:wbraid"\`, and \`error\` = \`fallback_hashed_only after gbraid failed: …one-per-click…\` (\`queue.js:148-157\`).
- \`tracking_upload_queue\` statuses: \`queued, validated, accepted, rejected, retrying, expired, no_click_id, no_consent, other_channel\`. Useful columns: \`order_id, order_name, event_type, click_id_type, click_id, click_source, conversion_time, value, currency, consent_ad_user_data, consent_basis, capture_sources, paid_likely, status, retries, error, fallback_done, order_created_at, created_at, updated_at\`.
- \`tracking_config\`: \`enabled, live, kill_switch, conversion_action_id, ads_customer_id, …\`. \`stores\`: \`slug, name, market, …\`. \`listStores(db)\` (\`server/db.js:942\`).

### Frontend
- \`src/tracking/TrackingPage.jsx\` (1110 lines). Store picker buttons at ~388-397 (\`setStore\`, persisted in localStorage \`tracking.store\`). \`stores\` from \`/api/stores\` (~78-87). Loads \`config, diag, recon, stats, log, webhooks, discovery\` per store (~134-193). \`liveMode\` ~357. \`serverAction\` (the "Purchase (Server)" action from cached discovery) ~361. Tabs ~745-756: \`discovery, config, log, recon, meta, attribution\`. Recon tab ~1028-1101 shows daily rows and \`missedList\` as \`name · reason\`.
- \`src/api.js\`: \`api(pathname, { method, body })\`.

## Build

### 1. Miss-reason classification (backend, pure)
New file \`server/tracking/health.js\`. Export \`classifyMissReason(row, { reconReason = '' } = {})\` returning \`{ category, label, explanation, resendable }\`. Categories and plain-English text:
- \`no_consent\` — label "Held: no cookie consent". Explanation: "The shopper declined cookies, or (UK/EEA) left the cookie banner unanswered, so we do not send this order to Google." \`resendable: false\`.
- \`one_per_click\` — label "iPhone click refused (one per click)". When the row is a gbraid/wbraid (or \`fallback_from:gbraid|wbraid\`) and \`error\` matches \`ONE_PER_CLICK_BRAID_RE\`. Explanation: "Google refused this iPhone click because 'Purchase (Server)' counts One per click. Switch it to Every in Google Ads." \`resendable: true\` if status is retrying/rejected.
- \`rejected\` — label "Rejected by Google". Explanation includes Google's error (first 160 chars). \`resendable: true\`.
- \`retrying\` — label "Retrying". Explanation: "Temporary Google error; we retry automatically." \`resendable: true\`.
- \`no_click_id\` — label "No Google click". Explanation: "No Google click ID and no Google evidence found, so this order is not sent (correct for organic/direct)." \`resendable: false\` unless it has Google evidence (\`capture_sources\` contains \`evidence:\`), in which case \`true\`.
- \`skipped\` — label "Skipped". Covers \`other_channel\`, \`expired\`, \`shop_app_skipped\`, \`not_in_tracker\`, \`no_evidence\`, \`pending\`, \`not_live\`. Explanation per reason (e.g. "Last paid click was Meta and this store uploads attributed-only.", "Click older than 90 days.", "Shop app order without Google evidence.", "Order not in the tracker.", "Store is not live, so uploads are validate-only.").
- \`accepted\` — label "Sent". Not a miss.

Use \`row.status\`, \`row.click_id_type\`, \`row.error\`, \`row.capture_sources\`, and the recon reason when there is no row.

### 2. Per-order reconciliation list (backend)
\`GET /api/tracking/reconciliation/:slug?days=14\` (read-only, DB only, days 1–60). Returns:
\`\`\`
{ store, days, daily: [ { date, status, shopify_orders, with_evidence, accepted, missed } ],
  orders: [ { order_id, order_name, order_date, value, currency, status, click_id_type, click_source,
              category, label, explanation, resendable, error } ],
  summary: { accepted, queued, retrying, rejected, no_consent, no_click_id, skipped, one_per_click } }
\`\`\`
\`orders\` = conversion rows in the window whose status is not \`accepted\` (plus accepted rows are not needed), newest first, each classified. Also include orders named in \`missed_list\` that have no queue row (use the recon reason). Never return click IDs, hashes or \`user_data_hash_json\`.

### 3. All-stores health (backend)
\`GET /api/tracking/health?days=7\` (read-only, DB only, days 1–60). For every store from \`listStores(db)\` that has a \`tracking_config\` row (call \`ensureTrackingForStore\` only if missing, as \`/tracking/config/:slug\` does):
\`\`\`
{ days, stores: [ { slug, name, market, mode: 'live' | 'validate' | 'off' | 'kill_switch',
    capture_pct,            // paid-likely rows with a click / paid-likely rows in the window, null if none
    counts: { accepted, queued, retrying, rejected, no_consent, no_click_id },
    recon: { date, status },   // latest tracking_recon_daily row, or null
    one_per_click: { state: 'yes' | 'no' | 'unknown', source: 'discovery' | 'queue' | '' },
    warnings: [ 'recon_warn' | 'one_per_click' | 'rejected' | 'retrying' | 'not_live' | 'kill_switch' ] } ] }
\`\`\`
\`mode\`: \`kill_switch\` if kill switch on; \`live\` if \`live=1\` and enabled; \`validate\` if enabled but not live; else \`off\`.
One-per-click detection, no extra Google call: (a) cached discovery "Purchase (Server)" \`counting\` → \`ONE_PER_CLICK\` = yes, \`MANY_PER_CLICK\` = no; (b) else, if any queue row in the last 30 days has an error matching \`ONE_PER_CLICK_BRAID_RE\` → yes (\`source: 'queue'\`); (c) else \`unknown\`.

### 4. Repair endpoint: optional per-order scope
Extend \`POST /api/tracking/repair/:slug\` and \`runRepairWithStore\` without changing today's behaviour when the new fields are absent:
- New optional body fields: \`order_ids\` (array of numeric Shopify order ids) and/or \`order_names\` (array like \`"#AH1476"\`; normalise with/without \`#\`, case-insensitive). Max 100 entries; else 400.
- When present, repair only those orders (\`runRepairWithStore(..., { orderIds, orderNames })\`). Orders asked for but not found in the Shopify window appear in the response as \`{ action: 'not_found', reason: 'not_in_window' }\`.
- New optional \`protect_consent: true\`. When true, any row whose current status is \`no_consent\` is returned as \`{ action: 'untouched', reason: 'no_consent' }\` and never written. The new UI always sends \`protect_consent: true\`. Existing callers without it keep today's behaviour.
- Accepted rows stay \`untouched\` always. \`dry_run\` default stays true.
- Add to the response \`eligible\`: count of plans whose action is \`queue\` or \`requeue\` and whose \`new_status\` is \`queued\` (what a real re-send would actually send to Google), and per plan a \`category\`/\`label\`/\`explanation\` from \`classifyMissReason\`.

### 5. Frontend (\`src/tracking/TrackingPage.jsx\`, or new \`src/tracking/HealthStrip.jsx\` + \`src/tracking/ReconciliationPanel.jsx\` imported by it)
1. **Health strip** directly under the page title / store buttons (~384-420), above the SetupCard (~426). One compact card per store: name, mode badge (LIVE / VALIDATE / OFF / KILL SWITCH), capture % (paid-likely), counts accepted / queued / retrying / rejected / no consent, and a warning dot or "⚠ n" when \`warnings\` is non-empty (tooltip lists them). Clicking a card calls \`setStore(slug)\`; the selected store is highlighted. Reload after store change and after a re-send. Horizontal scroll on mobile. Window: last 7 days (label it).
2. **One-per-click banner** for the selected store, under the health strip, when \`one_per_click.state === 'yes'\`:
   > ⚠ "Purchase (Server)" counts **One** per click. iPhone (gbraid/wbraid) orders are refused by Google and fall back to hashed email/phone.
   > Fix: 1. Google Ads → Goals → Conversions → Summary → click **Purchase (Server)**. 2. **Edit settings** → **Count** → **Every**. 3. **Save**. Then press Run check on Phase 0 Discovery so this warning updates.
   If \`unknown\`, show nothing (or a muted "Counting not checked yet — run Phase 0 Discovery").
3. **Recon tab → reconciliation & repair panel** (keep the existing daily table):
   - Daily table keeps ok/warn icons; add a short legend: "⚠ = at least one Google order was not accepted, orders are missing from the tracker, or capture is under 90%".
   - Below it, "Orders not sent to Google" table from \`GET /api/tracking/reconciliation/:slug\`: Order, Date, Value, Click type, Status, Reason badge (coloured by category) + explanation, and per-order actions.
   - Filter chips by category: All, Held: no consent, One per click, Rejected, Retrying, No Google click, Skipped. Show counts on chips.
   - Per order: **Dry run** button only if \`resendable\`; **Re-send** only if \`resendable\` and the last dry run for that order showed action \`queue\` or \`requeue\` with \`new_status: 'queued'\`. No buttons for \`no_consent\` or \`accepted\`.
   - Store-level buttons: **Dry run all eligible** (repair with \`dry_run: true\`, \`protect_consent: true\`, days = window) and **Re-send all eligible** (enabled only after a dry run).
   - Dry run result: an inline preview listing each order, current status → planned status/action, upload type (\`gclid\`/\`gbraid\`/\`wbraid\`/\`hashed_only\`), and the reason; plus "N orders would be re-sent". Nothing is written.
   - Re-send: opens a confirmation box listing the order name(s) and the count ("Re-send 3 orders to Google? #AH1476, #AH1477, #AH1480"), with **Cancel** and **Confirm re-send**. Only Confirm calls repair with \`dry_run: false\` and \`protect_consent: true\` (plus the order filter for per-order). Then show the result, refresh the reconciliation list, recon, log, stats and the health strip.
   - Errors from the endpoint are shown inline in plain English.
4. Mobile: tables scroll horizontally; buttons stay tappable.

## Tests (add \`test/r89-tracking-reconciliation-repair-ui.test.js\`)
Use the temp-DB + \`createApp\` harness from \`test/r85-tracking-all-stores.test.js:21-43\` for API tests, and mock \`graphql\` like \`test/r84-tracking-parity.test.js:391-420\` for repair.
- \`classifyMissReason\`: no_consent; gbraid + one-per-click error → one_per_click; hashed_fallback row with \`fallback_from:gbraid\` and one-per-click error → one_per_click; rejected; retrying; no_click_id without evidence not resendable; other_channel/expired → skipped.
- \`GET /api/tracking/reconciliation/:slug\`: returns classified non-accepted orders, daily ok/warn rows, no click IDs or hashes in the JSON.
- \`GET /api/tracking/health\`: one entry per store; mode live/validate/off/kill_switch; counts; \`one_per_click\` from cached discovery counting, and from a recent queue error when no discovery cache; \`warnings\` includes \`recon_warn\` when the latest recon row is \`warn\`.
- Repair with \`order_names: ['#AH1476']\`: plans only that order; other orders untouched in DB even with \`dry_run: false\`.
- Repair with \`protect_consent: true\`: a \`no_consent\` row stays \`no_consent\` and is \`untouched\`, dry run and real.
- Repair never changes an \`accepted\` row, with or without order filters.
- Repair without new fields returns the same shape as before (existing r84/r85 repair tests still pass); \`dry_run\` defaults to true.
- More than 100 order ids → 400. Unknown store → 404.
- Run \`TZ=UTC npm test\` and \`npm run build\`. If \`META_ACCESS_TOKEN\` is set in the shell, rerun with \`env -u META_ACCESS_TOKEN\`. Ignore only the known pre-existing failures: "candidate to job fails clearly when Shopify is not connected", "go live blocked without token even with test", and the R85 setup test that fails when META_ACCESS_TOKEN is set. Restore any \`tmp/*.png\` changed by tests; do not commit them or \`dist\`.

## Done when
- [ ] Health strip shows every store with mode, capture %, counts and warnings; clicking selects the store.
- [ ] Recon tab lists every unsent/held order with a plain-English reason badge and explanation, filterable by category, with daily ok/warn kept.
- [ ] Dry run (per order and all eligible) previews what would be re-sent without writing.
- [ ] Re-send needs an explicit confirmation listing orders and count, then refreshes statuses.
- [ ] \`accepted\` and \`no_consent\` orders can never be re-sent from the UI.
- [ ] One-per-click banner shows with the 3-step fix when the action counts One per click.
- [ ] Existing repair callers and all tracking rules unchanged.
- [ ] Tests (minus known failures) and build pass.
- [ ] Committed, pushed to \`github r89-tracking-reconciliation-repair-ui\`. STOP and reply "pushed". Do not merge or deploy.
