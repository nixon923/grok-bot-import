# R78: Funnel data foundation — Meta spend fix, ATC/IC capture, campaign attribution, Meta + Google entity tables, daily rollup (model: **Claude Opus**)

You are in the `grok-bot-import` repo. Paste-and-run prompt. Do NOT plan out loud; build. One branch, six parts (A Meta spend, B pixel ATC/IC, C order campaign attribution, D entity tables + syncs, E rollup + prune, F tests).

**How to run (owner):** `/clear` → `/model opus` → paste this whole file → skip Plan mode.

## Why (owner decisions, locked)
We are building two dashboards later (R79 command-center store cards, R80 Triple Whale-style Channel → Campaign → Ad Set → Ad table). Both need data we do not have yet: Meta spend is not syncing at all, there is no add-to-cart or initiate-checkout capture, orders do not store the winning campaign / ad set / ad, and there is no campaign-level spend from Meta or Google. **R78 only builds the data layer. No new UI, no nav tabs, no profit-math changes (R79 does profit). Do not touch `src/`.**

## Setup (strict git rules)
1. `git checkout main && git pull`
2. `git checkout -b r78-funnel-foundation`
3. NEVER touch `main`. NEVER read or edit `.env`. NEVER deploy. No live network calls in tests (mock fetch, `metaFetch` transport, GAQL, FX). Never print tokens.
4. Verify with `env -u META_ACCESS_TOKEN npm test` and `npm run build`. The only known unrelated flake is the Shopify one in `smoke.test.js` ("candidate to job fails clearly when Shopify is not connected"). Anything else red is yours to fix.
5. When done: commit, `git push -u origin r78-funnel-foundation`, reply "Pushed r78-funnel-foundation" with a 6-line summary. **STOP.** Do not merge or deploy.

## Locked rules
- Allowed files (all verified against `main` at `b82a10e`):
  - `server/tracking/schema.js`, `server/tracking/pixel.js`, `server/tracking/attribution.js`, `server/tracking/routes.js` (only if needed for a mount), NEW `server/tracking/funnelMaintenance.js`
  - `server/metrics/channels.js`, `server/metrics/routes.js` (only the Meta spend sum ~L699), NEW `server/metrics/entities.js`, NEW `server/metrics/syncJobs.js`, NEW `server/metrics/syncAdmin.js`
  - `server/app.js` (one import + one mount line near L1514), `server/index.js` (start/stop the two new jobs)
  - Docs: new `docs/R78_FUNNEL_SETUP.md`, short note in `docs/METRICS_API.md`
  - Tests: new `test/r78-funnel-foundation.test.js`, plus fixes to existing tests only where behaviour legitimately changed (list in Part F).
- Do NOT touch: `server/metrics/compute.js`, `server/pnl/*`, `server/meta/routes.js` (read-only; import from it), `server/tracking/metaCapi.js` (R80 does ATC/IC forwarding), anything under `src/` or `extension*/`.
- Additive schema only: `CREATE TABLE IF NOT EXISTS`, `addColumnIfMissing` (defined at `schema.js` L176 inside `ensureTrackingSchema`; use it, and place each new call AFTER the table it alters is created), `CREATE INDEX IF NOT EXISTS`. Never drop/rename/rewrite existing columns. Old rows and old callers must keep working.
- A single store or a single job failing must never throw out of a scheduler tick, never stop other stores, never crash the process. Every job returns a result object (`{ ok, status, ... }`) and logs one short line on error with tokens redacted (`redactToken` from `server/meta/routes.js`).
- Node 22 built-in SQLite (`node:sqlite`, sync API). No new dependencies.

## Verified facts about current code (use these, do not re-derive)

**Meta**
- `server/meta/routes.js`: `metaFetch(path, { method='POST', body=null, params={} }, token, fetchImpl=fetch)` (L73) returns the PARSED JSON body on 2xx and THROWS an `Error` (with `.metaCode`, `.metaStatus`, `.metaResult`) on HTTP error, retrying 3x on transient codes and sleeping 60 s when usage headers exceed 90%. It builds `https://graph.facebook.com/<ver>/path?params&access_token=...`. `getToken(slug)` reads `META_ACCESS_TOKEN_<SLUG_UPPER_UNDERSCORED>` then `META_ACCESS_TOKEN`. `redactToken(text)` strips tokens.
- `server/meta/plan.js` `normalizeAdAccountId(value)`: '' → '', digits → `act_<digits>`, `act_<digits>` unchanged, anything else returned as-is.
- Table `meta_launch_settings` (`server/meta/schema.js`): `store_slug PK, ad_account_id (stores act_…), page_id, pixel_id, …`. `PNL_STORES[].metaAdAccountId` (`server/pnl/config.js`) is `null` for both stores today; the real ID lives in `meta_launch_settings`.
- **BUG (Part A):** `fetchMetaSpend` in `server/metrics/channels.js` (L9-L58) treats the `metaFetch` result like a raw fetch Response (`res.ok`, `res.json()`). It always returns "unavailable". It is also never called anywhere (only imported at `server/metrics/routes.js` L22). So `metrics_meta_spend_daily` is always empty and `meta_server_roas` is always null.
- `metrics_meta_spend_daily` today (`schema.js` ~L487): `store_slug, date, spend, currency, clicks, impressions, fetched_at, PRIMARY KEY(store_slug, date)`. `spend`/`currency` are in the Meta ACCOUNT currency. `loadMetaSpend(db, slug, from, to)` (channels.js L60) returns `date, spend, currency, clicks, impressions`. `server/metrics/routes.js` ~L697-L702 sums `mr.spend` into `metaSpendStore` with NO conversion (wrong when account currency ≠ store currency). Inside that handler `cfg` (the PNL store config, has `.currency`) and `warnings` are in scope.

