# R96 — Rebuild Spy Competitors (easy add + auto crawl, country / category / Trustpilot, weekly crawl, better bulk import)

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.
**Why Sonnet:** this is mostly a UI rebuild of the Spy home and store pages, plus small backend additions (start the crawl on add, suggest country/category, weekly schedule, light payload, migration). The crawler, feed and import pipeline stay as they are, and everything is specified below.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r96-spy-competitors-rebuild`.
- Push only that branch: `git push -u github r96-spy-competitors-rebuild`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens or passwords. Never touch deploy config, the Dockerfile, Railway or env settings.
- No real network calls in tests (no competitor stores, no Trustpilot, no Shopify). Inject fakes/mocks only.
- **Additive DB changes only** (`CREATE TABLE IF NOT EXISTS`, the existing `ensureColumn` helper). Never drop, rename or wipe `spy_stores`, `spy_products`, `spy_runs`, `spy_ranks`, `spy_signals` or `spy_folders`.
- Do not change the Spy import pipeline itself (`server/spy/v2Import.js` pricing, FX, size chart extraction, shoe normalisation, copy prompt), the import job queue (stays at 2 concurrent jobs), Review, AI Picks, 1688 Finds, My Feeds or Command Center.
- Keep dark mode and the existing design tokens in `src/styles.css` (`--bg`, `--surface`, `--ink`, `--pos`, `--neg`, `--warn`, `--line`, `--accent`).
- Surgical, clean code. Stop after pushing.

---

## Owner request (Dec 18, 2026) — locked design intent
> Rebuild Spy Competitors to be useful.
> - Easy to add stores, auto crawl when added
> - When adding new store categorize country by flags + category + optional Trustpilot review numbers
> - Categories: General, Home, Fashion, Women, Men
> - Crawl every week
> - Mobile responsive. Fast, minimal, intuitive, professional UI/UX. Bulk import is good, but can improve.
> Less is more. Don't overwhelm. Intuitive enough that anyone can pick it up. Apple-level design thinking. Use colors effectively. Enterprise level and production ready.

Spy preferences from earlier (keep all of them):
- Per-store focus, with competitor stores grouped by category.
- A **View** mode for browsing and a separate **Bulk Import** mode built for many fast actions.
- The bulk strip under price / compare-at keeps the plugin-style `[TAG][TAG]` pills, the image-generation toggle (**off by default**), the **COGS (USD)** field, and the optional pasted 1688 / supplier link.
- The store selector is an **upward** multi-store checkbox dropdown, and picking several stores must really import into all of them.
- The select circle stays **top-right** on the photo.
- **AliPrice** (a Chrome extension that searches by image on hover) must keep working on grid photos in Bulk and View without opening the listing.
- The generation queue stays limited to 2 concurrent jobs.

---

## Current code on `main` (verified Dec 18, 2026; re-check line numbers after pulling)

**Pages and routes**
- `src/SpyPage.jsx` → `SpyPage({ route })`. `#spy/store/:id` and `#spy/new` render `SpyStore`. `#spy/manage` renders `SpyManage`, the old all-filters feed. Everything else renders `SpyHome`.
- `src/SpyHome.jsx`: folder sections (Women / Men / Home → Clothing / Shoes / Bags / Bottoms) of store tiles with a 4-image mosaic, product count, "+N new" and a flag. It has a search box, country chips, a "New this week" link, and Edit mode (create/rename folders, move stores, "Manage stores").
- `src/SpyStore.jsx` (`SpyStore`): the store feed with View / Bulk Import toggle, All / Best sellers / New tabs, a filter sheet (season, department, grid size, import into), quick-view sheet, selection bar and bulk bottom bar.
- `src/spyImage.js` `spyCardImageSrc()`: large https image for AliPrice (R51).

**Adding stores today (hard to find, no crawl on add)**
- The only add UI is a CSV textarea (`cohort, domain, name, category, market, reviews`) inside "Stores" on `#spy/manage` (`src/SpyPage.jsx` `SpyManage`), which you reach from Spy home → **Edit** → **Manage stores**. There is no simple "Add store" button.
- `POST /api/spy/stores` (`server/app.js`) → `addSpyStores()` (`server/spy/repo.js`) only inserts rows. **It does not start a crawl.** A new store waits for the boot-time `refreshUncrawledStores()` (only runs 60 s after a server restart) or the daily refresh. The home page hides uncrawled stores without a folder and only shows "N not crawled yet".
- `addSpyStores` uses `ON CONFLICT(domain) DO UPDATE` and overwrites `name`, `cohort`, `category`, `market` and `trustpilot_reviews`, so re-adding an existing domain can wipe its saved details.
- There is no endpoint to edit or remove a competitor store.

