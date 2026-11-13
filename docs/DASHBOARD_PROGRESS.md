# Ads Performance dashboard — progress

Branch: `dashboard`. Spec: `docs/DASHBOARD_SPEC.md`. Resume from the first unfinished milestone below.

## Milestones

- [x] **M0: Skeleton** — branch, `ensureAdsSchema` + adler-house seed, Ads → Performance sidebar group (desktop + drawer), `#ads` empty state, scheduler stub wired into `index.js`, `mountAds` wired into `app.js`, `test/ads-schema.test.js`, screenshots `m0-empty-1440.png` / `m0-drawer-390.png`.
- [x] **M1: Data layer in mock mode** — fixtures (`test/fixtures/ads/products.json`, `gaql-day.json`), `mock.js` (deterministic Composio / Shopify GraphQL / Frankfurter answers), `composio.js` (GAQL + parse), `fx.js` (per-day rates, weekend fill, carry), `shopify.js` readers, `sync.js` (lock, per-day replace, run log), `query.js` (windows, filters, totals), `presets.js`, routes (accounts, sync, products); tests `ads-parse` / `ads-fx` / `ads-metrics` / `ads-sync` (19 tests).
- [x] **M2: Desktop table** — `src/ads/AdsPage.jsx` (header, totals HUD, date-range sheet, ⋯ menu with Sync now, Show more, selection checkboxes), `src/ads/AdsTable.jsx` (§9.5 columns, two-line money, ROAS tints, sticky header + product column, click-to-sort), `src/ads/format.js`, `ads-` CSS block; screenshots `m2-table-1440.png`, `m2-table-scrolled-1440.png` (plus retaken m0 pair; shots now palette-compressed under 400 KB).
- [x] **M3: Filters and presets** — `GET/POST/PATCH/DELETE /api/ads/filters` (built-ins from `presets.js` with live match counts, saved filters in `ads_saved_filters`, built-ins protected), preset chip row (`.ads-presets` Seg: All + built-ins + saved, counts in `<small>`), search box (`.spy-search`, debounced; name / product ID / variant ID → parent), filter sheet (`src/ads/FilterSheet.jsx`: status / excluded / window Segs, min–max grid for ROAS·Spend·Clicks·CPC·Price, published dates, product-type chips, `Store $ / Ads $` money Seg, Clear / Save filter / live **Show N**), saved-filter rename (inline input) and delete inside the sheet, filter icon with `dot` when active, "Nothing matches · Clear" state, UNLISTED→UNKNOWN status mapping; `test/ads-filters.test.js` (7 tests); screenshots `m3-filters-1440/390.png`, `m3-preset-lowroas-1440.png`, `m3-preset-cpc-390.png`.
- [x] **M4: Mobile cards** — `src/ads/AdsCards.jsx` (≤767px the table hides and `.ads-card` list shows: 56px thumb, name, status pill, Excl icon; ROAS chip / Spend (store first, ads small under) / CV row; muted `Conv · QTY · CPC · clicks` line; tap expands in place to a 7D/14D/30D 3-column grid plus Price, Compare, CTR, CPA, Refunds, Published and "Google reports CV $x"), long-press (420 ms, SpyStore pattern) starts selection, header **Select/Done** button (mobile only), selection bar `N selected · All · Clear`, ads header wraps at 390 so the title no longer truncates; screenshots `m4-cards-390.png`, `m4-card-open-390.png`, `m4-select-390.png`; verified scrollWidth 390 with card open.
- [ ] **M5: Actions (Draft / Exclude)**
- [ ] **M6: CSV export**
- [ ] **M7: Live adapters, scheduler, settings**

## State of the tests

`npm test`: **136 pass, 1 pre-existing failure** — `test/identity.test.js` fails on a clean checkout of `origin/main` too, because `CLAUDE.md` contains the legacy app name that the test bans. Not caused by this build; `CLAUDE.md` is not in the spec's allowed-edit list and existing tests must not be changed, so it is left for Tony. Every other test, including all new `ads-*` tests, passes.

## Decisions for Tony

1. **`test/identity.test.js` was already red on `origin/main`** — the CLAUDE.md line about not touching the separate legacy v2 app spells out that app's hyphenated name, which the test bans anywhere in the repo. Fix is a one-word rephrase in CLAUDE.md or a test tweak — your call; both files are off-limits to this build.
2. **Screenshot size:** raw 1440×900 PNGs were ~1.1 MB, over the spec's ~400 KB budget. `scripts/ads-screenshots.mjs` now posterizes to 4 bits/channel and re-encodes as palette PNGs with node's zlib (no new dependency); 1440 shots land around 180–260 KB with no visible difference on this dark UI.
3. **⋯ menu grows per milestone:** in M2 it only holds **Sync now**; **Export CSV** arrives with M6 and **Ads settings** with M7, so the menu never shows dead buttons.
4. **The "$19" in the low-ROAS preset is store currency (USD):** the spec says money thresholds default to the store currency and asks you to confirm which currency Pythago's "$19" meant. The filter sheet has a `Store $ / Ads $` toggle, so if it turns out to be CAD it's one click, or flip the preset's default in `server/ads/presets.js`.
5. **Scheduler stub in M0:** `server/ads/schedule.js` is wired into `server/index.js` now (one allowed edit, done once) and lazily imports `sync.js`; until M7 it quietly does nothing. Keeps later milestones from touching `index.js` again.

## Notes

- `test/ads-filters.test.js` pins `Date` with `mock.timers` (2026-11-12, America/Toronto): the mock generator seeds per (product:date), so preset expectations only hold when the synced window always ends on the same "yesterday". Caught when the Toronto date rolled over mid-build.
- Playwright installed with `npm i --no-save playwright` (not in package.json; `package-lock.json` unchanged).
- Screenshots live in `docs/screenshots/dashboard/`, generated by `scripts/ads-screenshots.mjs [m0|m2|m3|m4|m5|m7]` (build first: `npm run build`).
