# R92 — Command Center & Attribution Overhaul (DB Snapshots, Accurate MTD/Profit, Minimal UI, Widget Feed)

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r92-command-center-attribution`.
- Push only that branch: `git push -u github r92-command-center-attribution`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens, `MCP_TOKEN`, `METRICS_API_TOKEN`, `COMPOSIO_API_KEY`, OAuth tokens or passwords. Never touch deploy config, Dockerfile, Railway or env settings.
- No real Composio, Google Ads, Shopify, Meta or ECB network calls in tests — inject fakes/mocks only.
- Additive DB changes only (`CREATE TABLE IF NOT EXISTS`, `addColumnIfMissing`). Never drop or wipe existing tables.
- Do not break existing `/metrics/v1/*` routes, existing `r79-command-center.test.js` / `r80-attribution-dashboard.test.js` contracts (update assertions only where behavior intentionally changes per this spec), or Customer Support / Tracking / Importer features.
- Surgical, clean code. Keep dark mode and the existing design tokens in `src/styles.css`. Stop after pushing.

## Goal & verified bugs to fix
An audit of production (`moarbrands.com`, Dec 17 2026) found:
1. **Attribution MTD is missing Dec 1–10:** `metrics_google_entities_daily` only syncs yesterday+today and never had a history backfill, so Attribution MTD shows ~half of Command Center's spend/orders and inflates ROAS.
2. **Command Center Channels panel ignores store timezone:** `server/metrics/channels.js` `channelRollups()` filters `order_ts` by UTC midnight instead of store timezone, putting late-evening Pacific orders into "Today" and drifting from the selected range.
3. **Profit breakdown on screen does not add up:** `CommandCenter.jsx`'s Profit Bridge hides payment fees and the media-buyer fee while subtracting refunds from already-net Sales (e.g., MTD lines subtract to $1,656 while Net Profit prints $1,089 — a $567 invisible gap). COGS is always a flat 33% estimate (`cogsResolver` is never wired), and `feeFixed = 0.21` is added in store currency (£0.21 on Adler Bay instead of USD $0.21 converted to GBP). Also Shop-app orders are excluded from totals without clarity.
4. **Slow & burning Composio:** `GET /api/command/summary` calls `fetchGaql()` (3 live Composio GAQL queries per store = ~9 queries) every 5 minutes or on every Refresh click (7.6–8.9s), re-reads Shopify disputes every 5 minutes, and auto-reloads every 60 seconds.
5. **Cluttered UI & duplicate reload buttons:** Command Center has both **Refresh** and **Sync now** buttons, mixes USD and GBP in the per-store table, shows zero-activity stores (Urban Parker), and Attribution has 11 noisy columns with most Google orders under `(no campaign)`.
6. **No phone-widget feed or Claude MCP reporting tool:** Need a <2 KB JSON endpoint and an MCP tool so Claude can pull today + MTD numbers anytime for a phone widget.

---

## Current code on main (verify line numbers after pulling, then build)

- `server/tracking/schema.js` — `ensureTrackingSchema(db)`: defines `metrics_shop_daily`, `metrics_backfill_state`, `metrics_meta_spend_daily`, `metrics_sync_state`, `metrics_meta_entities_daily`, `metrics_google_entities_daily`, `store_disputes`.
- `server/metrics/sources.js` — `fetchGaql()` (3 GAQL queries per store, 5-min in-memory cache), `fetchFxRates()`, `loadShopData()`, `loadDisputesForStore()`.
- `server/metrics/storeDays.js` — `buildStoreDays()`, `dateAdd()`, `dateRange()`, `daysBetween()`.
- `server/metrics/compute.js` — `computeDayFields()` (flat `cogsPct`, `feeFixed = 0.21` un-converted, `profit_est`).
- `server/metrics/commandSummary.js` — `buildCommandSummary()`, `parseCommandQuery()`, `resolveRange()`, `dayStartMs()`, `channelsFor()`.
- `server/metrics/commandRoutes.js` — mounts `GET /api/command/summary`.
- `server/metrics/channels.js` — `channelRollups()` (buggy UTC query), `loadMetaSpend()`.
- `server/metrics/attributionTable.js` — `buildAttributionTable()` (reads `metrics_google_entities_daily` directly, diverges from Command Center spend).
- `server/metrics/attributionRoutes.js` — mounts `GET /api/attribution/table`.
- `server/metrics/entities.js` — `syncGoogleEntities()`, `syncMetaEntities()`, `writeSyncState()`, `chunkRange()`.
- `server/metrics/syncJobs.js` — `runMetricsSyncForStore()`, `runMetricsSyncTick()`, `startMetricsSyncScheduler()` (called from `server/index.js`).
- `server/metrics/syncAdmin.js` — `POST /api/metrics/sync`, `GET /api/metrics/sync-status`.
- `server/metrics/routes.js` — `mountMetrics(app, db, deps)` (`/metrics/v1/*` protected by `METRICS_API_TOKEN` Bearer auth).
- `server/mcp/index.js` — Claude MCP connector (`POST /mcp/:token`, tools registered with `server.tool(...)`).
- `src/CommandCenter.jsx`, `src/AttributionPage.jsx`, `src/styles.css`.

---

## Implementation Plan (8 Pillars)

### 1. DB-backed daily snapshots (`metrics_daily_snapshot`) — instant <50 ms loads & minimal Composio usage
1. **Schema** (`server/tracking/schema.js` inside `ensureTrackingSchema`):
   Add `CREATE TABLE IF NOT EXISTS metrics_daily_snapshot` with primary key `(store_slug, date)`:
   - `store_slug TEXT NOT NULL`, `date TEXT NOT NULL` (YYYY-MM-DD in store timezone)
   - `currency TEXT NOT NULL`
   - `orders INTEGER NOT NULL DEFAULT 0`
   - `online_orders INTEGER NOT NULL DEFAULT 0`, `shop_app_orders INTEGER NOT NULL DEFAULT 0`
   - `gross_sales REAL NOT NULL DEFAULT 0` (pre-discount gross sales across included channels)
   - `discounts REAL NOT NULL DEFAULT 0`
   - `refunds REAL NOT NULL DEFAULT 0`
   - `chargebacks REAL NOT NULL DEFAULT 0`
   - `chargeback_fees REAL NOT NULL DEFAULT 0`
   - `net_revenue REAL NOT NULL DEFAULT 0` (exact: `gross_sales - discounts - refunds - chargebacks`)
   - `cogs REAL NOT NULL DEFAULT 0`, `cogs_is_estimate INTEGER NOT NULL DEFAULT 1`
   - `payment_fees REAL NOT NULL DEFAULT 0`, `fees_is_estimate INTEGER NOT NULL DEFAULT 1`
   - `mb_fee REAL NOT NULL DEFAULT 0`
   - `google_spend REAL NOT NULL DEFAULT 0` (in store currency)
   - `meta_spend REAL NOT NULL DEFAULT 0` (in store currency)
   - `net_profit REAL NOT NULL DEFAULT 0` (exact: `net_revenue - cogs - payment_fees - google_spend - meta_spend - mb_fee - chargeback_fees`)
   - `usd_fx_rate REAL` (1 for USD stores; store_currency → USD rate for that date)
   - `google_server_value REAL NOT NULL DEFAULT 0`, `meta_server_value REAL NOT NULL DEFAULT 0`
   - `google_clicks INTEGER NOT NULL DEFAULT 0`, `google_impressions INTEGER NOT NULL DEFAULT 0`
   - `provisional INTEGER NOT NULL DEFAULT 0`
   - `synced_at TEXT NOT NULL`
   - Add index `idx_metrics_daily_snapshot_slug_date ON metrics_daily_snapshot(store_slug, date)`.

2. **New snapshot module** (`server/metrics/snapshots.js`):
   - `fetchGoogleDailySpendSingleQuery(account, from, to, opts)`: **1** GAQL query per store per tick (not 3!):
     `SELECT segments.date, metrics.cost_micros, metrics.clicks, metrics.impressions FROM customer WHERE segments.date BETWEEN '${from}' AND '${to}'`.
   - `refreshDailySnapshots(db, slug, { from, to, deps, nowIso })`: computes and upserts `metrics_daily_snapshot` rows for `[from, to]` using:
     - Shop revenue from `metrics_shop_daily` (refreshing only today/yesterday if stale >15 min via existing Shopify helper when `makeGraphql` is available) — see Pillar 4 for exact channel/gross/discount/COGS/fee math.
     - Google spend from the single GAQL query (converted CAD → store currency via `fetchFxRates`), falling back to cached `metrics_google_entities_daily` campaign sum if Google Ads is unavailable.
     - Meta spend from `metrics_meta_spend_daily`.
     - Server values from `loadServerGoogle` / `loadServerMeta`.
     - Disputes/chargebacks from `store_disputes` (refreshing at most every 30 min, not every 5 min).
     - USD FX rate via `fetchFxRates(db, cfg.currency, 'USD', from, to)` (with carry-forward so weekends/today never return null).
   - `readSnapshots(db, slug, from, to)`: pure synchronous SQLite read.
   - `latestSyncedAt(db, slugs)`: returns the most recent `synced_at` across requested stores (or null).

3. **Background scheduler** (`server/metrics/syncJobs.js`):
   - Add `'daily_snapshot'` to `SYNC_JOBS`.
   - In `startMetricsSyncScheduler(db)`:
     - **Every 15 minutes** (and 30s after boot, non-blocking): refresh **today + yesterday** snapshots per store (1 Google Ads GAQL query per store).
     - **Every 60 minutes**: run the 7-day snapshot refresh + existing `meta_spend`, `meta_entities`, `google_entities`, `funnel_rollup` jobs.
   - One-time idempotent snapshot backfill (`metrics_backfill_state` key `'daily_snapshot_v1'`): on boot (after 60s, non-blocking), backfill snapshots from `2026-11-01` through today for all configured stores (chunked, never throws out of boot).

4. **Read-only DB serving for UI & Widget**:
   - `buildCommandSummary()` in `server/metrics/commandSummary.js` MUST read strictly from `metrics_daily_snapshot` (plus SQLite funnel/channel/sync-state tables). **Zero live Composio, Google Ads, or Shopify API calls on `GET /api/command/summary`**, even when switching range/store.
   - Remove the `nocache` path that triggered live GAQL/Shopify calls on `GET /api/command/summary`. (Keep `nocache` query param accepted as a no-op for backwards compatibility so nothing breaks.)
   - If `metrics_daily_snapshot` has no rows yet for a store (e.g. fresh test DB where tests inject `deps.buildStoreDays`), keep a clean fallback ONLY when `deps.buildStoreDays` is explicitly injected by legacy tests; in normal production requests, serve strictly from SQLite and return `synced_at: null` + warning `'snapshot_pending'` if a brand-new store hasn't synced yet.

---

### 2. Backfill Attribution history + shared spend truth
1. **One-time idempotent Google entities backfill** (`server/metrics/syncJobs.js` & `server/metrics/entities.js`):
   - Add `runGoogleEntitiesBackfill(db, slug, opts)` guarded by `metrics_sync_state` job `'google_entities_backfill'` (matching how `runMetaBackfill30` works).
   - Backfills `metrics_google_entities_daily` from `2026-11-01` through today in 31-day chunks (just 1–2 chunks per store). Wire into `runMetricsSyncForStore` when `catchUp` is true (same pattern as `runMetaBackfill30`).
   - Also expose a small CLI script `scripts/backfill-metrics.mjs` (idempotent, dry-run or live) to run both the Google entities backfill and `metrics_daily_snapshot` backfill from `2026-11-01` on demand.
2. **Rebuild order attribution for older orders** (`server/tracking/funnelMaintenance.js`):
   - Ensure the existing `backfillOrderAttributionV2` (or a small additive helper `backfillMissingCampaigns(db, slug)`) also backfills `attr_campaign` / `last_click_campaign` / `first_click_campaign` for orders in `tracking_order_attribution` that have a `gclid`/`gbraid`/`wbraid` or matching `tracking_touchpoints` row with a campaign or `gad_campaignid` / `utm_campaign`.
3. **Shared spend truth between Command Center and Attribution** (`server/metrics/attributionTable.js`):
   - For Google and Meta channel totals in `buildAttributionTable()`, read the canonical daily spend from `metrics_daily_snapshot` (same table Command Center uses) for the store + `[from, to]`.
   - If `metrics_google_entities_daily` campaign rows sum to less than `metrics_daily_snapshot.google_spend` (e.g., an older day before entity sync or a campaign without entity rows), add the exact difference into a clean `(unallocated spend)` child row under Google Ads so **channel spend and totals spend ALWAYS match Command Center to the penny** across Today, 7d, MTD, and 30d.
   - Do the same for Meta spend.
4. **History coverage warning**:
   - Query `MIN(order_ts)` from `tracking_order_attribution` for the store(s). If the selected `from` date is earlier than the earliest tracked order date (in store timezone), include a structured field `coverage_warning` (e.g., `"Tracked orders start 2026-12-10 — earlier days in this range have spend only"`) so the UI renders a subtle, clear banner instead of silently showing inflated/weird numbers.

---

### 3. Fix Channels panel timezone & date-range bucketing
- In `server/metrics/channels.js` `channelRollups(db, slug, from, to, timezone)`:
  - Widen the SQL `order_ts` scan by `-1 day` and `+2 days` (just like `attributionTable.js` lines 272–279), then filter every row strictly using `const day = dayInZone(new Date(row.order_ts).toISOString(), tz); if (day < from || day > to) continue;`.
  - Pass each store's `cfg.timezone` (not `sd.tz` or UTC) from `commandSummary.js` `channelsFor()`.
  - Verify that a Pacific order at `2026-12-17T03:58:07Z` (7:58 PM PT Dec 16) is bucketed under `2026-12-16` ("Yesterday"), NEVER `2026-12-17` ("Today"), and that 7d / MTD / 30d return distinct, range-accurate channel counts.

---

### 4. Honest, checkable profit breakdown + sales channel clarity
1. **Exact penny-reconciling profit math** (`server/metrics/snapshots.js` and `server/metrics/compute.js`):
   - Every single number in the Profit Bridge MUST reconcile to the penny:
     - `net_revenue = r2(gross_sales - discounts - refunds - chargebacks)`
     - `net_profit  = r2(net_revenue - cogs - payment_fees - google_spend - meta_spend - mb_fee - chargeback_fees)`
   - When converting to USD for All Stores or USD toggle, convert each component with the day's `usd_fx_rate` and compute `net_revenue` and `net_profit` from the rounded USD components (or sum per-day USD components) so the displayed USD breakdown ALSO adds up to the penny with zero rounding drift.
2. **Fix GBP/non-USD `$0.21` fixed fee bug**:
   - `cfg.feeFixed` ($0.21) is denominated in USD. For non-USD stores (e.g., Adler Bay in GBP), convert `feeFixed` from USD to store currency using `1 / usdFxRate` (or `fetchFxRates(db, 'USD', cfg.currency, ...)`, fallback `0.79` for GBP) before multiplying by `orders`.
3. **Real Shopify COGS when available, clear `(est.)` tag otherwise**:
   - Check `pnl_true_runs` (if an `ok` row exists for `(slug, date)` with actual COGS / SP fees) and `pnl_variant_costs` / Shopify order unit costs when available.
   - If real cost is available for the day, set `cogs_is_estimate = 0`; otherwise use `net_revenue * (cfg.cogsPctFallback ?? 0.33)` and set `cogs_is_estimate = 1`. Same for `fees_is_estimate`.
   - Expose `cogs_is_estimate` and `fees_is_estimate` booleans in `GET /api/command/summary` totals so the UI clearly tags estimated lines as `(est.)`.
4. **Sales channels clarity (Online Store + Shop App)**:
   - `metrics_shop_daily` already stores `online_net`, `returns`, `orders`, `discounts`, `gross_sales_pre_discount`, AND `shop_gross`, `shop_refunds`, `shop_orders`.
   - Include **all sales channels (Online Store + Shop App)** in `gross_sales`, `refunds`, `orders`, and `net_revenue` when `shop_gross` / `shop_orders` are present (treating null as 0), and expose `online_orders` + `shop_app_orders` in the summary so totals match Shopify's total sales.
   - Show a tiny, concise footnote under the Profit Bridge / table: `Includes Online Store + Shop App · refunds by refund date`.

---

### 5. One refresh control & zero jank
1. **Backend manual refresh with 60-second cooldown** (`server/metrics/syncAdmin.js`):
   - Add `POST /api/metrics/refresh` (on admin `api` router):
     - Enforces a **60-second cooldown** (in-memory timestamp per global/store). If called within 60s of the last refresh, returns `200 { ok: true, status: 'cooldown', retry_after_sec, synced_at }` without calling Composio/Shopify.
     - Otherwise kicks off a non-blocking background refresh of today + yesterday snapshots (1 GAQL query per store + shop day) and immediately returns `202 { ok: true, status: 'started', synced_at }` (or awaits only if `?wait=1` is passed in tests).
   - Return `synced_at` (from `metrics_daily_snapshot`, NOT `new Date().toISOString()`) in both `GET /api/command/summary` and `GET /api/attribution/table`.
2. **Frontend** (`src/CommandCenter.jsx` and `src/AttributionPage.jsx`):
   - **Remove the duplicate "Sync now" button** from `CommandCenter.jsx`.
   - Keep **ONE** subtle Refresh control showing `Synced Xm ago` (using `data.synced_at`, falling back to `Not synced yet`) + a single refresh icon button.
   - Clicking Refresh calls `POST /api/metrics/refresh`, disables the button for the 60s cooldown (showing a subtle tooltip/label like `Refreshing…` then re-fetching the fast DB endpoint after ~3s or polling once when `synced_at` advances).
   - **Remove the aggressive 60-second auto-reload interval** in `CommandCenter.jsx`. Only tick the relative `"Synced Xm ago"` label every 30s, and re-fetch the fast (<50ms) DB summary on tab visibility change if >5 minutes stale.
   - **Zero blanking / zero jank:** When switching range, store, model, or currency, keep the previous data rendered with a subtle `updating` opacity/dot indicator — never wipe the screen back to skeletons after initial load.

---

### 6. Minimal, compact, concise enterprise UI/UX (Command Center & Attribution)
Keep dark mode, square/tight macOS-like corners, crisp tabular numbers (`font-variant-numeric: tabular-nums`), mobile-friendly responsive layout, no wall-of-cards clutter.

1. **Command Center (`src/CommandCenter.jsx`)**:
   - **One compact top bar:** Range pills/DatePill (`Today`, `Yesterday`, `7D`, `MTD`, `30D`, `Custom`), Store selector (`All stores` or single store), Currency toggle (only when viewing a single non-USD store), and the single `Synced Xm ago` + Refresh button on the right.
   - **One clean 6-metric KPI strip:**
     1. **Net Revenue** (with sparkline)
     2. **Orders** (with AOV as compact subtitle, e.g. `AOV $70.39`)
     3. **Ad Spend** (Google + Meta subtitle)
     4. **Net Profit** (color-coded positive/negative + **Margin %** badge, plus `est.` tag if estimated)
     5. **MER** (`Net Revenue ÷ Ad Spend`, formatted `2.37x`)
     6. **Google Server ROAS** (with compact `Today · 3d · 7d` inline pills — removes the separate bulky ROAS cards row!)
   - **One unified Per-Store table** (when viewing All Stores, or compact store summary):
     - Columns: `Store`, `Net Revenue`, `Orders`, `Ad Spend`, `Net Profit`, `Margin`, `MER`, `Google ROAS`.
     - **All rows in USD by default** so columns are directly comparable, with each non-USD store's native figure rendered subtly underneath in smaller muted text (e.g., `$1,278.81` / `£987.77`).
     - **Hide zero-activity stores** (0 orders AND $0 spend in the selected range, e.g. Urban Parker) by default, with a tiny `Show inactive (1)` toggle link in the table header.
     - Clicking a store row switches scope cleanly without jank.
   - **Compact collapsible sections (collapsed by default):**
     - **Profit Bridge** — exact penny-reconciling table:
       `Gross sales` → `− Discounts` → `− Refunds` → `− Chargebacks` → **`= Net revenue`** → `− COGS (est.)` → `− Payment fees (est.)` → `− Google spend` → `− Meta spend` → `− Media buyer fee` → `− Chargeback fees` → **`= Net profit`**.
       Tiny footnote: `Includes Online Store + Shop App · refunds by refund date`.
     - **Channels** — clean horizontal bars using the fixed store-timezone + range-accurate numbers.
     - **Funnel** — compact single-row `Sessions → ATC → IC → Purchases` with conversion %.

2. **Attribution (`src/AttributionPage.jsx`)**:
   - **One compact top bar:** Range, Store, **Model switcher** (`Last Paid` / `Last Click` / `First Click`), Currency (for single non-USD store), and the single `Synced Xm ago` + Refresh button.
   - **Subtle coverage banner** if `data.coverage_warning` is present (e.g., MTD starting before tracked-order history).
   - **Compact summary strip:** `Spend`, `Attributed Revenue`, `Purchases`, `Server ROAS`, `CPA` (with Platform ROAS subtle subtitle).
   - **Clean 5-column default table:** `Name`, `Spend`, `Purchases`, `Revenue`, `Server ROAS`, `CPA`.
     - Add a subtle `More columns` toggle button to reveal `Clicks`, `CPC`, `Sessions`, `ATC`, `IC`, `Platform ROAS` on demand (persisted in `localStorage`).
     - Keep channel filter chips + search compact on a single slim sub-bar.
     - Group/collapse `(no campaign)` and `(unallocated spend)` cleanly at the bottom of each channel with muted styling and a clear tooltip explaining why (e.g. click-ID order without `utm_campaign`). Deduplicate repeated unmatched campaign names per store.
     - Remove the extra `Expand all` / `Collapse all` icon clutter from the main toolbar (or tuck a single compact toggle inside the table header).

---

### 7. Phone-widget JSON feed + Claude MCP tool
1. **HTTP Widget Endpoint** (`server/metrics/routes.js`):
   - Add `GET /metrics/v1/widget` inside `mountMetrics(app, db, deps)` (automatically protected by the existing `METRICS_API_TOKEN` Bearer auth and GET-only middleware).
   - Reads **only** from `metrics_daily_snapshot` (<50ms, zero external calls).
   - Returns compact **<2 KB** JSON:
     ```json
     {
       "synced_at": "2026-12-17T20:15:00.000Z",
       "currency": "USD",
       "today": {
         "revenue_usd": 48.53,
         "orders": 1,
         "ad_spend_usd": 90.21,
         "net_profit_usd": -67.38,
         "margin_pct": -1.3884,
         "mer": 0.54,
         "google_roas": 0.54
       },
       "mtd": {
         "revenue_usd": 6756.01,
         "orders": 96,
         "ad_spend_usd": 2855.49,
         "net_profit_usd": 1088.82,
         "margin_pct": 0.1612,
         "mer": 2.37,
         "google_roas": 2.09
       },
       "stores": [
         {
           "slug": "adler-house",
           "name": "Adler House",
           "currency": "USD",
           "today": { "revenue_usd": 0, "orders": 0, "ad_spend_usd": 69.75, "net_profit_usd": -76.73, "mer": 0, "google_roas": 0 },
           "mtd": { "revenue_usd": 5477.20, "orders": 74, "ad_spend_usd": 2111.41, "net_profit_usd": 1044.92, "mer": 2.59, "google_roas": 2.15 }
         }
       ]
     }
     ```
   - Exclude zero-activity stores only if `?active_only=1` is passed (default includes all configured stores; still stays well under 2 KB).
2. **Claude MCP Tool** (`server/mcp/index.js`):
   - Register a read-only tool `command_center_snapshot`:
     - Description: `"Command Center: read live DB-cached today + MTD revenue, orders, ad spend, net profit, MER and Google ROAS (all stores + per store) from metrics_daily_snapshot. Fast, zero external API calls."`
     - Params: `{ store: z.string().optional(), range: z.enum(['widget', 'today', 'yesterday', '7d', 'mtd', '30d']).optional() }` (default `'widget'` returns the exact widget payload; other ranges return a compact summary for that range).
     - Reads strictly from SQLite via the shared helper in `server/metrics/snapshots.js`.

---

### 8. Tests & Verification
Create `test/r92-command-center-attribution.test.js` covering:
1. **Snapshot penny-reconciliation math:** verify `gross_sales - discounts - refunds - chargebacks === net_revenue` and `net_revenue - cogs - payment_fees - google_spend - meta_spend - mb_fee - chargeback_fees === net_profit` to the penny in both native currency and USD.
2. **GBP `$0.21` fixed fee conversion:** verify Adler Bay converts USD `$0.21` per order using the day's FX rate instead of charging £0.21, and verify `cogs_is_estimate` flips to `0` when actual cost exists.
3. **Single GAQL query per store:** verify snapshot refresh invokes `searchGaql` exactly **1 time** per store (not 3), and `GET /api/command/summary` invokes `searchGaql` and `makeGraphql` **0 times**.
4. **Store-timezone Channels bucketing:** order at `2026-12-17T03:58:07Z` for `adler-house` (`America/Los_Angeles`) appears in `2026-12-16` ("Yesterday"), NOT `2026-12-17` ("Today"), and 7d vs MTD return distinct counts.
5. **Shared spend parity & coverage warning:** `GET /api/command/summary?range=mtd` and `GET /api/attribution/table?range=mtd&store=all` report the **exact same** total spend even when `metrics_google_entities_daily` is missing earlier days; `coverage_warning` is returned when `from` precedes `MIN(order_ts)`.
6. **60-second refresh cooldown:** calling `POST /api/metrics/refresh` twice within 60s triggers sync once and returns `status: 'cooldown'` on the second call.
7. **Widget endpoint & MCP tool:** `GET /metrics/v1/widget` rejects missing/wrong bearer token (401), returns 200 with valid `METRICS_API_TOKEN`, payload is **< 2048 bytes**, has `synced_at`, `today`, `mtd`, `stores`; `command_center_snapshot` MCP tool returns the same DB-cached numbers without external calls.

## Done-when checklist
1. Run `TZ=UTC npm test` — all tests pass (note: the 3 known env-dependent tests — disconnected Shopify candidate-to-job, go-live blocked without token, and R85 setup test when `META_ACCESS_TOKEN` is set — may fail if env differs; zero new failures, and all R79/R80/R92 tests MUST pass).
2. Run `npm run build` — Vite production build succeeds cleanly with zero errors.
3. Restore any dirty `tmp/*.png` if created by tests (`git checkout -- tmp/` if needed).
4. Commit cleanly on `r92-command-center-attribution`, run `git push -u github r92-command-center-attribution`, and stop with a short summary ending in **"pushed"**.
