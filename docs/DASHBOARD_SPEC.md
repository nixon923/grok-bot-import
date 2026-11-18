# Ads Performance dashboard: build spec

**For:** Claude Code, building on the `dashboard` branch.
**Owner:** Tony (CTO). Tony reviews, runs it live, merges and deploys. You don't.
**Read first:** `CLAUDE.md` at the repo root. Everything there still applies. Where this spec is stricter, follow this spec.

---

## 0. Rules for this build (non-negotiable)

1. **Work only on the branch `dashboard`.** Create it from `origin/main`. Never commit to `main`, never merge into `main`, never push `main`. For this task, this overrides the "Git / Origin" section of `CLAUDE.md`.
2. **Never force-push.** No `--force`, no `--force-with-lease`, no history rewrites of pushed commits.
3. **Additive only.**
   - New tables only, through a new `ensureAdsSchema(db)`. Don't add, drop or rename columns on existing tables.
   - Don't change import, Spy, My Feeds, 1688 Finds, pricing, copy or image behaviour.
   - You may edit these existing files only, and only in the small ways listed in §3.1: `server/app.js`, `server/index.js`, `server/db.js`, `src/App.jsx`, `src/Shell.jsx`, `src/styles.css` (append at the end), `.env.example` (append) and `.gitignore` (append).
4. **No new npm dependencies.** Express, React and `node:sqlite` already cover this. CSV is hand-written. Screenshots use Playwright, installed with `--no-save` (see §11).
5. **Tests.** `npm test` must stay green after every commit. All the existing tests must keep passing unchanged. Add new tests under `test/ads-*.test.js`.
6. **Commits.** Make them small and often, at least one per milestone, with clear messages that start with `Ads:`. Push the branch after each milestone: `git push -u origin dashboard`.
7. **Secrets.** Never print, log, commit or return secrets: `COMPOSIO_API_KEY`, Shopify tokens, `.env`. The API may only say `composio_key_set: true/false`.
8. **Shopify safety.** Never set a product to Active and never delete a product. The only product status write allowed is `draft`. Enforce this in code and prove it with a test (§12).
9. **Google Ads safety.** In v1 the app makes **no writes to Google Ads**. All Google Ads calls are reads (GAQL). Exclusion goes through a Shopify product metafield (§8.2).
10. **No Grok Bot or AI calls.** Everything here is deterministic code.
11. **Track progress.** Keep `docs/DASHBOARD_PROGRESS.md` up to date: the milestone you're on, what's done, what's next, and any decision you made. It lets a new session pick up where the last one stopped.
12. **Don't ask the user technical questions.** The user isn't technical. Make a sensible call, write it in `docs/DASHBOARD_PROGRESS.md` under "Decisions for Tony", and keep going.

---

## 1. What we're building

This is a new desk page, **Ads → Performance**. It shows one row per **parent Shopify product** (variants grouped) with Google Ads and Shopify numbers for a date range, plus the 7, 14 and 30-day blocks. From the page you can:

- **Set to Draft**, in bulk, through Shopify.
- **Exclude from campaigns**, in bulk, through a Shopify custom label that the campaign already excludes.
- Filter with comprehensive filters, built-in presets and your own saved filters.
- **Export CSV** with exactly the header of the Pythago export the user uses today.

It replaces the Pythago dashboard the user uses today. Screenshots of it are in `docs/screenshots/dashboard/reference-pythago-table.png` and `reference-pythago-filters.png`. **Copy their columns, density and filter set, not their look.** They're a light theme; ours stays dark, as in §9.

**Out of scope for v1:** Shop ads and other channels. Keep a `channel` column on every ads table (`'google'` for now) so v2 can add `'shop'`, `'meta'` and so on with no schema change.

### 1.1 Shops and accounts (real values)

| Store slug | Shop | Store currency | Google Ads customer | Ads currency | Notes |
| --- | --- | --- | --- | --- | --- |
| `adler-house` | `mijgiu-xs.myshopify.com` | USD | `5957841942` | CAD | Verified working through Composio on 2026-11-12 |
| `adler-bay` | (in Store Settings) | GBP | not known yet | not known yet | Configured later by Tony |

Two other customers, `6944978207` and `3923000754`, returned `PERMISSION_DENIED`. They're reached through a manager (MCC) login, so per-store config must allow another Composio connected account (§5.1).

---

## 2. How the numbers are defined

These definitions were checked against all 832 rows of the user's Pythago export (2026-10-13 to 2026-11-11). Match them exactly.

| Metric | Definition | Source |
| --- | --- | --- |
| **Cost** | Σ `metrics.cost_micros / 1e6` | Google, ads currency |
| **Impressions, Clicks** | Σ | Google |
| **Conv** | Σ `metrics.conversions` (fractional, 2 dp) | Google |
| **QTY** | Σ line-item `quantity` of the product's variants on orders created in the window | Shopify |
| **CV** (conversion value) | **Shopify revenue**: Σ line-item `discountedTotalSet.shopMoney` in the window. In Pythago, "Conversion Value" equals "Offline Revenue" in 832 of 832 rows. | Shopify, store currency |
| **Refunds** | Σ refund line `subtotalSet.shopMoney`, bucketed by refund date | Shopify, store currency |
| **CTR** | `clicks / impressions × 100`, 4 dp in the CSV, 2 dp in the UI | derived |
| **CPC** | `cost / clicks` | derived |
| **CPA** | `cost / QTY`, **Shopify quantity, not Google conversions**. It matched 832 of 832 rows. It's 0 or "—" when QTY is 0. | derived |
| **ROAS** | `CV(store cur) / Cost(store cur)`, using the unrounded sums. Example: 199.96 USD ÷ 103.68 USD = **1.93**. It's 0 when CV is 0 and there's spend, and "—" when there's no spend. | derived |
| **Google CV** | Σ `metrics.conversions_value`. Store it and show it only in the expanded row ("Google reports …"). It isn't in the CSV. | Google, ads currency |

- **Currency rule:** each money cell shows the **ads currency on top** and the **store currency below**.
  - Cost and CPC are native in the ads currency. Convert them to the store currency.
  - CV and Refunds are native in the store currency. Convert them to the ads currency for the top line.
  - Convert **per day** with that day's stored rate, then sum. Never convert a total with one rate.
- **Windows:** the range defaults to the **last 30 complete days ending yesterday**, in the ads account's time zone. The 7D, 14D and 30D blocks always end on the range's end date. The main columns (Cost through CPA) use the selected range.
- **Day bucketing:** Google rows use `segments.date`, which is already in the account time zone. Shopify orders and refunds are bucketed into days in the **shop's IANA time zone** (`shop.ianaTimezone`).
- **Variant grouping:** Google `segments.product_item_id` looks like `shopify_us_<productId>_<variantId>`. Parse it case-insensitively with `/^shopify_[a-z]{2}_(\d+)_(\d+)$/i`.
  - Rows that don't match go to an **Unmapped** bucket, kept per day.
  - Unmapped spend shows in the totals HUD so the account total always reconciles.
- **Status:** Shopify statuses are `ACTIVE`, `DRAFT`, `ARCHIVED` and `UNLISTED`. The UI shows Active, Draft, Archived and Unlisted. The CSV uses the uppercase Shopify value.