**Crawl and schedule**
- `server/spy/crawl.js` `crawlStore()`: probes `/products.json`, reads currency from `/meta.json`, reads up to 16 × 250 products from `/products.json`, and reads best-seller order from `/collections/all?sort_by=best-selling`. It stores products, newest/best ranks and signals.
- `server/spy/schedule.js`: `DUE_AFTER_MS = 23 h`, so **every enabled store is crawled about once a day**. `runDue` records `job_runs.spy_refresh` when it starts, and the AI Picks shelf refill (`autoFillShelf`) runs right after the Spy refresh.
- Products are upserted by `(store_id, handle)`. `first_seen_at` is kept on conflict, and missing products are not deleted. New products: `spyHome()` counts `first_seen_at > baseline_at`, within 7 days, and only when `catalog_fetches >= 2`. **`baseline_at` is set on the first successful crawl** (`refreshSpyStore`), so the first crawl's products are not "new", which is correct.

**Country, category, Trustpilot data**
- `spy_stores` already has `market` (country code; the seed has `GB/US/CA` for 2 stores and '' for 17), `category` (seed: "Women's Fashion" × 26, "General" × 10) and `trustpilot_reviews` (integer count). `currency` is filled by the crawl.
- **None of category or Trustpilot is shown anywhere in the UI.** Country chips on Spy home compare `store.market === code` exactly, so `GB/US/CA` stores never match any flag chip. Flags only cover US, GB, UK, DE, AU, NL, CH, CA, FR.
- Trustpilot is never fetched. From our server, `https://www.trustpilot.com/review/<domain>` answered **HTTP 403**, so scraping it is not reliable.
- Public `https://<domain>/meta.json` returns `name`, `country`, `currency`, `ships_to_countries`. **`country` is the business address, not the market.** Checked live: leonboutique.co → country HK but currency EUR (seeded market DE); belcien.com → country NL but currency USD and ships only to US. So use `ships_to_countries` and currency as hints, never `country` alone.

**Performance**
- `spyHome()` (`server/spy/folders.js`) runs `assignAutoFolders()` on every load (reads every product of every store), reads all products to find the dominant department, and reads **every product image row** to build 4-image mosaics. SpyStore also calls `/api/spy/home` just to get one store's name and counts.
- Store tiles load full Shopify images for the mosaic.
- The store feed is paginated (60 per page, "Show more"), which is fine.

**Bulk import friction (`src/SpyStore.jsx`)**
1. **"Apply tags to all" is broken:** it takes the union of every tag on every loaded card and writes that list to every card, so one card can end up with `[WOMEN, MEN, HOME, CLOTHING, SHOES]`.
2. **Failures look like success:** after `POST /api/spy/import`, every selected product is marked sent even when its result has `error`. The toast counts `results.length`, which is one row per product × store, so "6 sent" can mean 3 products × 2 stores.
3. **More than 50 products fails:** the server rejects more than 50 items per request (`items.length > 50`), and the client sends everything in one request.
4. **"All" ignores status:** it selects every loaded product, including ones already imported.
5. **Size chart paste is missing:** the bulk strip lost its optional "Paste size chart" field in R8 (`80e0fd1`), although the API still accepts `size_chart_text` and the owner's preference lists it.
6. **Imported cards are not marked** in Bulk mode, so it is easy to import the same product twice.
7. Mobile: the bulk bar stacks into a tall column (`@media (max-width: 600px)`) and can cover the last cards.

---

## Implementation plan