**FX**
- `server/ads/fx.js`: `ensureFx(db, { from, to, base, quote, fetchImpl })` (throws if the FX source is not ok), `getRates(db, base, quote, from, to)` → `Map<date, rate>` (same currency → 1 for each day, no carry-forward). Table `fx_daily(date, base, quote, rate, rate_date, source, fetched_at)` in `server/ads/schema.js`.
- **Use `fetchFxRates(db, base, quote, from, to, { fetchImpl })` from `server/metrics/sources.js` (L213).** It wraps ensureFx (errors swallowed), returns `Map<date, { rate, source }>` with carry-forward of the last known rate, and `base === quote` gives rate 1. `channels.js` already imports it. A day with no rate at all is simply absent from the map.
- Store currency/timezone: `PNL_STORES` (`server/pnl/config.js`: `slug, currency, timezone`) first; then `ads_accounts.ads_time_zone` (tz) and `stores.currency` (`server/db.js` table `stores`); defaults `USD` / `America/Vancouver`. Existing metrics code picks tz as `account?.ads_time_zone || cfg.timezone || 'America/Vancouver'` — keep that order for tz. Wrap the `stores` lookup in try/catch (some test DBs have no `stores` table). Do not use `getStoreConfig` for lookups on arbitrary slugs: it throws on unknown slugs.
- `dayInZone(iso, timeZone)` is exported by `server/ads/shopify.js` (L148) and returns 'YYYY-MM-DD'.

**Google Ads**
- `searchGaql(query, account, fetchImpl, { transport, stats })` in `server/ads/composio.js` (L56) returns a flat array of row objects; keys can be camelCase (`costMicros`) or snake_case (`cost_micros`) — existing parsers use `a ?? b` for both (see `fetchGaql`, `server/metrics/sources.js` L52+). `getAccount(db, slug)` from `server/ads/sync.js` returns the `ads_accounts` row (`customer_id, ads_currency (e.g. CAD), ads_time_zone, enabled`). `adsMockEnabled()` is exported by `server/ads/mock.js`: skip Google sync when true (as `scheduledTick` in `server/ads/sync.js` does).
- Existing Google spend is queried live at customer level only (`FROM customer`) and converted CAD → store currency per day (`server/pnl/ads.js`, `fetchGaql`). There is no campaign / ad-group / ad data stored anywhere. `ads_daily` is Shopping product-level — not what we need, do not touch.
- Purchases are the only conversions we want: `fetchGaql` query 2 segments by `segments.conversion_action_category` and keeps `PURCHASE`. Do the same.