### 2.1 Golden numbers for tests

- **ROAS:** cost 147.76 CAD at an effective rate of 103.68/147.76 gives 103.68 USD. CV 199.96 USD gives ROAS **1.93**, CPA 147.76/4 = **36.94 CAD**, and CPC 147.76/187 = **0.79 CAD**.
- **CTR:** 187 clicks / 5,599 impressions = **3.3399**.
- **Live reconciliation (Tony's test):** account `5957841942` on 2026-11-10 returned **3,569 variant rows across 467 parents**, cost **153.76 CAD**, Google conversion value **173.54**, 183 clicks, 11,030 impressions. The sum of per-product rows plus Unmapped must equal the account totals.

---

## 3. Architecture

```
Composio REST (GAQL) ─┐
Shopify Admin GraphQL ─┼─> server/ads/sync.js ──> SQLite daily rows ──> server/ads/query.js ──> /api/ads/* ──> src/ads/*
Frankfurter FX ───────┘        (daily + Sync now)        (ads_*, fx_daily)        (aggregate per parent at query time)
```

- **The page never calls Composio, Shopify or the FX source on load.** It reads SQLite only. The only things that call out are sync and actions.
- **Scheduler:** `server/ads/schedule.js` follows the pattern in `server/spy/schedule.js`.
  - It's a no-op when `NODE_ENV === 'test'`, and off when `ADS_CRON=0`.
  - Every hour it checks each enabled account. If there's been no successful sync for "yesterday" yet (account time zone) and the local hour is 6 or later, it runs a sync.
  - On boot it waits 5 s. If an account is configured and has never synced, it runs the **30-day backfill**.
- **Sync for one store:**
  1. FX for missing dates.
  2. Google: re-pull the last `ADS_REPULL_DAYS` days (default 7), one GAQL call per day, because conversions arrive late. The backfill pulls 30 days the same way.
  3. Shopify products (snapshot).
  4. Shopify orders and refunds for the same days.
  5. Write an `ads_sync_runs` row with counts and `composio_calls`.
- **Upserts:** a re-pulled day replaces that day's rows for that store and channel, in one transaction.
- **One sync per store at a time.** Use an in-memory lock. A second "Sync now" returns the running run.
- **Budget:** about 7 Composio calls per store per day, roughly 210 a month, well inside the free 10k.

### 3.1 Allowed edits to existing files

| File | Change |
| --- | --- |
| `server/db.js` | `import { ensureAdsSchema } from './ads/schema.js'`, and one call `ensureAdsSchema(db)` at the end of `migrate()`, after `ensureIntakeSchema(db)` |
| `server/app.js` | `import { mountAds } from './ads/routes.js'`, and one line `mountAds(api, db)` inside `createApp`, next to the other `api.*` routes. It must come before `app.use('/api', api)` and use the same `api` router, so `requireAdmin` applies. |
| `server/index.js` | Start `startAdsScheduler(db)` and stop it in `shutdown()`, exactly like `spySchedule` |
| `src/App.jsx` | Add `'ads'` to `SECTIONS`, `ads: 'Performance'` to `titles`, and render `{section === 'ads' && <AdsPage route={route.parts} />}` |
| `src/Shell.jsx` | Add an **Ads** group (§9.1). Add `'ads'` to the `main` wide-class condition. Keep `LINKS` including it so the ⌘K palette finds it. Keep the `/api/queue/summary` polling untouched, because `test/fix-shell-badge.test.js` asserts on it. |
| `src/styles.css` | Append one block at the end that starts with `/* Ads performance */`. Don't edit any rule above it. |
| `.env.example` | Append the `ADS_*` and `COMPOSIO_*` names, with no values |
| `.gitignore` | Append `artifacts/` if you use it |

Everything else is new files:

```
server/ads/schema.js     ensureAdsSchema(db)
server/ads/composio.js   Composio REST client + GAQL helpers (mockable fetch)
server/ads/shopify.js    products/orders/refunds readers + setDraft + setExcluded (uses shopifyAdminFetch)
server/ads/fx.js         Frankfurter client + fx_daily cache
server/ads/sync.js       syncStore(db, slug, {days, backfill}), locking, run log
server/ads/query.js      aggregate rows, filters, sort, totals, windows
server/ads/csv.js        Pythago-exact CSV
server/ads/presets.js    built-in filter presets
server/ads/mock.js       fixture-backed fetch for ADS_MOCK=1 and tests
server/ads/routes.js     mountAds(api, db)
server/ads/schedule.js   startAdsScheduler(db)
src/ads/AdsPage.jsx      page shell: HUD, presets, table/cards, sheets
src/ads/AdsTable.jsx     desktop table
src/ads/AdsCards.jsx     mobile cards
src/ads/AdsFilters.jsx   filter sheet
src/ads/AdsSetup.jsx     account sheet (customer id etc.)
src/ads/money.js         two-line money formatting helpers
test/fixtures/ads/*.json small synthetic fixtures (no real secrets)
test/ads-*.test.js
scripts/ads-screenshots.mjs
```

---

## 4. Database (new tables only)

`server/ads/schema.js`, all `CREATE TABLE IF NOT EXISTS`:

```sql
CREATE TABLE IF NOT EXISTS ads_accounts (
  store_slug TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'google',
  customer_id TEXT NOT NULL DEFAULT '',                 -- digits only, e.g. 5957841942
  composio_connected_account_id TEXT NOT NULL DEFAULT '', -- ca_..., from Composio dashboard; not a secret
  composio_user_id TEXT NOT NULL DEFAULT '',             -- optional; falls back to env COMPOSIO_USER_ID
  login_customer_id TEXT NOT NULL DEFAULT '',            -- informational: the MCC id the connection uses
  ads_currency TEXT NOT NULL DEFAULT '',                 -- read from customer.currency_code on setup check
  ads_time_zone TEXT NOT NULL DEFAULT '',                -- customer.time_zone
  exclude_label_index INTEGER NOT NULL DEFAULT 4,        -- custom_label_N used for exclusion
  exclude_label_value TEXT NOT NULL DEFAULT 'exclude',
  roas_red_below REAL NOT NULL DEFAULT 1.5,
  roas_green_from REAL NOT NULL DEFAULT 3,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_synced_at TEXT NOT NULL DEFAULT '',
  last_synced_through TEXT NOT NULL DEFAULT '',          -- YYYY-MM-DD
  last_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (store_slug, channel)
);

CREATE TABLE IF NOT EXISTS ads_daily (          -- one row per variant per day
  store_slug TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'google', date TEXT NOT NULL,
  item_id TEXT NOT NULL, product_id TEXT NOT NULL DEFAULT '', variant_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  impressions INTEGER NOT NULL DEFAULT 0, clicks INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER NOT NULL DEFAULT 0, conversions REAL NOT NULL DEFAULT 0,
  conversions_value REAL NOT NULL DEFAULT 0, currency TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (store_slug, channel, date, item_id)
);
CREATE INDEX IF NOT EXISTS idx_ads_daily_product ON ads_daily(store_slug, product_id, date);

CREATE TABLE IF NOT EXISTS ads_shop_daily (     -- Shopify sales per variant per day (shop tz)
  store_slug TEXT NOT NULL, date TEXT NOT NULL, product_id TEXT NOT NULL, variant_id TEXT NOT NULL DEFAULT '',
  qty INTEGER NOT NULL DEFAULT 0, revenue REAL NOT NULL DEFAULT 0,
  refund_qty INTEGER NOT NULL DEFAULT 0, refunds REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL, fetched_at TEXT NOT NULL,
  PRIMARY KEY (store_slug, date, product_id, variant_id)
);

CREATE TABLE IF NOT EXISTS ads_products (       -- latest Shopify snapshot per parent product
  store_slug TEXT NOT NULL, product_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '', handle TEXT NOT NULL DEFAULT '', image_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '', product_type TEXT NOT NULL DEFAULT '', tags_json TEXT NOT NULL DEFAULT '[]',
  published_at TEXT NOT NULL DEFAULT '', price_min REAL, price_max REAL, compare_min REAL, compare_max REAL,
  variant_count INTEGER NOT NULL DEFAULT 0, excluded INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
  PRIMARY KEY (store_slug, product_id)
);

CREATE TABLE IF NOT EXISTS fx_daily (            -- never overwritten once written
  date TEXT NOT NULL, base TEXT NOT NULL, quote TEXT NOT NULL,
  rate REAL NOT NULL, rate_date TEXT NOT NULL, source TEXT NOT NULL, fetched_at TEXT NOT NULL,
  PRIMARY KEY (date, base, quote)
);

CREATE TABLE IF NOT EXISTS ads_sync_runs (
  id INTEGER PRIMARY KEY, store_slug TEXT NOT NULL, channel TEXT NOT NULL DEFAULT 'google',
  kind TEXT NOT NULL,              -- daily | backfill | manual
  started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL,  -- running | ok | error
  days TEXT NOT NULL DEFAULT '', rows_ads INTEGER NOT NULL DEFAULT 0, rows_shop INTEGER NOT NULL DEFAULT 0,
  composio_calls INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS ads_saved_filters (
  id INTEGER PRIMARY KEY, store_slug TEXT NOT NULL DEFAULT '', name TEXT NOT NULL,
  filters_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ads_actions (         -- audit log of every write
  id INTEGER PRIMARY KEY, store_slug TEXT NOT NULL, product_id TEXT NOT NULL,
  action TEXT NOT NULL,            -- draft | exclude | include
  dry_run INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
```

- **Seed:** when `ads_accounts` has no row for `adler-house`, insert `adler-house / google / customer_id 5957841942 / ads_currency CAD`. Seed nothing else.
- **Built-in presets** live in code (`presets.js`), not in the DB, so they can't be deleted.

---

## 5. Data sources

### 5.1 Google Ads through Composio (server-side REST, *verified from docs*)

- **Endpoint (REST API v3.1):** `POST https://backend.composio.dev/api/v3.1/tools/execute/{tool_slug}`
- **Auth header:** `x-api-key: ${COMPOSIO_API_KEY}`
- **Tool:** `GOOGLEADS_SEARCH_STREAM_GAQL`. Its input schema, read on 2026-11-12, is `query` (required), `customer_id` and `summary_row_setting`.

```js
// server/ads/composio.js
const BASE = process.env.COMPOSIO_BASE_URL || 'https://backend.composio.dev/api/v3.1';
async function execute(slug, args, account, fetchImpl = fetch) {
  const body = { arguments: args };
  if (account.composio_connected_account_id) body.connected_account_id = account.composio_connected_account_id;
  const userId = account.composio_user_id || process.env.COMPOSIO_USER_ID || '';
  if (userId) body.user_id = userId;
  const res = await fetchImpl(`${BASE}/tools/execute/${slug}`, {
    method: 'POST',
    headers: { 'x-api-key': process.env.COMPOSIO_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  // 200 => { data, error, successful, log_id }. 4xx => { error: { message, code, slug, status, suggested_fix } }
  if (!res.ok) throw adsError(json?.error?.message || `Composio ${res.status}`, json?.error?.slug);
  if (!json.successful) throw adsError(json.error || 'Composio call failed', 'TOOL_ERROR');
  return json.data; // SEARCH_STREAM: { results: [...], fieldMask, requestId, ... }
}
```

The daily query was verified live on 2026-11-12. Run it once per day:

```sql
SELECT segments.product_item_id, segments.product_title, metrics.cost_micros, metrics.clicks,
       metrics.impressions, metrics.conversions, metrics.conversions_value
FROM shopping_performance_view
WHERE segments.date = 'YYYY-MM-DD'
```

- **Arguments:** `{ query, customer_id: '5957841942' }`
- **Row shape:**
  - Expect Google Ads REST JSON in camelCase: `{ segments: { productItemId, productTitle }, metrics: { costMicros, clicks, impressions, conversions, conversionsValue } }`.
  - Numbers may come back as strings, for example `costMicros: "1234567"`.
  - **The parser must accept camelCase and snake_case and coerce strings to numbers.** Write a test for both shapes.
- **Zero-impression spend:** do not filter `impressions > 0`. Google can report a click and cost with 0 impressions (for example 2026-11-11: one click and 2.49 CAD). That spend is in the account total, and dropping it made the item pull fail the check. GAQL also rejects parentheses in WHERE, so an OR activity filter is not used — both the item query and the account-total check filter only by date.
- **Setup check (read-only, also one call each):**
  - `SELECT customer.currency_code, customer.time_zone, customer.descriptive_name FROM customer`. Store `ads_currency` and `ads_time_zone`.
  - `SELECT campaign.id, campaign.name, campaign.advertising_channel_type, campaign.status FROM campaign WHERE campaign.status = 'ENABLED'`. This shows whether campaigns are PMax (`PERFORMANCE_MAX`) or Standard Shopping (`SHOPPING`).
  - `SELECT segments.product_custom_attribute4, metrics.impressions FROM shopping_performance_view WHERE segments.date DURING LAST_30_DAYS`. This warns if `custom_label_4` already holds other values. Use the configured index.
  - **Exclusion rule present?** For PMax, run `SELECT asset_group.name, asset_group_listing_group_filter.type, asset_group_listing_group_filter.case_value.product_custom_attribute.index, asset_group_listing_group_filter.case_value.product_custom_attribute.value FROM asset_group_listing_group_filter WHERE campaign.status = 'ENABLED'` and look for `type = UNIT_EXCLUDED` with value `exclude`. For Standard Shopping, query `ad_group_criterion.listing_group.*` with `ad_group_criterion.negative = TRUE`. Show the result as "Exclusion rule: found in N of M campaigns" or "missing". *These two queries are drafted from Google's resource docs and not run yet. Tony validates them live.*
- **Error mapping:**
  - `PERMISSION_DENIED` → "This Google login can't open account {id}. Use the connection that has access (often a manager account) in Ads settings."
  - A missing key → "COMPOSIO_API_KEY is not set on the server."
- **Manager accounts:** the Composio tool schema has **no `login_customer_id` argument**. To reach accounts behind a manager, create a Composio connection for the Google login that has access, then put its `connected_account_id` on that store's row. `login_customer_id` is stored for display only.

### 5.2 Shopify (Admin GraphQL, existing auth)

- **Auth and calls:** use `shopifyAdminFetch(db, store, url, init)` and `getShopifyAccessToken` from `server/shopifyAuth.js`. Use the same Admin API version string that `server/shopify.js` uses (`2024-10` today) so a later bump covers both. Don't import the non-exported `graphql()` from `shopify.js`. Write a small local helper in `server/ads/shopify.js`.
- **Scopes:** the import flow needs `write_products`. The dashboard also needs **`read_orders`**. **Don't change `REQUIRED_SCOPES`**, because that would break import checks. Add `ADS_REQUIRED_SCOPES = ['read_orders']` in `server/ads/shopify.js` and show "Shopify needs read_orders for sales numbers" in the page's setup sheet when it's missing. Tony adds the scope to the Shopify app.
- **Shop:** `{ shop { ianaTimezone currencyCode } }`
- **Products:** paginate `products(first: 100, after: $cursor)` and select:
  - `legacyResourceId title handle status productType tags publishedAt`
  - `featuredImage { url }`
  - `priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount } }`
  - `compareAtPriceRange { minVariantCompareAtPrice { amount } maxVariantCompareAtPrice { amount } }`
  - `variantsCount { count }`
  - `metafield(namespace: "mm-google-shopping", key: "custom_label_4") { value }`, using the configured index

  If a field doesn't exist in the pinned API version, fall back sensibly and note it in PROGRESS. `excluded = metafield value === exclude_label_value`.
- **Orders:**
  - Paginate `orders(first: 50, query: "updated_at:>='<from>T00:00:00Z'")` and select `createdAt test cancelledAt`.
  - Line items: `lineItems(first: 100) { nodes { quantity product { legacyResourceId } variant { legacyResourceId } discountedTotalSet { shopMoney { amount currencyCode } } } }`.
  - Refunds: `refunds { createdAt refundLineItems(first: 100) { nodes { quantity subtotalSet { shopMoney { amount } } lineItem { product { legacyResourceId } variant { legacyResourceId } } } } }`.
  - Skip `test: true` orders.
  - Bucket line items by the order's `createdAt` day, and refunds by the refund's `createdAt` day, both in shop time.
  - Rebuild `ads_shop_daily` for the synced days only.
- **Throttling:** respect GraphQL `extensions.cost.throttleStatus` and back off on `THROTTLED`. `shopifyAdminFetch` already handles 401 re-mint.

### 5.3 FX: Frankfurter (ECB), free, no key (*verified with curl on 2026-11-12*)

- `https://api.frankfurter.app` now **301-redirects** to `https://api.frankfurter.dev/v1`. Call `.dev/v1` directly.
- **Range (one call per sync):** `GET https://api.frankfurter.dev/v1/2026-10-13..2026-11-11?from=CAD&to=USD` returns `{ base:"CAD", rates: { "2026-10-13": { "USD": 0.70219 }, … } }`. Weekend and holiday dates are **missing**.
- **Single day:** `GET https://api.frankfurter.dev/v1/2026-11-08?from=CAD&to=USD` returns `{ date:"2026-11-06", rates:{ USD:0.71092 } }`. A Sunday returns the previous business day.
- **Rule:** the rate for day D is the rate on D or, failing that, the most recent earlier business day.
  - Store a row for **every calendar day** with `rate_date` set to the business day used.
  - Write once with `INSERT OR IGNORE`, so **history never changes**.
  - Store both directions (CAD→USD and USD→CAD = 1/rate), or compute the inverse at query time from one row. Pick one and test it.
- **Same currency:** rate 1. Don't call the source.
- **No rate yet** (today, or an outage): use the latest stored rate, and mark the day `source = 'carry'` so a later sync can replace it. This is the **only** case where overwriting is allowed: a `carry` row may be replaced by a real one.
- **Tolerance:** Pythago's implied CAD→USD rates in its export were 0.697–0.706, about 1% lower than ECB. Our store-currency numbers will differ from Pythago by around 1%. That's expected; note it in PROGRESS.

### 5.4 Mock mode (build and test without any keys)

- **When it's on:** `ADS_MOCK=1`, or no `COMPOSIO_API_KEY` while `NODE_ENV !== 'production'`. It's **always off when `NODE_ENV === 'production'`**, following the same idea as `scripts/fixtureGuard.js`.
- **What it does:** `server/ads/mock.js` provides a `fetchImpl` that answers Composio, Shopify GraphQL and Frankfurter URLs from `test/fixtures/ads/`. The UI shows a small muted `Sample data` tag in the HUD whenever mock data is shown.
- **Fixtures:** create small, **synthetic** fixtures, with no real product names or IDs beyond the ones below. Aim for about 12 products, 40 variants and 30 days, with a mix of winners, losers, zero-spend products, one draft, one excluded and one range price.

`test/fixtures/ads/gaql-day.json` (shape example):

```json
{ "successful": true, "error": null, "log_id": "log_mock",
  "data": { "results": [
    { "segments": { "productItemId": "shopify_us_1001_2001", "productTitle": "Sample Quilted Vest - Black / M" },
      "metrics": { "costMicros": "3540000", "clicks": "6", "impressions": "185", "conversions": 0.5, "conversionsValue": 49.99 } },
    { "segments": { "productItemId": "SHOPIFY_US_1002_2010", "productTitle": "Sample Snow Boot - 9" },
      "metrics": { "costMicros": "1168000", "clicks": "1", "impressions": "14", "conversions": 0, "conversionsValue": 0 } },
    { "segments": { "productItemId": "custom_feed_123", "productTitle": "Unmapped thing" },
      "metrics": { "costMicros": "120000", "clicks": "0", "impressions": "3", "conversions": 0, "conversionsValue": 0 } }
  ] } }
```

Mock data must be generated from a fixed seed so screenshots are stable. Mock syncs must never write to the production volume. Tests use temporary `DATA_DIR`s, as the existing tests do.

---

## 6. API (all under the existing admin-gated `api` router)

| Method and path | Purpose |
| --- | --- |
| `GET /api/ads/accounts` | List accounts per store, including `composio_key_set`, `mock`, `last_synced_at`, `last_error` and currencies. Never includes secrets. |
| `PUT /api/ads/accounts/:store` | Set `customer_id`, `composio_connected_account_id`, `composio_user_id`, `login_customer_id`, `exclude_label_index`, `exclude_label_value`, ROAS thresholds and `enabled`. Validate digits-only IDs. |
| `POST /api/ads/setup-check/:store` | Run the read-only setup queries (§5.1) and the Shopify scope check, then return a checklist. |
| `POST /api/ads/sync/:store` | Body `{ days?: 1..30, backfill?: bool }`. Starts a sync and returns `{ run }`. Respond right away and let the client poll. |
| `GET /api/ads/sync/:store` | Latest runs plus whether one is running |
| `GET /api/ads/products` | Query `store, from, to, q, preset, filters (JSON), sort, dir, offset, limit≤200`. Returns `{ rows, total, matched, totals, currencies:{ads,store}, range:{from,to}, windows:{d7,d14,d30}, last_synced_at, mock }` |
| `GET /api/ads/export.csv` | Same query params. Exports **all matched rows** (no paging). `Content-Disposition: attachment; filename="performance-<store>-<from>_<to>.csv"` |
| `POST /api/ads/products/draft` | `{ store, ids:[productId], confirm:true }`. Sets status to `draft` only, as in §8.1. Returns per-id results. |
| `POST /api/ads/products/exclude` | `{ store, ids, excluded:true\|false, dry_run:true\|false }`, as in §8.2 |
| `GET/POST/PATCH/DELETE /api/ads/filters[/:id]` | User-saved filters. Built-ins are returned by GET with `builtin:true` and can't be changed. |

**Row shape:**

```js
{ product_id, title, image_url, variant_count, status, excluded, product_type, published_at,
  price_min, price_max, compare_min, compare_max,
  range: { cost_ads, cost_store, conv, qty, cv_store, cv_ads, refunds_store, refunds_ads, clicks, impressions,
           ctr, cpc_ads, cpc_store, cpa_ads, cpa_store, roas, google_cv_ads },
  d7:  { roas, cost_ads, cost_store, cv_ads, cv_store, impressions, clicks, ctr },
  d14: { … same … }, d30: { … same … } }
```

- **Aggregation:** do it in SQL per window, joining `ads_daily` to `fx_daily` on `date`. Merge with `ads_shop_daily` and `ads_products` in JS. 832 products by 30 days is small.
- **Which products appear:** every product in `ads_products`, plus any product that has ads rows but no snapshot (title from `ads_daily.title`, status "Unknown").
- **Totals:** `totals` covers all matched rows plus Unmapped.

---

## 7. Filters and presets

**Filter model** (one JSON object, also what saved filters store):

```js
{ q: '',                         // name, product ID or variant ID (variant -> parent)
  status: 'all' | 'ACTIVE' | 'DRAFT' | 'ARCHIVED' | 'UNLISTED',
  excluded: 'any' | 'yes' | 'no',
  window: 'range' | 'd7' | 'd14' | 'd30', // which block the metric ranges test
  roas:   { min, max },          // max is strict "<"
  spend:  { min, max },          // in STORE currency by default
  clicks: { min, max },
  cpc:    { min, max },          // store currency
  price:  { min, max },          // selling price; a range product matches if any part overlaps
  published: { from, to },       // YYYY-MM-DD, shop tz; drafts with no publish date fail any published filter
  product_type: [],              // multi-select from facets
  money: 'store' | 'ads' }       // which currency spend/cpc thresholds use; default 'store'
```

**Built-in presets** (`server/ads/presets.js`). Here "Active" always means status `ACTIVE` and **not excluded**:

| id | Chip label | Filters | Sort |
| --- | --- | --- | --- |
| `low-roas` | `$19+ · ROAS < 2` | status ACTIVE, excluded no, spend.min 19, roas.max 2 | spend desc |
| `active` | `Active` | status ACTIVE, excluded no | spend desc |
| `cpc-check` | `CPC check` | status ACTIVE, excluded no, spend.min 10 | cpc desc |

- **Saved filters:** "Save filter" in the sheet saves the current model under a name. Saved ones appear as chips after the built-ins.
- **Currency of "$19":** money thresholds default to the store currency (USD for Adler House). The sheet has a small `Store $ / Ads $` toggle. *Tony confirms with the user which currency Pythago's "$19" meant. Note it as a decision.*
- **Sort keys:** any column. Default spend desc.

---

## 8. Actions

### 8.1 Set to Draft (Shopify)

- **How:** `PUT /admin/api/<ver>/products/<id>.json` with `{ product: { id, status: 'draft' } }` through `shopifyAdminFetch`. This is the same REST style as `pushDraftProduct`.
- **Server guards:**
  - `setDraft()` hard-codes `'draft'` and takes no status argument.
  - The route rejects bodies that carry any `status` field.
  - Send at most 4 requests at once.
- **After success:** update `ads_products.status = 'DRAFT'` and write an `ads_actions` row.
- **UI:** select rows, then **Set to Draft**. A confirm `Sheet` opens: "Set 3 products to Draft? They leave your store and Google Shopping." with **Set to Draft** and **Cancel**. Then a toast: "3 set to Draft".
- **Never** offer "Set Active". To bring a product back, the user does it in Shopify.

### 8.2 Exclude from campaigns: decision and why

**Method:** set the Shopify product metafield **`mm-google-shopping.custom_label_4 = "exclude"`**, with the index and value configurable per store. Shopify's Google & YouTube channel sends it to Merchant Center as `custom_label_4`. **One time per campaign**, the campaign's listing groups exclude `custom_label_4 = exclude`.

**Why this over editing listing-group trees through Composio:**

1. Every click goes through the **Shopify path that already works** in this app. Writes through Composio's shared Google Ads developer token are **untested**, and might be blocked on this account.
2. It works the same for PMax and Standard Shopping, and survives campaign rebuilds.
3. Un-excluding is just changing the label. There's no fragile tree surgery for each product.
4. It's visible and reversible in Shopify admin.

- **Trade-off:** the Google channel syncs labels to Merchant Center in **hours, up to about 1–2 days**. The confirm sheet says so. To stop spend *now*, **Set to Draft** is the immediate option. A draft drops out of the feed.
- **Write:**

  ```graphql
  metafieldsSet(metafields: [{ ownerId: "gid://shopify/Product/<id>", namespace: "mm-google-shopping",
    key: "custom_label_4", type: "single_line_text_field", value: "exclude" }])
  ```

  Batch 25 per call. **To include again, set `value: "include"`.** Never delete the metafield. Check `userErrors`.
- **Dry run first:** the UI always calls `dry_run:true` first. The server returns exactly what it would write: per product, the current value → the new value, and a warning when the setup check found no exclusion rule in the campaigns. The confirm sheet shows that preview. Only **Confirm** sends `dry_run:false`.
- **After success:** set `ads_products.excluded`. Show the row's Exclude icon as on, with a small "syncing to Google" hint until a later setup check sees it. Write an `ads_actions` row.
- **One-time campaign rule (not built by Claude Code):** Tony does this with the user, either in the Google Ads UI or through Composio `GOOGLEADS_BATCH_MUTATE` with `asset_group_listing_group_filter_operation` for PMax, **running `validate_only: true` first**. This is the only Google Ads write in the whole plan, it happens once, and it's done by hand. The app's setup check only *reads* whether the rule exists.
- **Later (v2, optional):** an instant exclusion through Composio listing-group mutates with `validate_only`, then confirm. Not in v1.

---

## 9. UI: match the existing desk exactly

### 9.1 Placement

Add a third sidebar group under Products and above Settings in `src/Shell.jsx`:

```js
const ADS = [['ads', 'Performance', 'chart']];
// render: <p className="nav-label">Ads</p> + same <a> markup as PRODUCTS
```

- Add an `Icon` path named `chart`: a 16×16 stroke icon like the others, for example `'M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5'`.
- Add `ADS` to `LINKS` so the ⌘K palette finds it.
- **Why a new group:** Products is the import pipeline and Settings is configuration. Performance is a different job, so it gets its own one-item group.
- **Mobile:** it's the **same sidebar in the slide-in drawer** behind the menu button. **No bottom tab bar.**
- In the `Shell` component, `'ads'` should start with the sidebar open, like the other non-Spy sections. Add `'ads'` to the `main` `wide` condition so the table gets full width (`main.wide` is 1440px).

### 9.2 Look and feel rules

- **Base:** dark, compact, macOS. Use the CSS variables in `src/styles.css :root`: `--paper #0c0c0e`, `--card #161618`, `--ink #f5f5f7`, `--soft #b4b4ba`, `--line rgba(255,255,255,.08)`, `--pine #7ddea8`, `--gold #e4c27a`, `--oxblood #ff8b84`, `--yes #173526`, `--no #3a1d1c`, `--radius 12px` and `--header-h 44px`.
- **No blue borders, rings or glows.** Selected states use the neutral pattern in the block that starts `/* Neutral macOS selection` (`rgba(255,255,255,.1)` background plus `inset 0 0 0 1px rgba(255,255,255,.18)`). Don't use `--accent` for borders.
- **No hover links or underlines.** No `:hover` colour changes on text. Hover may only change a background (`rgba(255,255,255,.04)`) on desktop table rows.
- **Text style:** minimal text, sentence case, no explanatory paragraphs on the page.
- **Numbers:** `font-variant-numeric: tabular-nums` everywhere.
- **Reuse these classes and components instead of inventing new ones:**
  - **Page header:** the `spy2-head` / `spy2-title` / `spy2-icon` / `spy2-text` pattern from `src/SpyStore.jsx`. Use the title "Performance". The subline (`spy2-title p`) reads "832 products · synced 11 h ago", with the time-ago muted.
  - **Store switcher and presets:** `Seg` from `src/Sheet.jsx` (`.seg2`). Presets are a horizontally scrolling `.seg2` row with counts in `<small>`, like Spy's feed tabs.
  - **Filter sheet:** `Sheet` from `src/Sheet.jsx`. It's a bottom sheet on phones and a centred panel on desktop, using `.sheet2-label`, `.sheet2-actions` and `.sheet2-note`. The filter icon button with a dot when filters are active reuses `spy2-icon dot`.
  - **Selection bar:** reuse `.spy2-bar` (fixed bottom pill, `primary`/`ghost` buttons). Use the same long-press-to-select behaviour as `SpyStore.jsx` (`press`/`release`/`tap`) on mobile cards, and checkboxes on desktop rows.
  - **Toast:** `.spy2-toast`.
  - **Primary button:** `.spy2-primary` or `.spy2-bar .primary` (white on dark).
  - **Search input:** `.spy-search`.
  - **Big totals number:** `.count` / `.count-sub` (mono, 22px). Pythago's "Showing 25 of 832 products" becomes `832` with the muted sub "products".
  - **Empty and error states:** `.spy2-empty` and `.spy2-error`.
  - **API calls:** the `api()` helper from `src/api.js`. Never use bare `fetch('/api/…')`, because it would miss the admin header.

### 9.3 New CSS (append under `/* Ads performance */`)

Prefix every new class with `ads-`. Keep it to about 120 lines.

- **`.ads-table`:**
  - Full-width scroll container with `overflow: auto` and `max-height: calc(100vh - 160px)`. Use `border-collapse: separate; border-spacing: 0`, 12px text, row height 44px and `--line` row separators.
  - **Sticky header:** `position: sticky; top: 0`, background `rgba(12,12,14,.92)` plus `backdrop-filter: blur(20px)`, 11px uppercase `--soft` labels.
  - **Sticky first two columns** (checkbox and product) with `background: var(--paper)`.
  - Group headers **7D / 14D / 30D** over their 4 columns, in a muted 10px label row.
  - Sort indicator `▾/▴` in `--ink` on the active column. Clicking a header sorts.
- **`.ads-money`:** two lines in one cell. Top is ads currency in `--ink`. Bottom is store currency in a muted 11px `--soft` with parentheses, like the reference: `$38.14` over `($26.76)`. Format with `Intl.NumberFormat` using `currencyDisplay: 'narrowSymbol'`. The HUD shows a legend chip, for example `Ads CAD · Store USD`, so the identical `$` signs aren't confusing.
- **`.ads-roas`:** cell background tint plus text colour from the store thresholds. Show 2 dp.
  - **Red:** `roas < roas_red_below` (default 1.5). Background `var(--no)`, text `var(--oxblood)`.
  - **Yellow:** between the two thresholds. Background `#3a3424`, the same tint as `.pill.example`, with text `var(--gold)`.
  - **Green:** `roas ≥ roas_green_from` (default 3). Background `var(--yes)`, text `var(--pine)`.
  - **No spend:** muted `—` with no tint.
- **`.ads-status`:** a small pill based on `.pill` sizing. Active uses a `#1c3b2e` background with `#c9f3dc` text. Draft uses `#3a3424` with `var(--gold)`. Archived and Unlisted use neutral `#2a3140`.
- **`.ads-excl`:** a 26px round icon button with a circle-slash glyph. Off is muted `--soft` at 0.5 opacity. On is `--oxblood` with a `var(--no)` background. Clicking it toggles one product, through the dry-run → confirm flow.
- **`.ads-prod`:** a 32px rounded-6 thumbnail (`.thumb` style), then the name on one line with ellipsis (max 260px), then the ID in an 11px mono muted line, plus the variant count as a small `.seg2 small`-style count.
- **`.ads-card` (mobile ≤ 767px):**
  - The table hides and cards show as a vertical list with 2px gaps, like the mobile `.collection-tile`.
  - **Collapsed card:** 56px thumb, name, status pill, Exclude icon. Under that, one row of three metrics: **ROAS** (tinted chip), **Spend** (store currency, with ads currency small under it), and **CV**. Then a muted line: `Conv 2 · QTY 2 · CPC $0.84 · 31 clicks`.
  - **Tap** expands the card in place to a 3-column grid for **7D / 14D / 30D**: ROAS, Spend, CV and Impr, each two-line money. Then Price, Compare-at, CTR, CPA, Refunds, Published, and "Google reports CV $x".
  - **Long-press** enters select mode, as in Spy.
- **Desktop ≥ 768px:** the table.
- **No horizontal page scroll on phones.** Only the table container scrolls, sideways, on tablet widths.

### 9.4 Page layout, top to bottom

1. **Header (`spy2-head`):**
   - Title "Performance", with the subline "832 products · synced 11 h ago".
   - Right side: date-range button (`spy2-text`) showing `Oct 13 – Nov 11`.
   - Filter icon (`spy2-icon`, with a dot when active).
   - `Select` (`spy2-text`) on mobile only; desktop always shows checkboxes.
   - `⋯` menu (`spy2-icon`) with **Sync now**, **Export CSV** and **Ads settings**.
2. **Store `Seg`**, only when more than one store has an ads account: `Adler House · Adler Bay`.
3. **Totals HUD:** one compact row using `.count`.
   - Big `832` with "products".
   - Then muted pairs: `Spend $4,512 ($3,170)` · `CV $6,980` · `ROAS 2.20` (tinted) · `Unmapped $3.10` (only when > 0) · legend `Ads CAD · Store USD`.
   - `Sample data` tag in mock mode.
4. **Preset `Seg` row:** `All` · `$19+ · ROAS < 2` · `Active` · `CPC check` · …saved filters, with counts.
5. **Search** (`spy-search`): "Search name, product ID or variant ID".
6. **Table or cards.** Load 100 rows, then a **Show more** button (`.spy2-more`).
7. **Selection bar (`spy2-bar`):** `3 selected` · ghost `All` · `Exclude` · primary `Set to Draft`.
8. **Sheets:**
   - **Filters:** status `Seg`, excluded `Seg`, window `Seg` (`Range 7D 14D 30D`), then min/max number pairs for ROAS, Spend, Clicks, CPC and Price in a 2-column grid of small inputs styled like `.spy-search`. Then published from/to, product type multi-chips, the money `Seg`, and actions `Clear` / `Save filter` / primary `Show N`.
   - **Date range:** quick `Seg` with `7D 14D 30D` and `Custom` (two date inputs), limited to the days that are stored.
   - **Confirm Draft.**
   - **Confirm Exclude:** shows the dry-run preview list (thumb, name, `— → exclude`) and the sync-time note.
   - **Ads settings (`AdsSetup.jsx`):** customer ID, Composio connected account ID, optional user ID and manager ID, label index and value, ROAS thresholds, **Run setup check** (shows the checklist), and **Sync now** / **Backfill 30 days**. It shows `Composio key on server: set / not set`. There's no field for the key itself, because it lives only in env.
9. **Empty states:**
   - Not configured: "Connect Google Ads in Ads settings".
   - Never synced: primary **Sync now**.
   - No matches: "Nothing matches · Clear".

### 9.5 Columns (desktop, in this order)

| # | Header | Content |
| --- | --- | --- |
| 1 | ☐ | checkbox (sticky) |
| 2 | PRODUCT | thumb, name, ID, variant count (sticky) |
| 3 | STATUS | `.ads-status` |
| 4 | EXCL | `.ads-excl` toggle |
| 5 | PRICE | `$54.99` or `$54.99 – $59.99` |
| 6 | COMPARE | the same, or `—` |
| 7 | COST | money, two-line |
| 8 | CONV | 2 dp, trailing zeros trimmed (`2`, `1.5`) |
| 9 | QTY | integer |
| 10 | CV | money, two-line |
| 11 | REFUNDS | money, two-line, `—` when 0 |
| 12 | CLICKS | integer |
| 13 | CTR | `13.25%` |
| 14 | CPC | money, two-line |
| 15 | CPA | money, two-line |
| 16–19 | ROAS 7D · $ 7D · CV 7D · IMPR 7D | tinted ROAS, two-line money, two-line money, integer |
| 20–23 | ROAS 14D · $ 14D · CV 14D · IMPR 14D | same |
| 24–27 | ROAS 30D · $ 30D · CV 30D · IMPR 30D | same |
| 28 | PUBLISHED | `Oct 23, 2026` or `—` |

---

## 10. CSV export: Pythago-exact

- **Encoding:** UTF-8 with no BOM, `\n` line endings, and RFC-4180 quoting (quote fields containing a comma, quote or newline, and double embedded quotes).
- **Rows:** one per product row, in the current sort. The Unmapped row is not exported.
- **Header:** with `A` = ads currency and `S` = store currency, the header is exactly these 45 columns, in this order. For Adler House (`A=CAD`, `S=USD`) it must match the user's file byte for byte. Create `test/fixtures/ads/pythago-header.csv` containing this line with `A=CAD` and `S=USD` and a trailing newline. It's the golden test target.

```
Product Name,External ID,Status,Variant Count,Tags,Published At,Cost (30d) [A],Cost (30d) [S],Impressions (30d),Clicks (30d),CTR (30d),CPC (30d) [A],CPC (30d) [S],CPA (30d) [A],CPA (30d) [S],Conversions (30d),Conversion Value (30d) [S],Conversion Value (30d) [A],Offline Quantity (30d),Offline Revenue (30d) [S],Offline Revenue (30d) [A],Offline Refunds (30d) [S],ROAS (30d),Cost (14d) [A],Cost (14d) [S],Impressions (14d),Clicks (14d),CTR (14d),Conversion Value (14d) [S],Conversion Value (14d) [A],Offline Revenue (14d) [S],Offline Refunds (14d) [S],ROAS (14d),Cost (7d) [A],Cost (7d) [S],Impressions (7d),Clicks (7d),CTR (7d),Conversion Value (7d) [S],Conversion Value (7d) [A],Offline Revenue (7d) [S],Offline Refunds (7d) [S],ROAS (7d),Currency (Google Ads),Currency (Store)
```

Notes:

- The **30d** block uses the selected range, which is 30 days by default; 14d and 7d end on the range end. Keep the header text `(30d)` even for custom ranges, the way Pythago does.
- The order of `[S]` and `[A]` differs per metric: Cost is A then S, CV and Revenue are S then A. Copy it exactly.
- **External ID** is the Shopify product ID. **Status** is the uppercase Shopify value. **Tags** is Shopify tags joined with `, `. **Published At** is `YYYY-MM-DD` in shop tz, or empty.
- **Formats:**
  - Money: 2 dp.
  - Conversions: 2 dp (`3.00`).
  - CTR: percent with 4 dp (`3.3399`).
  - Impressions, Clicks and Quantity: integers.
  - ROAS: 2 dp, `0.00` when there's no spend.
  - CPA and CPC: `0.00` when the divisor is 0.
- "Conversion Value" and "Offline Revenue" carry the same Shopify revenue (§2). "Offline Quantity" is QTY.
- **Golden test:** the generated header for `CAD`/`USD` equals the fixture line. A synthetic row reproduces 147.76 / 103.68 / 3.3399 / 0.79 / 36.94 / 1.93.

---

## 11. Screenshots (required per milestone)

Write `scripts/ads-screenshots.mjs`, modelled on `scripts/screenshots.mjs`:

- Start the built app on a temporary `DATA_DIR` with `ADS_MOCK=1`, sync mock data, and drive Chromium through Playwright.
- Install Playwright **without saving it**: `npm i --no-save playwright && npx playwright install chromium`. Don't commit `package.json` or `package-lock.json` changes.
- Save PNGs to **`docs/screenshots/dashboard/`** and commit them so Tony can review. Keep each file under about 400 KB.
- Viewports: **390×844** (iPhone) and **1440×900** (desktop).

| File | What it shows |
| --- | --- |
| `m0-empty-1440.png`, `m0-drawer-390.png` | empty state; sidebar drawer open on phone showing **Ads → Performance** |
| `m2-table-1440.png` | full table, 30-day default, totals HUD, ROAS tints visible |
| `m2-table-scrolled-1440.png` | scrolled right to the 14D/30D blocks with the sticky product column |
| `m3-filters-1440.png`, `m3-filters-390.png` | filter sheet (centred panel / bottom sheet) |
| `m3-preset-lowroas-1440.png` | `$19+ · ROAS < 2` preset applied |
| `m3-preset-cpc-390.png` | `CPC check` on phone, sorted by CPC |
| `m4-cards-390.png`, `m4-card-open-390.png` | mobile list; one card expanded to 7/14/30 |
| `m4-select-390.png` | long-press selection with the bottom bar |
| `m5-draft-confirm-1440.png` | confirm Draft sheet |
| `m5-exclude-preview-390.png` | exclude dry-run preview sheet |
| `m7-settings-1440.png` | Ads settings sheet with the setup checklist (mock) |

Check each screenshot yourself before committing it:

- no blue borders, no text overflow, no horizontal page scroll at 390;
- the sidebar drawer works;
- the numbers are tabular;
- nothing is cut off.

---

## 12. Tests (`node --test`, new files only)

- **`test/ads-schema.test.js`:** migrations run twice cleanly, and the existing tables' columns are unchanged. Snapshot `PRAGMA table_info` for `stores`, `candidates` and `jobs` before and after `ensureAdsSchema`.
- **`test/ads-parse.test.js`:**
  - camelCase and snake_case GAQL rows both parse.
  - String numbers are coerced.
  - Item ID parsing is case-insensitive.
  - Unmapped rows go to the Unmapped bucket.
  - Per-product sums plus Unmapped equal the account total.
- **`test/ads-fx.test.js`:**
  - Weekend fill uses the previous business day.
  - `INSERT OR IGNORE` keeps history.
  - A `carry` row gets replaced by a real one.
  - Same currency means rate 1.
  - Conversion is per day, then summed. Use a test where a single total rate gives a different answer.
- **`test/ads-metrics.test.js`:** the golden numbers in §2.1; CPA uses QTY; ROAS is "—" with no spend; window boundaries for 7D, 14D and 30D.
- **`test/ads-filters.test.js`:** each preset against fixtures gives the expected IDs; search by variant ID finds the parent; strict ROAS `<`; price range overlap.
- **`test/ads-csv.test.js`:** the header equals the fixture byte for byte; the golden row; quoting of names with commas and quotes.
- **`test/ads-actions.test.js`:** with a mocked `fetchImpl`:
  - Draft sends exactly `status: 'draft'`, and a body with `status:'active'` is rejected with 400.
  - Exclude dry-run makes **no** fetch calls.
  - Exclude confirm sends `metafieldsSet` with the configured key and value.
  - Include sends `"include"` and never calls a delete mutation.
  - **Static guard:** read every file in `server/ads/` and assert no `status: 'active'`, `"ACTIVE"` write, `productDelete`, `metafieldDelete(s)` or `DELETE` to Shopify appears. The `fix-*.test.js` files use the same read-the-source style.
- **`test/ads-routes.test.js`:**
  - Routes need the admin password when `ADMIN_PASSWORD` is set, the same pattern as `fix-shell-badge.test.js`.
  - `GET /api/ads/accounts` never contains the Composio key, even when `COMPOSIO_API_KEY=secret-test` is set. Search the response body for the string.
- **`test/ads-sync.test.js`:** a mock sync writes the expected rows; a re-pull replaces only those days; the lock prevents two runs at once; `composio_calls` is counted.

---

## 13. Milestones and acceptance criteria

Commit and push at the end of each milestone, then update `docs/DASHBOARD_PROGRESS.md`.

**M0: Skeleton (½ day)**

- Branch `dashboard` exists.
- Sidebar **Ads → Performance** shows on desktop and in the phone drawer.
- `#ads` renders the empty state.
- `ensureAdsSchema` and the seed are in.
- `npm test` is green.
- Screenshots: `m0-*`.

**M1: Data layer in mock mode**

- schema, mock fetch, fixtures, `fx.js`, `composio.js` (mockable), `shopify.js` readers, `sync.js`, `query.js`
- `POST /api/ads/sync/adler-house` in mock mode fills the tables.
- `GET /api/ads/products` returns rows with correct metrics.
- Tests: schema, parse, fx, metrics and sync, all green.

**M2: Desktop table**

- Columns exactly as in §9.5, with two-line money, ROAS tints, sticky header and product column, sorting, the totals HUD, the "synced N h ago" subline, the date range sheet, and Show more.
- Screenshots: `m2-*`.

**M3: Filters**

- Filter sheet, built-in presets with counts, search by name, product ID and variant ID, and saved filters (create, rename, delete).
- Tests: filters.
- Screenshots: `m3-*`.

**M4: Mobile**

- Cards ≤ 767px, tap to expand 7/14/30, long-press select, bottom selection bar, and no horizontal scroll at 390.
- Screenshots: `m4-*`.

**M5: Actions**

- Set to Draft with confirm; Exclude/Include with dry-run preview, then confirm; audit log; toasts.
- Tests: actions, including the static guard.
- Screenshots: `m5-*`.

**M6: CSV**

- Export button, file download, header byte-exact.
- Tests: csv.

**M7: Live adapters and scheduler (built but not live-tested)**

- Composio REST client per §5.1, Shopify orders, Frankfurter, the scheduler, Sync now, Backfill, the setup check, the Ads settings sheet, and `.env.example` names appended.
- With no keys it degrades to mock in dev and to a clear "not configured" state in production.
- Tests: routes.
- Screenshot: `m7-settings-1440.png`.

**Done means:**

- All of M0–M7 are committed and pushed to `origin dashboard`.
- `npm test` is green.
- `npm run build` succeeds.
- `docs/DASHBOARD_PROGRESS.md` lists what's done, the decisions, and anything unfinished.
- Finish with the single line: **`DONE: dashboard branch pushed`**.

### Tony's live checklist (after Claude Code)

1. Pull `dashboard` and review the diff: only the allowed existing-file edits, everything else under the new paths.
2. Set `COMPOSIO_API_KEY` (and `COMPOSIO_USER_ID` if needed) locally, then run the setup check against `5957841942`.
3. **Sync 2026-11-10 and compare:** 3,569 rows, 467 parents, 153.76 CAD, 173.54 Google CV, 183 clicks, 11,030 impressions.
4. **Backfill 30 days and compare with the Pythago CSV for 2026-10-13 to 2026-11-11:**
   - CAD cost and clicks for the top 20 spenders within 1%;
   - USD within about 2% (the FX source differs);
   - QTY and CV match.
5. Add `read_orders` to the Shopify app. Draft one test product and confirm in Shopify that it's Draft.
6. Exclude one product with a dry run, then for real. Confirm the metafield in Shopify admin and, after the feed sync, `custom_label_4` in Merchant Center.
7. Set up the one-time campaign exclusion rule, with `validate_only` first.
8. Take 390 and 1440 screenshots on live data, merge to `main`, then `railway up`.

---

## 14. Environment (append to `.env.example`, names only)

```
# Ads performance dashboard
COMPOSIO_API_KEY=
# Optional: Composio user id that owns the Google Ads connection
COMPOSIO_USER_ID=
# COMPOSIO_BASE_URL=https://backend.composio.dev/api/v3.1
# ADS_CRON=0 turns the daily ads sync off
ADS_REPULL_DAYS=7
# ADS_MOCK=1 uses sample data (never in production)
```