### Part A — Spy home: compact competitor list grouped by category
Replace the folder mosaic layout in `src/SpyHome.jsx` with a compact, list-first page:
- **Header:** title "Spy", a small muted line "N stores · updated 3 d ago" (latest successful crawl), a search field, and a primary **+ Add store** button.
- **Filter row (one horizontally scrolling row):** category chips **All · General · Home · Fashion · Women · Men**, then country flag chips for the countries that exist (flag emoji + code, e.g. 🇩🇪 DE). Multi-country stores (`GB/US/CA`) match each of their countries. Filters combine, and the choice is remembered in the URL hash query or `sessionStorage`.
- **List:** compact rows grouped under category headings (General, Home, Fashion, Women, Men, in that order). Each row has one small square thumbnail (first product image, Shopify CDN `width=160`, `loading="lazy"`), the store name, the flag(s), a muted Trustpilot count when set (e.g. "★ 2,154"), the product count, and **"+N new"** in the accent colour only when N > 0. On the right: a quiet crawl state (see Part B). Tapping a row opens `#spy/store/:id`.
- Use a real flag for every ISO country code (regional-indicator emoji from the 2-letter code; map UK → GB). No flag when the country is unknown; don't show a placeholder globe.
- A small **⋯ / Edit** menu per row (or long-press on mobile) offers **Edit details** (country, category, Trustpilot, name) and **Remove store** (confirm first; see Part B). No folder editing UI any more. Keep the `spy_folders` tables untouched.
- Keep `#spy/new` ("New this week") working, reachable from a small link in the header. Keep `#spy/manage` reachable only by URL (legacy), or remove its link. Don't delete `SpyManage` unless nothing links to it and tests don't need it.
- Empty state: "No competitor stores yet." with the **Add store** button.

### Part B — Easy add, with auto-crawl and categorisation
**Add store sheet** (bottom sheet on mobile, centred panel on desktop; reuse `Sheet` from `src/Sheet.jsx`):
1. One input: **Store URL** (accepts `example.com`, `https://www.example.com/collections/...`; normalise with `normalizeDomain`). Several URLs can be pasted, one per line, for bulk adding. With several URLs, hide the per-store fields: each store gets its suggested country (blank if none) and its suggested category after its crawl, and both can be edited later from the row menu. Show one compact result line per URL (added / already added / invalid).
2. **Country:** a compact flag picker (searchable list of countries). Pre-filled with the suggestion from `POST /api/spy/stores/preview` when there is one.
3. **Category:** a segmented control with **General · Home · Fashion · Women · Men**. Default **General**, or the suggestion after the first crawl.
4. **Trustpilot reviews** (optional number) and optionally **Trustpilot score** (optional, 0–5). Never fetched automatically (see below).
5. **Add** → the store is saved and its crawl starts immediately.

**Backend**
- `POST /api/spy/stores/preview` `{ url }`: normalises the domain, fetches `https://<domain>/meta.json` and `/products.json?limit=1` (server-side, 10 s timeout, reuse `fetchWithBackoff`), and returns `{ domain, name, is_shopify, exists, suggested_country, country_reason, currency }`. Suggestions, in order:
  1. `ships_to_countries` has exactly one country → that country.
  2. Otherwise a country ccTLD (`.de`, `.nl`, `.fr`, `.co.uk` → GB, `.com.au` → AU, `.ch` …).
  3. Otherwise a single-country currency (GBP → GB, AUD → AU, CAD → CA, CHF → CH). EUR and USD give no suggestion.
  4. Otherwise no suggestion.
  Never use `meta.json.country` as the suggestion.
- `POST /api/spy/stores`: keep the existing CSV / array forms working for bots and legacy. Add support for `{ url | urls[], country, category, trustpilot_reviews, trustpilot_score, name }`. For a **new** domain, insert it and **queue its crawl right away** (background, through the existing `enqueueSpyRefresh` chain). Return `201` immediately with the store ids and `crawl: 'queued'`; don't wait for the crawl. For an **existing** domain, do not overwrite saved details; return it with `exists: true` so the UI says "Already added" and links to it.
- Accept `country` values as ISO codes or slash lists; store them upper-case in `market`. Category must be one of the five; anything else becomes General.
- Add `trustpilot_score REAL` with `ensureColumn`.
- `PATCH /api/spy/stores/:id` `{ name?, country?, category?, trustpilot_reviews?, trustpilot_score? }` to edit details.
- `DELETE /api/spy/stores/:id`: remove the competitor store and its products/ranks/signals/runs. Refuse for `cohort = 'own'`. Imported Review items are not affected.
- `GET /api/spy/stores/:id/status`: `{ crawl_state: 'queued'|'crawling'|'ok'|'failed', health, health_detail, product_count, new_count, last_fetch_at, last_ok_at, suggested_category }`. The add sheet and rows poll this every ~2 s only while something is queued or crawling, and stop afterwards.
- **Crawl progress in the UI:** the new row shows "Crawling…" with a subtle spinner, then "312 products". If it fails, show a short plain reason ("Not a Shopify store", "Blocked", "Couldn't reach") and a **Retry** action.
- **Category suggestion after the first crawl:** from the store's products, count `class_department` (women / men / home). If one department is ≥ 60% and not misc → Women / Men / Home. If women and men are each ≥ 25% → Fashion. Otherwise, if the stored category is empty → General. Save it only if the user left the category at the default and never edited it (track with a new `category_manual INTEGER NOT NULL DEFAULT 0`; set it to 1 when the user picks or edits a category).
- `POST /bot/v1/spy/stores` keeps its contract. Queue a crawl for new domains there too.