**Pixel / tracking**
- `server/tracking/pixel.js`: `PIXEL_JS_TEMPLATE` is a JS template literal (L16+) containing ES5-style browser code. **Inside it: no backticks, no dollar-brace sequences, and every backslash doubled (`\\d`, `\\s`).** Subscriptions at ~L446-L506 (`page_viewed`, `checkout_started`, `checkout_contact_info_submitted`, `payment_info_submitted`, `checkout_completed`). `postEvent(eventName, event, capture)` (~L368) builds the body (`shop, event, checkout_token, order_id, client_id, click_id(_type), click_ts, first_click_*, utm_json, hashed_email/phone, consent_*, referrer_host, fbp, fbc, fbclid, landing_path, source_url, customer_id, first_touch_json, last_touch_json`…) and POSTs to `https://moarbrands.com/tracking/pixel` with one retry. `captureClicks(event)` updates the stored click. `_lastTouch` is `{ ts, utm:{source,medium,campaign,content,term,id}, click_type, click_id, referrer_host, landing_path }`, set only when `hasSignal`. `page_viewed` posts are throttled (`SESSION_MS` 30 min / click changed) via `_lastPostTime` — do NOT touch that logic.
- `handlePixelPost(db, req, res, { pixelRateLimit, getStoreByDomain })` (L548): rejects raw `email`/`phone`; resolves the store by `body.shop`; **returns 400 when there is no checkout_token and no order_id (except page_viewed)**; rate-limits only non-checkout events with key `<slug>:<client_id>` (limiter in `server/tracking/routes.js` L143 = 60 hits / 60 s per key); CORS via `pixelCorsHeaders`; then upserts `tracking_pixel_events` (keyed by checkout_token/order_id) and calls `insertTouchpointIfVisit` + `upsertIdentity` in try/catch.
- `tracking_touchpoints` (`schema.js` L374): `id, store_slug, client_id, ts (ms), kind ('visit'), channel, click_type, click_id, utm_source, utm_medium, utm_campaign, utm_content, utm_term, utm_id, referrer_host, landing_path, created_at`; indexes `idx_touchpoints_client`, unique `idx_touchpoints_dedup(store_slug, client_id, ts, click_id)`. One row ≈ one visit/session (`insertTouchpointIfVisit` ~L920-L975 in pixel.js: inserts when the post carries a click id, any UTM, an external referrer, or >30 min since that client's previous touch).
- **BUG (Part B):** `pixel.js` L10-L12 has `let _classifyTouch = null; export function setClassifyTouch(fn)`, but `setClassifyTouch` is never called anywhere (grep proves it). So every touchpoint is classified with the inline fallback: google if gclid, meta if fbclid, otherwise **'direct'** — email / organic / other-paid touchpoints are never recorded as such. `attribution.js` imports only `./capture.js` (no cycle with pixel.js), so pixel.js can import `classifyTouch` directly.
- `server/tracking/attribution.js`: `classifyTouch(t)` (L17), `attributeOrder({ order, path, windowDays, pixelRow })` (L89; `path` = full `tracking_touchpoints` rows from `loadPath`, oldest→newest; the paid-click loop is ~L122-L135 and picks the newest google/meta touch inside the window), `attributeAndStore(db, store, order, { pixelRow })` (L215; upserts `tracking_order_attribution` with an explicit column list + `ON CONFLICT(store_slug, order_id) DO UPDATE`). The stored `path_json` is TRUNCATED to `{ts, channel, click_type, click_id(last 6)}` (no UTMs), so UTMs cannot be recovered from it. `last_touch_json` / `first_touch_json` on the order row are copies of the pixel row's `{ts, utm:{…}, click_type, click_id, referrer_host, landing_path}` JSON.
- `tracking_order_attribution` (`schema.js` L416): `store_slug, order_id, order_name, order_ts (ms), source_name, value, currency, is_returning, last_click_channel, last_paid_channel, last_paid_click_type, last_paid_click_id, last_paid_ts, window_days, path_json, identity_json, first_touch_json, last_touch_json, rule, computed_at, PRIMARY KEY(store_slug, order_id)`.
- `metrics_backfill_state(key PRIMARY KEY, done_at, detail)` exists (`schema.js` ~L271) — use it for one-time job markers.
- Schedulers are started in `server/index.js` L41-L46 and stopped in `shutdown()` L60-L69; the pattern is `export function startXScheduler(db)` returning `{ stop() }`, with `if (process.env.NODE_ENV === 'test') return { stop() {} }` and `setInterval(...).unref?.()` (see `server/ads/schedule.js`, `server/tracking/schedule.js`). Admin routes are mounted in `server/app.js` on the `api` router at ~L1507-L1514 (`mountAds`, `mountTracking`, `mountMetaLaunch`, `mountPnl`, `mountMetricsAdmin(api, db)`).

---

## PART A: Fix Meta spend sync + store-currency conversion

### A1. Schema (`schema.js`, right after the existing `metrics_meta_spend_daily` CREATE, ~L487-L499)
```js
addColumnIfMissing('metrics_meta_spend_daily', 'spend_store', 'REAL');                     // spend converted to store currency (NULL = no FX rate yet)
addColumnIfMissing('metrics_meta_spend_daily', 'store_currency', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('metrics_meta_spend_daily', 'fx_rate', 'REAL');                          // account currency -> store currency used
```
`spend` and `currency` keep meaning "raw Meta account spend + account currency" (backward compatible).

Also create a small state table (used by A4/D/E for visibility):
```sql
CREATE TABLE IF NOT EXISTS metrics_sync_state (
  store_slug TEXT NOT NULL,
  job TEXT NOT NULL,                 -- 'meta_spend' | 'meta_entities' | 'google_entities' | 'funnel_rollup' | 'funnel_prune' | 'meta_backfill30'
  status TEXT NOT NULL DEFAULT '',   -- 'ok' | 'skipped' | 'error'
  detail TEXT NOT NULL DEFAULT '',   -- short, token-redacted
  rows INTEGER NOT NULL DEFAULT 0,
  ran_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (store_slug, job)
);
```

### A2. Rewrite `fetchMetaSpend` in `channels.js`
Signature stays `fetchMetaSpend(db, slug, from, to, opts)` with `opts = { fetchImpl = fetch, fxFetchImpl = fetchImpl }`. It must **never throw**. Return `{ status: 'ok', days, rows, currency, store_currency, fx_missing_days }` or `{ status: 'unavailable', reason }` (reasons: `no_token`, `no_ad_account`, or the redacted API message).
1. Token: `getToken(slug)` (empty → `no_token`).
2. Ad account: NEW exported `resolveMetaAdAccount(db, slug)` → `meta_launch_settings.ad_account_id` first, else `PNL_STORES.find(s => s.slug === slug)?.metaAdAccountId`, run through `normalizeAdAccountId` (import from `../meta/plan.js`), and return `''` unless it matches `/^act_\d+$/`. Empty → `no_ad_account`. Use the normalized `act_…` value directly in the path (`'/' + adAccountId + '/insights'` — never double the prefix).
3. Call `metaFetch` with `method: 'GET'`, params `{ level: 'account', time_increment: '1', fields: 'spend,clicks,impressions,account_currency', time_range: JSON.stringify({ since: from, until: to }), limit: '500' }`. Use the **parsed JSON directly** (`const data = await metaFetch(...)`; rows = `data.data || []`). Remove every `res.ok` / `res.json()`. Wrap in try/catch → `unavailable` with `redactToken(err.message).slice(0,200)`.
4. Pagination: shared helper (export it, Part D reuses it) `fetchInsightsAll(path, params, token, fetchImpl, { maxPages = 40 })`: loop while `data.paging?.next` and `data.paging?.cursors?.after`, passing `after` as a param; concatenate `data.data`.
5. Currency: store currency from a NEW helper `getStoreInfo(db, slug)` → `{ currency, timezone }` (define it ONCE in `entities.js` and import it here). For each row the account currency = `row.account_currency` (fallback 'USD'). Build one FX map per distinct account currency via `fetchFxRates(db, accCur, storeCurrency, from, to, { fetchImpl: fxFetchImpl })` (FX must use its own injectable fetch so tests never hit the network). `spend_store = round2(spend * rate)` when the map has the date (carry-forward already included), else `NULL` and count the date in `fx_missing_days`. Same currency → rate 1.
6. Upsert every row (`date = row.date_start`) with `ON CONFLICT(store_slug, date) DO UPDATE` setting `spend, currency, clicks, impressions, spend_store, store_currency, fx_rate, fetched_at` — all in one transaction.
7. `loadMetaSpend` also selects `spend_store, store_currency, fx_rate`.

### A3. Fix the consumer (`server/metrics/routes.js` ~L697-L702)
`metaSpendStore += mr.spend_store ?? (mr.currency === cfg.currency ? mr.spend : 0)` and if any row had neither, `warnings.push('meta_fx_missing')` once. Nothing else in that handler changes. (`channelRoas` keeps working unchanged.)

### A4. Hourly sync + manual helper (new `server/metrics/syncJobs.js`)
- `runMetaSpendSync(db, slug, { from, to, fetchImpl, fxFetchImpl })` — wraps A2, writes a `metrics_sync_state` row, returns the result.
- `runMetricsSyncForStore(db, slug, { from, to, jobs = ['meta_spend','meta_entities','google_entities'], fetchImpl, fxFetchImpl, searchGaqlImpl })`: runs each job in its own try/catch, sequentially, returns `{ slug, results: { <job>: {...} } }`. Default window when from/to omitted: `from = today − 1`, `to = max(today in store tz, today UTC)` (Meta interprets dates in the ad account's tz, which may be ahead of the store tz).
- `listSyncStores(db)`: distinct slugs from `PNL_STORES` ∪ `meta_launch_settings WHERE ad_account_id != ''` ∪ `ads_accounts WHERE enabled = 1 AND customer_id != ''` (each query in try/catch).
- First-run catch-up: if a store has a resolvable Meta account + token and `metrics_sync_state` has no `meta_backfill30` row for it, run a one-time 30-day backfill (spend + entities, in 7-day chunks) before the normal window, then write that state row. Idempotent.
- `startMetricsSyncScheduler(db)` → `{ stop() }`: test guard (`NODE_ENV === 'test'`), **on by default**, disabled with `METRICS_SYNC_CRON=0`; first tick 45 s after boot, then every 60 min; an in-memory `running` flag skips overlapping ticks; loops `listSyncStores` with per-store try/catch.
- Wire into `server/index.js` (`const metricsSyncSchedule = startMetricsSyncScheduler(db)` and `.stop()` in `shutdown()`).

### A5. Admin endpoints (new `server/metrics/syncAdmin.js`, `mountMetricsSyncAdmin(api, db)`, mounted in `app.js` next to `mountMetricsAdmin`)
- `POST /api/metrics/sync` body `{ store?, from?, to?, jobs? }`: validate dates (`YYYY-MM-DD`, from ≤ to, max 31 days per call; 400 otherwise) and `jobs` ⊂ `['meta_spend','meta_entities','google_entities','funnel_rollup']`; no `store` → all `listSyncStores`. Runs awaited and returns `{ results: [...] }`. Never 500 on a job failure — put it in the result.
- `GET /api/metrics/sync-status?store=` → rows from `metrics_sync_state` plus counts + max `updated_at`/`fetched_at` of `metrics_meta_spend_daily`, `metrics_meta_entities_daily`, `metrics_google_entities_daily`, `tracking_funnel_events`, `tracking_funnel_daily` for that store (or all).
- Use a local async wrapper (try/catch → `res.status(500).json({ error })`), same style as `mountMetricsAdmin` in `server/metrics/shopDay.js`.

---

## PART B: Pixel add-to-cart + initiate-checkout → `tracking_funnel_events`

### B1. Table (`schema.js`, new block; place after the `tracking_touchpoints` block)
```sql
CREATE TABLE IF NOT EXISTS tracking_funnel_events (
  id INTEGER PRIMARY KEY,
  store_slug TEXT NOT NULL,
  client_id TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL DEFAULT 0,               -- server receive time, ms
  event TEXT NOT NULL,                         -- 'atc' | 'ic'
  event_id TEXT NOT NULL DEFAULT '',           -- atc: Shopify event.id; ic: checkout_token
  channel TEXT NOT NULL DEFAULT '',
  click_type TEXT NOT NULL DEFAULT '',
  click_id TEXT NOT NULL DEFAULT '',
  utm_source TEXT NOT NULL DEFAULT '',
  utm_medium TEXT NOT NULL DEFAULT '',
  utm_campaign TEXT NOT NULL DEFAULT '',
  utm_content TEXT NOT NULL DEFAULT '',
  utm_term TEXT NOT NULL DEFAULT '',
  utm_id TEXT NOT NULL DEFAULT '',
  referrer_host TEXT NOT NULL DEFAULT '',
  landing_path TEXT NOT NULL DEFAULT '',
  product_id TEXT NOT NULL DEFAULT '',
  variant_id TEXT NOT NULL DEFAULT '',
  quantity INTEGER NOT NULL DEFAULT 0,
  value REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_funnel_events_dedup ON tracking_funnel_events(store_slug, client_id, event, event_id);
CREATE INDEX IF NOT EXISTS idx_funnel_events_ts ON tracking_funnel_events(store_slug, ts);
CREATE INDEX IF NOT EXISTS idx_funnel_events_channel_ts ON tracking_funnel_events(store_slug, channel, ts);
```

### B2. Fix channel classification of touchpoints (pixel.js)
Replace the never-wired hook: `import { classifyTouch } from './attribution.js'` and `let _classifyTouch = classifyTouch;` (keep the exported `setClassifyTouch` as an override for tests). `insertTouchpointIfVisit` then classifies email / organic / other-paid correctly. Do not change what counts as a visit.

### B3. Browser: add-to-cart (inside `PIXEL_JS_TEMPLATE`, ES5 style, obey the template-literal rules above)
Add, after the `page_viewed` subscription, a literal `analytics.subscribe('product_added_to_cart', async function (event) { ... })` in try/catch that:
1. `var capture = await captureClicks(event);` (keeps last click fresh).
2. Reads from `event.data.cartLine` (Shopify standard event): `merchandise.id` (variant GID), `merchandise.product.id`, `quantity`, `cost.totalAmount.amount` + `cost.totalAmount.currencyCode`; fallback value = `merchandise.price.amount × quantity`. Strip non-digits from the GIDs. Every property access inside try/catch (missing → '').
3. Posts a lightweight body via a NEW `postFunnelEvent('atc', event, capture, extra)` (do NOT reuse `postEvent` — that hashes PII and builds checkout fields): `{ shop, event: 'atc', event_id: String(event.id || ''), client_id: event.clientId || '', product_id, variant_id, quantity, value, currency, click_id_type, click_id, click_ts, fbclid: _fbclid, utm_json (from current URL params, same shape as postEvent), referrer_host, landing_path, source_url, last_touch_json: JSON.stringify(_lastTouch || {}), user_agent, consent_marketing, consent_analytics }`. Same `fetch(POST_URL, { method:'POST', keepalive:true, headers, body })` + one 2 s retry as `postEvent`. Must not touch `_lastPostTime` or the page_viewed throttle. No PII fields.
4. Also extend the existing `postEvent` body (additive) with `value` and `currency` taken from `checkout.totalPrice.amount` / `checkout.totalPrice.currencyCode` (try/catch, '' when absent) so the server can record IC value.
Add a version comment line `// R78: adds product_added_to_cart + checkout value` at the top of the template. Existing pixel tests (`test/r34-tracking-pixel.test.js` L608-L651, `test/r52-click-capture.test.js` L207) must still pass; the served JS must contain `analytics.subscribe('product_added_to_cart'`.

### B4. Server (`handlePixelPost`)
- Before the "checkout_token or order_id is required" 400, let `eventName === 'atc'` through (no token needed).
- Rate limit ATC with its OWN key `<slug>:<client_id or ip>:atc` (never starve page_viewed); over the limit → 429 as today. The CORS block is unchanged and applies to ATC too.
- For `atc`: after CORS, call exported `insertFunnelEvent(db, store, incoming)` inside try/catch, then `return res.json({ ok: true })`. **Do not** write `tracking_pixel_events` or identities for ATC.
- For `checkout_started`: after the existing successful insert/update (in its own try/catch, never blocking the response), call `insertFunnelEvent` with `event: 'ic'`, `event_id = checkoutToken` (skip if the token is empty), `value/currency` from body `value`/`currency`.
- `insertFunnelEvent(db, store, incoming)`: idempotent (`INSERT OR IGNORE` on the unique index; return `{ inserted: boolean }`). Resolve the touch with exported pure `resolveFunnelTouch(body)` → `{ channel, click_type, click_id, utm_source, utm_medium, utm_campaign, utm_content, utm_term, utm_id, referrer_host, landing_path }` with this precedence:
  1. The event's own signals: click id (`click_id` + `click_id_type`, or `fbclid` → type `fbclid`), any non-empty field in `utm_json`, or an EXTERNAL `referrer_host` (reuse the `isExternalReferrer` logic: not checkout.shopify.com, not the store's own domains).
  2. Else the parsed `last_touch_json` (`utm.*`, `click_type`, `click_id`, `referrer_host`, `landing_path`). Checkout pages carry no UTMs, so IC/ATC mid-session rely on this.
  3. Else empty → channel 'direct'.
  Channel = `_classifyTouch({ click_type, click_id, utm_source, utm_medium, referrer_host })`. Clean every UTM value: trim, ≤200 chars, and treat values containing a curly brace (unreplaced macros such as `{{campaign.id}}`) as ''.
  `ts = Date.now()`, `created_at = new Date().toISOString()`, numeric fields coerced, `quantity` ≥ 0.

### B5. One-time reclassify of existing touchpoints (in `funnelMaintenance.js`, Part E file)
`reclassifyTouchpoints(db, { batch = 2000 })`: marker `metrics_backfill_state.key = 'r78_touchpoint_channels'`. Walk `tracking_touchpoints` by `id` in batches, recompute `classifyTouch({ click_type, click_id, utm_source, utm_medium, referrer_host })`, `UPDATE` only rows whose channel changed, `await` a macrotask tick between batches (`await new Promise(r => setTimeout(r, 0))`) so the event loop is not blocked, then write the marker. Do NOT recompute historical order attribution.

---

## PART C: Winning campaign / ad set / ad on every order

### C1. Schema (`schema.js`, AFTER the `tracking_order_attribution` CREATE block ~L416-L440)
```js
addColumnIfMissing('tracking_order_attribution', 'attr_campaign', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('tracking_order_attribution', 'attr_adset', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('tracking_order_attribution', 'attr_ad', "TEXT NOT NULL DEFAULT ''");
addColumnIfMissing('tracking_order_attribution', 'attr_v', 'INTEGER NOT NULL DEFAULT 0'); // 1 = attr_* computed (even if empty)
// plus: CREATE INDEX IF NOT EXISTS idx_order_attr_ts ON tracking_order_attribution(store_slug, order_ts)
```

### C2. Derivation (`attribution.js`)
Export pure `deriveAttrFields(touch, channel)` where `touch` has `utm_source/utm_medium/utm_campaign/utm_content/utm_term/utm_id` OR the pixel-JSON shape `{ utm: {source, medium, campaign, content, term, id} }` (accept both). Mapping by `channel`:
- `google` (account Tracking Template sets `utm_campaign={campaignid}`, `utm_content={adgroupid}`): `campaign = utm_campaign`, `adset = utm_content`, `ad = ''`.
- `meta` (Meta Launch sets `utm_campaign` = campaign id, `utm_term` = ad set id, `utm_content` = ad id): `campaign = utm_campaign || utm_id`, `adset = utm_term`, `ad = utm_content`.
- everything else: `campaign = utm_campaign`, `adset = utm_term`, `ad = utm_content`.
Same cleaning as B4 (trim, ≤200, macro placeholders → ''). Returns `{ attr_campaign, attr_adset, attr_ad }`.

In `attributeOrder` pick the winning touch: (1) the touch `t` selected by the paid loop (capture it as `winner`), (2) else the last element of `path` (last click, no paid touch in window), (3) else `pixelRow?.last_touch_json` parsed. Use the winning touch's channel (`lastPaidChannel` for 1, `lastClickChannel` otherwise). Add `attr_campaign, attr_adset, attr_ad` to the returned object; the `shop_app` override branch returns three empty strings. Existing return fields stay identical.
In `attributeAndStore` add the three columns + `attr_v = 1` to the INSERT and to the `ON CONFLICT DO UPDATE SET` list.

### C3. Backfill (`funnelMaintenance.js`)
`backfillOrderAttribution(db, { slug, batch = 500, limit })` (idempotent; processes only `attr_v = 0` rows, newest first, in a transaction per batch, yielding a macrotask between batches):
- `last_paid_ts > 0`: find the touch with `SELECT * FROM tracking_touchpoints WHERE store_slug = ? AND ts = ? ORDER BY (channel = ?) DESC, id LIMIT 1` (binding `last_paid_ts` and `last_paid_channel`) → `deriveAttrFields(row, last_paid_channel)`. (`path_json` has no UTMs, so go to the touchpoint table.)
- else: parse `last_touch_json` → `deriveAttrFields(json, last_click_channel)`.
- Nothing found → three empty strings. **Always set `attr_v = 1`** so the row is never reprocessed.
Returns `{ processed, with_campaign }`. Re-running finds nothing to do.

---

## PART D: Meta + Google campaign / ad set / ad daily tables and syncs

### D1. Tables (`schema.js`)
Both tables identical:
```sql
CREATE TABLE IF NOT EXISTS metrics_meta_entities_daily (   -- and metrics_google_entities_daily
  store_slug TEXT NOT NULL,
  date TEXT NOT NULL,                 -- YYYY-MM-DD in the ad account's day
  level TEXT NOT NULL,                -- 'campaign' | 'adset' | 'ad'   (Google: campaign | ad_group -> 'adset' | ad_group_ad -> 'ad')
  entity_id TEXT NOT NULL,
  parent_id TEXT NOT NULL DEFAULT '', -- adset -> campaign id, ad -> adset id, campaign -> ''
  name TEXT NOT NULL DEFAULT '',
  spend REAL NOT NULL DEFAULT 0,      -- account currency
  clicks INTEGER NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  platform_conv REAL NOT NULL DEFAULT 0,    -- platform-reported purchases
  platform_value REAL NOT NULL DEFAULT 0,   -- platform-reported purchase value, account currency
  currency TEXT NOT NULL DEFAULT '',        -- account currency
  spend_store REAL,                         -- store currency, NULL when no FX rate
  store_currency TEXT NOT NULL DEFAULT '',
  platform_value_store REAL,                -- store currency, NULL when no FX rate
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_meta_entities_key ON metrics_meta_entities_daily(store_slug, date, level, entity_id);
CREATE INDEX IF NOT EXISTS idx_meta_entities_lvl ON metrics_meta_entities_daily(store_slug, level, date);
```
(Google: `idx_google_entities_key` / `idx_google_entities_lvl`. `store_currency` and `platform_value_store` are small deliberate additions to the owner's column list so R79/R80 never have to re-convert.)

### D2. `server/metrics/entities.js` (new)
Exports: `getStoreInfo(db, slug)`, `syncMetaEntities(db, slug, from, to, opts)`, `syncGoogleEntities(db, slug, from, to, opts)`, `metaPurchaseStats(row)`, `upsertEntityRows(db, table, rows)`. All sync functions return `{ ok, status, rows, levels: { campaign: {rows, error?}, ... } }` and **never throw**; one failing level is recorded in `levels[level].error` (redacted) and the other levels still run; each sync also writes its `metrics_sync_state` row.

**Meta (`syncMetaEntities`)** — token + `resolveMetaAdAccount` (Part A; missing → `status:'skipped', reason`). For each level call `fetchInsightsAll` (`method:'GET'`, `time_increment:'1'`, `time_range`, `limit:'500'`):
- campaign: `level=campaign`, fields `campaign_id,campaign_name,spend,clicks,impressions,actions,action_values,purchase_roas,account_currency` → `entity_id=campaign_id`, `parent_id=''`.
- adset: `level=adset`, fields add `adset_id,adset_name,campaign_id` → `entity_id=adset_id`, `parent_id=campaign_id`.
- ad: `level=ad`, fields add `ad_id,ad_name,adset_id,campaign_id` → `entity_id=ad_id`, `parent_id=adset_id`.
- `date = row.date_start`. `metaPurchaseStats(row)`: purchase type priority `['omni_purchase','purchase','offsite_conversion.fb_pixel_purchase']` — take the FIRST type present in `actions` for the count and in `action_values` for the value (never sum types: they overlap). If no value but `purchase_roas` has that type, value = `roas × spend`. Missing → 0.
- Convert like A2 (per account currency, `fetchFxRates` with `fxFetchImpl`): `spend_store`, `platform_value_store` (NULL when no rate). Upsert by the unique key (`ON CONFLICT … DO UPDATE` all value columns + `updated_at`).

**Google (`syncGoogleEntities`)** — `getAccount(db, slug)` missing / `enabled = 0` / no `customer_id` / `adsMockEnabled()` → `status:'skipped'`. `searchGaql` is injectable (`opts.searchGaqlImpl = searchGaql`, called as `(query, account, fetchImpl)`). Account currency = `account.ads_currency || 'CAD'`. Per level run TWO queries (window ≤ 31 days):
- campaign spend: `SELECT segments.date, campaign.id, campaign.name, metrics.cost_micros, metrics.clicks, metrics.impressions FROM campaign WHERE segments.date BETWEEN 'FROM' AND 'TO'`
- campaign purchases: `SELECT segments.date, campaign.id, segments.conversion_action_category, metrics.conversions, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN 'FROM' AND 'TO'` → keep only category `PURCHASE` (uppercase compare), sum per (date, id). If this query fails: log a warning, leave conv/value 0, set `levels[level].warning = 'purchases_unavailable'`.
- ad_group (stored as level `adset`): same with `FROM ad_group`, `ad_group.id, ad_group.name, campaign.id` → `parent_id = campaign.id`.
- ad_group_ad (level `ad`): `FROM ad_group_ad`, `ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group.id, campaign.id` → `parent_id = ad_group.id`; name falls back to 'Ad ' + id.
- **Performance Max / Shopping-only accounts**: PMax campaigns have no ad groups / ads, so those queries simply return no rows for them — that is NOT an error. If a level query throws, record it in `levels[level].error` and continue; the campaign level must still sync. Never fail the whole job because `ad_group` or `ad_group_ad` is empty or rejected.
- Row access must tolerate camelCase and snake_case (`row.campaign?.id`, `row.adGroup ?? row.ad_group`, `row.adGroupAd ?? row.ad_group_ad`, `metrics.costMicros ?? metrics.cost_micros`, `segments.conversionActionCategory ?? segments.conversion_action_category`). IDs → strings. `spend = cost_micros / 1e6`. Drop rows with zero impressions, clicks and spend.
- Convert account currency (CAD) → store currency per day exactly as A2 (`fetchFxRates` + `fxFetchImpl`), fill `spend_store` / `platform_value_store`, upsert.

**Windows & pacing:** the hourly job (A4) syncs yesterday + today. Chunk any longer range into ≤ 7-day windows for Meta (ad level can be large) and ≤ 31 days for Google. Sequential, never parallel across stores.

---

## PART E: Daily rollup + 120-day prune (new `server/tracking/funnelMaintenance.js`)

### E1. Table (`schema.js`)
```sql
CREATE TABLE IF NOT EXISTS tracking_funnel_daily (
  store_slug TEXT NOT NULL,
  date TEXT NOT NULL,                       -- store-local day
  channel TEXT NOT NULL DEFAULT '',
  utm_campaign TEXT NOT NULL DEFAULT '',
  utm_term TEXT NOT NULL DEFAULT '',
  utm_content TEXT NOT NULL DEFAULT '',
  sessions INTEGER NOT NULL DEFAULT 0,
  atc INTEGER NOT NULL DEFAULT 0,
  ic INTEGER NOT NULL DEFAULT 0,
  atc_value REAL NOT NULL DEFAULT 0,
  ic_value REAL NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (store_slug, date, channel, utm_campaign, utm_term, utm_content)
);
CREATE INDEX IF NOT EXISTS idx_funnel_daily_date ON tracking_funnel_daily(store_slug, date);
```
Raw UTM values only — mapping ids to campaign names happens later (R80). `atc_value`/`ic_value` stay in the event's own currency (each store sells in one currency).

### E2. `rollupFunnelDaily(db, slug, from, to)`
Store tz from `getStoreInfo`. Select raw `tracking_touchpoints` (sessions: each row = 1) and `tracking_funnel_events` with `ts` in [UTC midnight of from − 1 day, UTC midnight of to + 2 days) (covers any tz), bucket in JS with `dayInZone(new Date(ts).toISOString(), tz)`, keep only buckets in [from, to]. In ONE transaction: `DELETE FROM tracking_funnel_daily WHERE store_slug = ? AND date BETWEEN ? AND ?`, then insert the aggregates. Idempotent: running twice gives identical rows. Returns `{ days, rows }` and writes `metrics_sync_state` job `funnel_rollup`.

### E3. `pruneRawFunnel(db, { retentionDays = 120, now = Date.now() })`
For each store that has raw rows older than the cutoff: FIRST `rollupFunnelDaily` for the date range of those old rows (+1 day margin); only if that succeeded, `DELETE` rows with `ts < cutoff` from `tracking_touchpoints` and `tracking_funnel_events` for that store. If the rollup throws for a store, keep that store's raw rows and report the error. Never touch `tracking_funnel_daily` or `tracking_order_attribution` (attribution looks back 90 days, so 120 is safe). Returns per-store `{ rolled, deletedTouchpoints, deletedEvents }`; writes `funnel_prune` state. Make the rollup step injectable (`opts.rollupImpl`) so a test can force a failure.

### E4. Job (`startFunnelMaintenanceJob(db)` → `{ stop() }`)
Test guard; disabled with `FUNNEL_MAINTENANCE_CRON=0`. Boot (+60 s, once): `reclassifyTouchpoints` → `backfillOrderAttribution` (loop batches until none left) → `rollupFunnelDaily` for the last 120 days per store with raw data. Then hourly: roll up (today − 2 … today) per store; once per local day after 03:00 (track the last prune day in memory) run `pruneRawFunnel`. Every step in its own try/catch; one store/step failing never stops the rest. Wire into `server/index.js` start + `shutdown()`.

---

## PART F: Tests — new `test/r78-funnel-foundation.test.js`
Style: `node:test` + `node:assert/strict`, in-memory `DatabaseSync(':memory:')` with `ensureTrackingSchema`, `ensureAdsSchema` (`server/ads/schema.js`, for `fx_daily`/`ads_accounts`), `ensureMetaSchema` (`server/meta/schema.js`, for `meta_launch_settings`) and a minimal `stores` table + seeded store like `test/r34-tracking-pixel.test.js` `makeDb` / `makeFakeReq` / `makeFakeRes` / `pixelOpts`. `process.env.NODE_ENV = 'test'`. Temporarily set `META_ACCESS_TOKEN` in tests that need a token and restore it. Pre-seed `fx_daily` rows (or pass a failing `fxFetchImpl`) so nothing touches the network. Fake Meta transport: `fetchImpl = (url) => ({ ok: true, status: 200, json: async () => payload, headers: { get: () => null } })` routed on `level=` / `after=` in the URL.

Required cases:
1. **Meta spend (parsed JSON):** `fetchMetaSpend` with a fake transport returning `{ data:[{ date_start, spend:'12.50', clicks:'30', impressions:'900', account_currency:'USD' }] }` writes a `metrics_meta_spend_daily` row (`status:'ok'`). An HTTP-error transport (`ok:false, status:400, json:{error:{message:'bad'}}`) returns `status:'unavailable'` with the redacted message and does not throw. No token → `no_token`.
2. **Ad account fallback:** `resolveMetaAdAccount`: `meta_launch_settings.ad_account_id='123'` → `act_123`; already `act_123` stays; empty settings + PNL config null → ''; garbage → ''; the request URL contains exactly one `act_`.
3. **FX:** USD account → GBP store with seeded `fx_daily` (e.g. 0.80): row has `spend=12.5`, `currency='USD'`, `spend_store=10`, `store_currency='GBP'`, `fx_rate=0.8`; a day with no rate but an earlier one → carry-forward rate; no rate at all → `spend_store IS NULL` and `fx_missing_days` counted; same currency → rate 1. Backward compat: the old 6-column insert/select on the table still works; `loadMetaSpend` returns the new columns.
4. **Consumer:** the `/metrics/v1/:store` Meta sum (or a unit around the extracted expression) uses `spend_store` and adds `meta_fx_missing` when missing.
5. **Pixel ATC/IC:** `handlePixelPost` with `event:'atc'` and NO checkout_token/order_id → 200, one `tracking_funnel_events` row (`event='atc'`, product/variant ids, value, currency, channel from the body); same `event_id` posted twice → still one row; a different `event_id` → two; 429 after the ATC rate limit while `page_viewed` for the same client is unaffected; raw `email` still → 400; unknown shop → 404; no `tracking_pixel_events` row created for ATC. `checkout_started` with a token → one `ic` row with `event_id` = token and the body `value`; a repeat post → still one; `checkout_completed` creates no funnel row. `resolveFunnelTouch`: own gclid → `google`; own `utm_source=klaviyo` → `email`; checkout post with empty utm but `last_touch_json` holding a meta fbclid + UTMs → `meta` with campaign/adset/ad carried; nothing → `direct`; a `{{campaign.id}}` macro → ''.
6. **Classifier wiring:** a post with `utm_source=newsletter&utm_medium=email` and no click id creates a touchpoint with channel `email` (was 'direct' before); an external referrer → `organic`. `buildPixelJs('x')` contains `analytics.subscribe('product_added_to_cart'`, still contains the 5 original subscriptions, contains the `'atc'` event name, and contains no backtick character and no dollar-brace sequence inside the template body.
7. **Order attribution:** `deriveAttrFields` for google (campaign=utm_campaign, adset=utm_content, ad=''), meta (campaign/term/content → campaign/adset/ad; `utm_id` fallback), email, macros → ''. `attributeAndStore` with a path whose last paid touch is a Meta touch with UTMs → row has `attr_campaign/adset/ad` and `attr_v=1`; no paid touch → falls back to the last touch; empty path with `pixelRow.last_touch_json` → from the JSON; `shop_app` override → empty strings.
8. **Backfill:** insert legacy `tracking_order_attribution` rows with `attr_v=0` (one with `last_paid_ts` matching a touchpoint, one with only `last_touch_json`, one with nothing) → `backfillOrderAttribution` fills the first two, sets `attr_v=1` on all three; running again processes 0.
9. **Meta entities:** fake transport serving campaign/adset/ad levels, including a 2-page response (`paging.next` + `cursors.after`) → all rows upserted with the correct `parent_id` chain; `metaPurchaseStats` priority (omni_purchase wins, no summing), value from `action_values`, fallback from `purchase_roas × spend`; currency conversion into `spend_store`/`platform_value_store`; re-running with changed numbers updates in place (row count unchanged); one level throwing leaves the other levels written and reports the error.
10. **Google entities:** fake `searchGaqlImpl` returning camelCase rows for campaign / ad_group / ad_group_ad and a PURCHASE + a non-purchase category row (only PURCHASE counted); a snake_case variant parses identically; ad_group and ad_group_ad queries returning `[]` (PMax) → campaign rows written, status `ok`, no error; ad_group_ad query throwing → campaign + adset written, error recorded; purchases query failing → spend written, conv 0, warning; CAD → store conversion; mock/disabled/no-customer account → `skipped`; upsert idempotent.
11. **Sync orchestration:** `runMetricsSyncForStore` with Meta throwing and Google fine → Google rows still written and the result shows each job's status; `listSyncStores` unions the sources; the 30-day catch-up runs once (state row) and not again.
12. **Rollup:** seed touchpoints + funnel events across two days / two channels / two campaigns near a tz boundary (store tz `America/Los_Angeles` → events at 03:00 UTC belong to the previous local day) → `rollupFunnelDaily` gives the expected `sessions/atc/ic/atc_value/ic_value` per key; running twice yields identical rows (no doubling).
13. **Prune:** rows older than 120 days (touchpoints + events) are rolled up THEN deleted; recent rows untouched; `tracking_funnel_daily` retained; if the rollup is forced to throw for a store (`rollupImpl`), that store's raw rows are NOT deleted; `tracking_order_attribution` untouched.
14. **Reclassify:** old touchpoints stored as 'direct' with `utm_medium=email` → 'email' after `reclassifyTouchpoints`, marker written, second run is a no-op.
15. **Admin:** `mountMetricsSyncAdmin` on a tiny `express.Router` (see `test/metrics-api.test.js` for the pattern) — bad dates / range > 31 days / unknown job → 400; `GET /metrics/sync-status` returns counts.

Existing tests: run the whole suite; fix only genuine behaviour changes, most likely `test/r68-attribution.test.js`, `test/r68-meta-capi.test.js`, `test/r34-tracking-pixel.test.js`, `test/r52-click-capture.test.js`, `test/metrics-api.test.js` (touchpoint channels now classified; Meta spend now store currency). Update the expectation, never delete coverage.

## Docs
- New `docs/R78_FUNNEL_SETUP.md` (≤ 40 lines) with the owner's one-time steps and what R78 collects:
  1. After deploy, re-paste the updated pixel into EACH store's Shopify admin → Settings → Customer events → the MOAR custom pixel (source: `/pixel/moar-pixel.js?shop=<myshopify domain>` / the Tracking page snippet), Save, Connect.
  2. In EACH Google Ads account set the account-level Tracking Template `{lpurl}?utm_source=google&utm_medium=cpc&utm_campaign={campaignid}&utm_content={adgroupid}` (Admin → Account settings → Tracking). Meta Launch ads are already tagged; ads created by hand in Ads Manager need the same URL parameters (`utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.id}}&utm_term={{adset.id}}&utm_content={{ad.id}}`) or they show as "Meta, campaign unknown".
  3. Env: `METRICS_SYNC_CRON=0` and `FUNNEL_MAINTENANCE_CRON=0` disable the jobs (both default on). Manual sync: `POST /api/metrics/sync`; status: `GET /api/metrics/sync-status`.
- Short note in `docs/METRICS_API.md`: `channels.meta_spend` is now in store currency; new warning `meta_fx_missing`.

## Done when
- `env -u META_ACCESS_TOKEN npm test` passes (only the known `smoke.test.js` Shopify flake allowed) and `npm run build` passes.
- `fetchMetaSpend` has no `res.ok` / `res.json()`; with a token + ad account it fills `metrics_meta_spend_daily` including `spend_store`; `/metrics/v1/:store` `channels.meta_spend` is in store currency.
- Both new jobs start from `server/index.js`, stop in `shutdown()`, are inert under `NODE_ENV=test`, and one failing store/job never stops the others.
- `tracking_funnel_events`, `tracking_funnel_daily`, `metrics_meta_entities_daily`, `metrics_google_entities_daily`, `metrics_sync_state` exist with the exact unique indexes above; every schema change is additive and a second `ensureTrackingSchema` call is a no-op.
- ATC posts need no checkout token, are idempotent, and are rate-limited on their own key; IC rows are written on `checkout_started`; touchpoints now classify email / organic / other.
- `tracking_order_attribution` rows carry `attr_campaign/attr_adset/attr_ad`; legacy rows are backfilled once.
- Nothing under `src/`, `server/pnl/`, `compute.js`, `metaCapi.js` or `.env` was touched; no UI, no nav, no profit changes.

## Finish
Commit, `git push -u origin r78-funnel-foundation`, reply "Pushed r78-funnel-foundation" with a 6-line summary (A spend, B pixel, C attribution, D entities, E rollup/prune, F tests + any deviation). **STOP.** Do not merge or deploy.