**Trustpilot (locked):** do **not** scrape Trustpilot. It returned 403 to our server and has no free public API. Trustpilot reviews and score are **optional manual fields**, entered on add or edit and shown as a muted "★ 2,154" (count) on the row. Keep the seeded counts.

### Part C — Weekly crawl
- In `server/spy/schedule.js`, change the Spy refresh from daily to **weekly**: a store is due when its last crawl **attempt** is at least **7 days** ago (or it was never crawled). Track attempts in a new `spy_stores.last_attempt_at` so a failing store is retried weekly, not on every poll. Keep the 30-minute poll and the `job_runs` crash-loop guard.
- Keep the AI Picks shelf refill running after the Spy refresh. On polls where no Spy crawl is due, still let the shelf check run on its own R95 schedule (don't make the shelf wait a week). Simplest: call the shelf runner on every poll and let its own 3-day / 7-day rule decide. Keep R95 shelf tests passing.
- The boot-time `refreshUncrawledStores()` stays, for stores added while the server was down.
- Manual **Retry** is allowed for failed or never-crawled stores. Don't add a "crawl all now" button.
- Crawls keep existing products (upsert), never delete them, and mark products first seen after the baseline as new. Show a small **New** badge on product cards first seen in the last 7 days and after the baseline.
- Crawl one store at a time in the weekly run (keep the current politeness delay).

### Part D — Store page (View + Bulk Import)
Keep the current structure: back ‹, title, View / Bulk Import toggle, All / Best sellers / New tabs, grid. Improvements:
- Title line: flag(s) + name + "312 products · +14 new · crawled 2 d ago".
- Mark new product cards with a small accent-colour **New** label placed under the price or next to the title. Do not put anything over the photo: the top-right corner holds the select circle and AliPrice's magnifier sits at the top-left.
- Filters stay in the existing sheet (season, department, grid). Don't add filters.

**Bulk import improvements (keep everything that works):**
1. Fix "Apply tags to all": apply the tags of the **first selected** card (or, if none selected, do nothing) to the **selected** cards only. Rename it "Copy tags to selected". If this is still confusing, remove the button.
2. Honest results: mark a product sent only if at least one of its store results succeeded. Show per-product failure with a small inline error on the card and keep it selected. Toast counts **products**, e.g. "12 imported to Adler House, Adler Bay", plus "2 failed" when needed.
3. Chunk requests client-side into batches of ≤ 50 items, in order, and show progress ("Importing 23 / 80…"). Disable the Import button while running.
4. "All" selects loaded products that are **not** already imported. Show already imported cards dimmed with a small "Imported" label in Bulk and View.
5. Restore the optional **Size chart** paste as a compact single-line/textarea field at the bottom of the bulk strip (send as `size_chart_text`). Keep it visually quiet.
6. Keep the upward multi-store checkbox dropdown, the top-right select circle, shift-range select, the image-generation toggle off by default, COGS (USD), and the supplier link.
7. Mobile: keep the bulk bar to **two compact rows max** (count + All/Clear + Stores on row 1, Import full width on row 2). Put secondary actions in a small "⋯" menu. Add bottom padding to the grid so the bar never covers the last card. Respect `safe-area-inset-bottom`.
8. Don't change `/api/spy/import` behaviour except optionally accepting more than 50 items by chunking server-side. Client chunking is enough.

### Part E — Fast
- Make `GET /api/spy/home` light: don't run `assignAutoFolders` on read, don't read every image row. Use grouped counts and one thumbnail per store (e.g. a correlated subquery or window on the newest product with an image). Target well under 200 ms on the production DB size.
- SpyStore should not download the whole home payload for one store. Add `GET /api/spy/stores/:id` (or reuse `/status`) with that store's name, flags, counts and crawl info.
- Thumbnails: home rows use `width=160`; grid cards keep `spyCardImageSrc` (900 px) for AliPrice. All images `loading="lazy"` and `decoding="async"`.
- Keep feed pagination / "Show more".

### Part F — Migration of existing competitor stores
Run once at startup (guard with a settings key such as `spy_r96_migrated`):
- Category: "Women's Fashion" → **Women**; "General" → **General**; values containing "home" → Home; "men" (not "women") → Men; "fashion" without women/men → Fashion; anything else non-empty → keep if it is one of the five, else General. Empty category → suggested category from products (same rule as Part B), else General. Existing stores count as `category_manual = 1` when they had a non-empty category.
- Country: keep `market` as is; normalise UK → GB; keep slash lists.
- Trustpilot: keep existing counts.
- Products, statuses (approved / skipped), stars, manual classes, ranks and signals stay untouched.
- Stores with `enabled = 0` stay disabled and are not crawled.

### Mobile and design
- Mobile (≤ 600 px): rows are full-width and easy to tap (≥ 44 px), filters scroll horizontally, the Add sheet is a bottom sheet, and the grid stays 2 columns as today.
- Minimal, compact, professional. Colour only where it means something: accent for "+N new" / New badges and the primary button, red only for crawl failures. No decorative colours, charts or extra badges.
- Keyboard and screen-reader labels on buttons and filters. Visible focus states.

---

## Do not break
- Spy import into Review (single `/api/spy/products/:id/import` and bulk `/api/spy/import`), multi-store import, COGS USD, supplier/1688 link, size chart extraction, shoe size normalisation, variant translation.
- AliPrice on grid photos: keep card `<img>`s plain (no overlay, no `draggable="false"`, no `overflow: hidden` on `.spy2-frame`), keep the select circle top-right. `test/r51-spy-grid.test.js` must pass.
- AI Picks shelf inputs (`spy_products`, best ranks) and its R95 refill rule.
- `/bot/v1/spy/*` contracts and MCP tools.
- Existing Spy data.

## Tests to add (`test/r96-spy-competitors.test.js`)
1. Adding a new store through `POST /api/spy/stores` queues a crawl (mock crawler called once) and returns without waiting for it.
2. Re-adding an existing domain does not overwrite its country/category/Trustpilot and reports `exists`.
3. Preview country suggestion: single `ships_to_countries` wins; ccTLD next; GBP → GB; EUR/USD → none; `meta.json.country` is never used alone. Non-Shopify URL → `is_shopify: false`.
4. Category suggestion: ≥ 60% women → Women; women + men mixed → Fashion; ≥ 60% home → Home; otherwise General; never overrides a manual category.
5. Weekly schedule: last attempt 6 days ago → not crawled; 7 days ago → crawled; failed store retried only after 7 days; shelf runner still called on polls with no Spy crawl due.
6. Baseline: products from the first crawl are not "new"; products first seen in a later crawl within 7 days are "new".
7. Migration maps seeded categories/markets as specified and keeps products and statuses.
8. PATCH edits details; DELETE removes a competitor and its products, refuses own stores.
9. `GET /api/spy/home` returns one thumbnail per store, flags list, category, Trustpilot count/score, new count, crawl state.
10. Bulk import client: chunks > 50 into ≤ 50 batches; failed results are not marked sent; toast counts products (source assertions are fine).
11. "Copy tags to selected" copies only the first selected card's tags to selected cards (or the button is gone).
12. R51 AliPrice/select-circle checks still pass.

## Done-when checklist
- [ ] Spy home shows a compact list grouped by General / Home / Fashion / Women / Men, with flag and category filter chips, Trustpilot count when set, and "+N new".
- [ ] **+ Add store** takes a URL (or several), suggests a country, lets you pick country and category, accepts optional Trustpilot numbers, saves, and starts the crawl immediately with a simple "Crawling…" → "N products" / failure + Retry state.
- [ ] Every competitor store is crawled at most once a week automatically; existing products are kept and new ones are marked.
- [ ] Bulk import keeps its strip, upward multi-store dropdown, top-right select circle and AliPrice; the listed friction points (tags button, false success, > 50 items, All, size chart, imported marking, mobile bar) are fixed.
- [ ] Spy home loads quickly without scanning every product image; mobile layout works at 375 px.
- [ ] Existing stores are migrated; Spy → Review, 1688 links, AliPrice and AI Picks still work.
- [ ] `TZ=UTC npm test`: no new failures (known env-dependent tests: disconnected Shopify candidate-to-job, go-live blocked without token, and the R85 setup test when `META_ACCESS_TOKEN` is set). `npm run build` succeeds. Restore any `tmp/*.png` dirtied by tests (`git checkout -- tmp/`).
- [ ] Commit on `r96-spy-competitors-rebuild`, `git push -u github r96-spy-competitors-rebuild`, stop and reply with a short summary ending in **"pushed"**. Never merge, never touch `main`, `.env` or deploy.
