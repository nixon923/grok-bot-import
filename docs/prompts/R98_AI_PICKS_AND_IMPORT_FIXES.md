# R98 — AI Picks upgrades + Import fixes (dismiss error, per-store categories, Spy-quality imports, bulk dismiss, ask for more, efficient Claude research, duplicate bullets, variant thumbnails)

**Model:** Claude Opus. Skip Plan mode. Fresh session.
**Why Opus:** the work crosses many systems (AI Picks shelf + UI, Claude MCP tools, the Spy → import v2 pipeline, the copy formatter and the variant thumbnail / push path), and the thumbnail bug needs careful tracing. If Opus usage is gone, Sonnet can do it, but follow the plan closely.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r98-ai-picks-import-fixes`.
- Push only that branch: `git push -u github r98-ai-picks-import-fixes`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens or passwords. Never touch deploy config, the Dockerfile, Railway or env settings.
- No real network calls in tests (no competitor stores, no 1688, no Shopify, no model calls). Inject fakes/mocks only.
- **Additive DB changes only** (`CREATE TABLE IF NOT EXISTS`, the existing `ensureColumn` helper). Never drop, rename or wipe `pick_items`, `pick_skips`, `pick_shelf_fills`, `spy_*`, `intake_jobs` or `candidates`.
- Surgical, clean code. Stop after pushing.

### Keep these existing behaviours (locked)
- **Publishing stays human.** Nothing here publishes to Shopify.
- MCP `add_to_shelf` never imports, publishes or changes price / compare-at / COGS. `hide_from_shelf` stays reversible.
- **R95 refill rule:** at most one automatic fill every 3 days, and only if the last batch was cleared; otherwise wait until 7 days; leftovers are kept and new items only fill free slots. Manual actions below must not break it.
- Spy import preferences: plugin-style `[TAG][TAG]` pills, image generation **off by default**, optional COGS (USD) and optional 1688 / supplier link, upward multi-store dropdown, top-right select circle, AliPrice on grid photos, 2 concurrent import jobs.
- R93 variant label/option translation in both directions, and R94 non-standard variants (e.g. phone models) push exactly as shown.
- Crop rules: Crop all only touches gallery images; re-cropping never zooms further.

---

## Owner request (Dec 20, 2026)
> **AI Picks**
> - When I dismiss, it says "Request body is not valid JSON."
> - Ability to per store choose specific categories for suggestions: Women's Fashion (which includes shoes, accessories, clothing etc.), Men's Fashion, Home & Kitchen (Includes lighting, garden etc.), General (all kinds of products) and claude will suggest accordingly
> - Make sure import works, and translated accordingly if needed. including variant thumbnails, labels, variant text, title, description, same as us. Make sure it's in same format as 1688 import.
> - Make it easy to clear/dismiss some listings in bulk.
> - Have ability to ask for more or refresh to full (without replacing the not cleared ones)
> - Ensure it gives claude full access to competitors, less usage, yet can suggest imports. a mix between best sellers and newest, if unavailable look through just feed.
> - Idk make it immensely useful at scale for multiple stores and for each store. Like having a professional product research agent.
>
> **Import**
> - The description sometimes generates bulletpoints twice, one with just the bulletpoint text itself, and one with the bulletpoints/indentation
> - sometimes thumbnails get repeated or shifted between variants I believe when some colors are not selected.

---

## Current code on `main` (verified Dec 20, 2026 at `ad6fb2b`; re-check line numbers after pulling)

The AI Picks page is `src/ShelfPage.jsx` (`src/App.jsx` line 133, `#picks`). `src/AiPicks.jsx` is an older page only reachable inside Spy.

### 1. Dismiss → "Request body is not valid JSON." (root cause found and reproduced)
- `src/api.js` `api()` already does `JSON.stringify(body)` and sets `Content-Type: application/json`.
- `src/ShelfPage.jsx` passes an **already stringified** body, so it is encoded twice and the request body becomes a JSON *string*:
  - line 279 dismiss: `api('/api/shelf/dismiss', { method: 'POST', body: JSON.stringify({ ids }) })`
  - line 250 import: same pattern for `/api/shelf/import`
  - line 116 "Fill now": same for `/api/shelf/refill`
  - line 101 settings Save: same for `PATCH /api/stores/:slug/settings`
- `server/app.js` line 223 uses `express.json()` (strict: only objects/arrays). A JSON string body raises `entity.parse.failed`, and the error handler at line 1783 answers **400 `Request body is not valid JSON.`**
- Reproduced on a local server with a temp DB: the double-encoded body returns that exact 400 on `/api/shelf/dismiss`, `/api/shelf/import`, `/api/shelf/refill` and the settings PATCH; a normal object body works. The live production bundle (`assets/index-BZcHaJLu.js`) contains the same `body:JSON.stringify({ids:…})` calls, so **Dismiss, Import, Fill now and settings Save are all broken on the AI Picks page.**
- Same double-encode bug in `src/MyFeeds.jsx` line 133 (clone batch) and `src/PnlPanel.jsx` line 64 (P&L run).
- MCP `dismiss` (`server/mcp/index.js` ~196 → `dismissPicks` in `server/mcp/tools.js` ~101) receives parsed arguments, so it is not affected.

### 2. Shelf today
- Data: `server/picks/schema.js` (`pick_items`, `pick_skips`, `pick_shelf_fills`, `fill_batch`, `added_by`). Logic: `server/picks/repo.js`.
- Per-store settings: `pick_quota` (shelf size, default 100), `pick_daily_new` (30), `pick_finds_max` (5), `pick_departments` (`stores.pick_departments`, default `["women","men","home","misc"]`; `storeProfiles()` line 55 → `departmentsOf()` line 50; `allocate()` in `server/picks/engine.js` line 118 filters by it). **There is no UI for `pick_departments`**, and live all three stores have all four departments. Product department comes from `spy_products.class_department` (`server/spy/signals.js` ~52–80: women / men / home / misc; falls back to the competitor store category).
- Routes (`server/app.js`): `GET /api/shelf` (~670, `listShelf` line 509), `POST /api/shelf/import` (~678, `acceptPicks` line 657), `POST /api/shelf/dismiss` (~686, `skipPick` line 773), `POST /api/shelf/refill` (~694, `refillShelf` line 422), `POST /api/picks/request-more` (`requestMore` line 622), `POST /api/picks/overflow`.
- R95 rule: `shelfFillStatus` line 382, `autoFillShelf` line 410. `listShelf` calls `autoFillShelf` lazily for the viewed store.
- `refillShelf({ fillToLimit: true })` ("Fill now") fills to quota ignoring `daily_new`, never replaces open items, and records a fill (resets the clock).
- `requestMore()` is **not on the Shelf page**. Its room check counts `status NOT IN ('skipped','expired','hidden')`, so **accepted (already imported) rows eat room** and it can add nothing while the shelf has space. It also tags rows `fill_batch = 'more'`.
- Selection: clicking a card toggles it; the bottom bar has **Dismiss N** and **Import N**. There is no Select all, no shift-click range, and no per-card dismiss.
- Live shelf (season = all): Adler House 56 open (women 21, men 10, home 16, misc 9), Adler Bay 56 (women 22, men 10, home 11, misc 13), Urban Parker 100 (women 51, home 38, men 10, misc 1). All stores are English today (en / en-GB).

### 3. AI Picks import does not use the import v2 pipeline (root cause)
- `POST /api/shelf/import` → `acceptPicks()` (`server/picks/repo.js` 657–755) calls `putCandidate()` and creates a **legacy `candidates` row**: `supplier_url = https://pending.sourcing.invalid/spy/<id>`, `competitor_url` = the competitor product, one image, `variant_map: {}`. It creates **no `intake_jobs` row**, so nothing reaches Import v2 Review.
- Reproduced locally: importing one shelf pick created candidate `c_…` with `supplier_url = https://pending.sourcing.invalid/spy/1` and zero jobs. The UI toast still says "Imported N as drafts".
- MCP `import_from_shelf` (`server/mcp/tools.js` ~80) uses the same `acceptPicks`, so it has the same problem.
- Spy Competitors import, by contrast, uses `buildSpyV2Import()` (`server/spy/v2Import.js` line 217) → `createImportGroup()` → `enqueueImportJob()`, exactly like `POST /api/spy/products/:id/import` (`server/app.js` ~1406) and `POST /api/spy/import` (~1452). That path fetches the competitor product (`.json`, fallback `.js`), builds `shopifyOptions`, size chart, tags and competitor price, marks competitor images reference-only, and then runs the shared pipeline: R93 option translation into the store language (`server/importv2/pipeline.js` ~528–548), copy in the store language, variant thumbnails, Review.
- MCP `import_items` (`server/mcp/tools.js` ~870) also uses `buildSpyV2Import`, but passes `fetchImpl: opts => opts` (line ~936), which is not a fetch function. Check it and fix it if spy imports through MCP fail.
- Spy variant thumbnails gap: `shopifyOptionsFromScraped()` (`server/spy/v2Import.js` 14–51) maps colour → image with `v.options?.Color || v.option1`. `scrapedFromShopifyProduct()` (`server/intake/normalize.js` ~203–216) detects the colour position correctly, but this map does not. Reproduced: a product with options `[Taille, Couleur]` gives Color values **without** `imageUrl`; with `[Couleur, Taille]` the images are present. So competitor products whose colour is not the first option lose their variant thumbnails. The per-variant image is already available as `scraped.variants[].image` / `options.Color`.

### 4. Claude MCP shelf tools
- `server/mcp/index.js`: `shelf_status`, `list_spy_candidates`, `add_to_shelf`, `hide_from_shelf`, `unhide_on_shelf` (+ older `get_shelf`, `dismiss`, `import_from_shelf`, `competitor_gap`, `import_items` …). Logic in `server/picks/claudeShelf.js`.
- `listSpyCandidates()` (claudeShelf.js ~140) loads **every** competitor product and computes a family key per row in JS on each call, returns up to 200 items (default 100), each with `title, price, currency, badges, competitor_stores, best_rank, first_seen, competitor_url, image_url, season` — long URLs make the payload heavy.
- Sort is `best_rank asc, competitor_stores desc, first_seen desc`. There is **no mix**: unranked products all sort after ranked ones. `spy_ranks` also stores `list = 'new'` (newest rank, `server/spy/repo.js` ~187–190), which is unused here. `spy_stores.best_sellers` records when best-seller order was unavailable.
- No category filter and no store suggestion categories. No junk filter: the pool (~151,885 families in production) includes non-products such as "Eco Shipping".
- `shelf_status` does not report the store's categories.

### 5. Duplicate description bullets (root cause found and reproduced)
- The listing prompt asks for the description structure "hook + deciding-facts + body + **Bullets**" (`server/copyPromptUpgrades.js` R77 spec lines 34–38), while the JSON schema asks for `description` (prose) **and** a separate `bullets` array. Models sometimes also write the bullets inside `description`.
- `buildDescriptionBodyHtml()` (`server/importv2/copyV2.js` 697–718) turns every line of `description` into a `<p>` and then **always appends** the `bullets` array as `<ul>`. Reproduced:
  - plain bullet lines inside `description` → `<p>Soft linen blend</p>…` **plus** `<ul><li>Soft linen blend</li>…`
  - `- ` / `• ` lines → the same, with the dash/bullet kept
  - a `<ul>` inside `description` → two lists
- Used by `parseListingResult()` (~784–788, when no `description_html`), `expandToneV2()` (~1090, tone change / regenerate) and the legacy six-description path (~765). Spy imports use the same writer.

### 6. Variant thumbnails repeated or shifted when some colours are not selected (likely cause; not reproduced end to end)
- The 1688 plugin lets the user uncheck colours and sends `scraped.excluded_colours` (`extension-brandr/agentPayload.js` 111–124, 469). It already removes those colours from options and combos.
- `filterPayloadToSelectedVariants()` (`server/importv2/selectedVariants.js` 32–57) removes excluded colours from `shopifyOptions`, `variantCombinations`, `_cleanedColours` and `generated_images`, but **not** from `image_pipeline.variantImages`, and it matches names exactly after `normColour` only. It runs at `pipeline.js` 471/479 and `shopifyPush.js` 437.
- `collectCandidates()` (`server/importv2/imagePipeline2.js` ~86–130) reads SKU colour images only from the remaining colour values, but the excluded colours' photos are usually also in `payload.images` (gallery), **untagged**.
- `mapColourImages()` (imagePipeline2.js 330–381) step 4 `fallbackFirst` (vision scan off, the default) gives **the first kept image to every colour without its own image**, so several colours get the same thumbnail. Steps 2–3 match gallery `img.colour` tags; an untagged photo of a removed colour can be picked for another colour by vision tags.
- `swatchUrlForColour()` / `planVariantMedia()` / `buildColourToMediaMap()` (`colourMatch.js`, `shopifyPush.js` 300–347) fall back to gallery colour tags and language-bridged names; a stale tag or a leftover `variantImages` key of a removed colour can attach the wrong photo.
- Ask: every remaining colour keeps **its own** thumbnail, keyed by colour identity (raw name, translated name, rename), never by position; a removed colour's photo is never given to another colour; no two colours share one thumbnail unless the supplier really uses the same photo for both.

---

## Implementation plan

### Part A — Fix the JSON body bug
- In `src/ShelfPage.jsx` (lines ~101, 116, 250, 279), `src/MyFeeds.jsx` (~133) and `src/PnlPanel.jsx` (~64), pass a plain object as `body`, not `JSON.stringify(...)`.
- Add a small test that scans `src/**/*.jsx` for `body: JSON.stringify(` passed to `api(` and fails if found.
- Done when Dismiss, Import, Fill now and settings Save work on AI Picks.

### Part B — Per-store suggestion categories
- New per-store setting `pick_categories` (JSON array, additive column on `stores`). Allowed values: `womens_fashion`, `mens_fashion`, `home_kitchen`, `general`. Default `["general"]` for stores that never chose. Choosing `general` together with others means all products.
- Mapping (product → category), using `class_department`, `category_path`, product type/tags and the competitor store category (`spy_stores.category`: General, Home, Fashion, Women, Men):
  - **Women's Fashion**: `class_department = 'women'` (includes women's shoes, bags, accessories, clothing); or department `misc` and competitor category Women.
  - **Men's Fashion**: `class_department = 'men'` (men's shoes, accessories, clothing); or misc and competitor category Men.
  - **Home & Kitchen**: `class_department = 'home'` (includes lighting, garden, decor, kitchen); or misc and competitor category Home.
  - Unisex / unknown (`misc`) from a Fashion or General competitor: allowed only when the store chose **General**, or when both Women's and Men's are chosen and the product is clearly fashion (shoes, bags, clothing). Keep this rule in one helper, e.g. `server/picks/categories.js`, with tests.
- Settings UI: in the AI Picks settings panel (`SettingsPanel` in `src/ShelfPage.jsx`), add "Suggestion categories" with four toggle chips: Women's Fashion · Men's Fashion · Home & Kitchen · General. Save through the existing store settings PATCH (after Part A). Show the chosen categories as small text near the store tabs.
- Apply the filter everywhere picks are chosen for a store: `ensureShelf` / `refillShelf` / `requestMore` (auto fill), `list_spy_candidates` (unless Claude explicitly asks for all), and `add_to_shelf` (reject with reason `category_mismatch` unless `allow_off_category: true`). Existing open shelf items are not removed when categories change; the new rule applies to new picks.
- `shelf_status` returns `categories`.

### Part C — AI Picks import = Spy / 1688 import v2
- Change `POST /api/shelf/import` and MCP `import_from_shelf` so each **spy** pick is imported through `buildSpyV2Import(db, source_id, store_slug, { … })` → `createImportGroup` → `enqueueImportJob`, exactly like Spy Competitors import (same payload shape, same pipeline, same Review card).
  - Keep the daily import cap per store and the "never returns to this store" record (`pick_skips`), and mark the pick `accepted`.
  - Return per-pick results `{ id, job_id, error }`; the UI marks only successful picks as imported and shows failures inline. Toast: "Imported N to Review" (+ "M failed").
  - 1688 find picks (`source = 'find'`) keep their current find import path if it already creates import v2 jobs; otherwise route them through the same finds path MCP `import_items` uses.
  - Fetching competitor products happens in the background job queue (2 concurrent), not while the request waits, if the existing Spy import already does that; otherwise match the Spy route behaviour.
- Translation: because the job runs through the shared pipeline, title and description are written in the destination store language, and variant labels and option values are translated by R93 in both directions. Add a test that a spy pick imported from AI Picks for a non-English store gets translated option labels/values, and non-standard options (e.g. phone models) are kept as shown.
- Fix `shopifyOptionsFromScraped()` so colour → image uses the detected colour option position (or `scraped.variants[].options.Color` / `.image`), not `option1`. Also copy `scraped.variant_images` onto colour values when missing. Test both option orders.
- Check MCP `import_items` `fetchImpl` and fix if broken.
- Old legacy candidates already created by earlier shelf imports: leave them untouched (no migration, no deletion).

### Part D — Bulk select and bulk dismiss
- Add **Select all** (selects the visible, filtered cards) and **Clear selection** in the bottom bar or source filter row; shift-click selects a range; Esc clears selection.
- Add a small dismiss (×) on each card for one-tap dismiss, with Undo in the toast for ~6 s (undo = set status back to `open` and delete that store's `pick_skips` row for the family; only for dismissals from this action).
- Bulk dismiss uses the fixed request from Part A, accepts up to 500 ids, and works on mobile (bar stays reachable, ≥ 44 px targets).

### Part E — Ask for more / Refresh to full
- Add two buttons on the AI Picks page for the active store:
  - **Ask for more**: adds up to 24 new picks (respecting the store categories).
  - **Refresh to full**: fills free slots up to the shelf size limit.
- Both **only add**; they never remove, replace or reorder the picks still on the shelf. They ignore the R95 waiting period (manual), and they do not reset the R95 clock in a way that delays the next automatic refill — record them as `kind = 'more'` and make `lastFill()` ignore `more` rows.
- Room is counted from **open** items only (fix the accepted-rows bug in `requestMore`). New rows respect the shelf size limit; never expire older open items to make room.
- Like **Fill now**, both manual actions ignore the daily new-picks cap (`pick_daily_new`); that cap only limits the automatic refill. They still never go past the shelf size limit.
- Response: `{ added, open, limit, reason }` with a clear message when nothing was added ("Shelf is full", "No more matching products").
- These manual fills still respect dismissed / imported / hidden / in-catalog exclusions and daily import caps are unchanged.

### Part F — Efficient, category-aware competitor access for Claude
- `list_spy_candidates` changes (keep old arguments working):
  - New args: `mode` = `mix` (default) | `best` | `new` | `feed`; `categories` (optional override); `competitor_store_ids` (optional); `include_image` (default false); `compact` (default true).
  - **Mix:** interleave best sellers and newest (e.g. 2 best : 1 new, no duplicates), using `spy_ranks` `best` and `new`. If a competitor has no best-seller ranks, use its newest ranks; if neither exists, use feed order (`first_seen_at` desc, then Shopify created order). Report `rank_source` per item (`best` | `new` | `feed`).
  - **Compact payload:** `ref`, short `title`, `price`, `cur`, `cat` (mapped category), `dept`, `best` rank, `new` rank, `stores` (competitor count), `src` (rank source), `seen` (date only). No image or product URL unless `include_image: true`. Keep default limit modest (e.g. 40, max 100).
  - **Filter junk non-products** by default: gift cards, shipping / shipping protection / insurance, "Eco Shipping", tips, warranties, samples, route/package protection, test products. Put the patterns in one list; add `include_junk: true` to disable.
  - Filter by the store's suggestion categories (Part B) by default.
  - Performance: avoid recomputing family keys for all ~150k rows on every call if it is slow; cache per process keyed by the latest spy run, or precompute. Don't change stored data destructively.
- `shelf_status`: add `categories`, `next_refill_at`, and counts of available candidates per category (cheap grouped counts).
- Add a short research guide to `get_rules` (or the tool descriptions): check `shelf_status` → `list_spy_candidates` (mix, compact) → judge fit for the store's categories → `add_to_shelf`. Claude suggests; the human imports.
- Optional: `list_stores_shelf_status` returning the compact status of all stores in one call, for scale across ~20 stores.

### Part G — Duplicate description bullets
- In `buildDescriptionBodyHtml()`, before building paragraphs, detect bullet content inside `description`: trailing lines starting with `-`, `•`, `*`, `–` or `1.`/`1)`; plain lines that equal (case/punctuation-insensitive) an entry in `bullets`; and `<ul>…</ul>` / `<li>` HTML. Remove those lines/lists from the prose.
- If the `bullets` array is empty but the description ends with bullet lines or a list, move them into the single `<ul>`.
- De-duplicate bullets (same text once). Keep the existing output format (`<p>` blocks + one `<div style="text-align: left;"><ul …>`).
- Apply the same clean-up when the model returns `description_html` that already contains a list plus a separate `bullets` array, and to tone change / regenerate.
- Also tighten the listing prompt text so it says: "description = hook, deciding-facts paragraph and body only, no bullets; bullets go only in the bullets array." Do this at runtime (append if missing) so prompts saved in the DB are covered; never overwrite a user-edited prompt.
- Don't change existing saved Review listings.

### Part H — Variant thumbnails when colours are deselected
- `filterPayloadToSelectedVariants()`: also delete excluded colours from `image_pipeline.variantImages` and from gallery colour tags; match excluded names through `colourAliases` (raw, translated, renamed).
- Mark gallery images that are the SKU photo of an **excluded** colour (match by `sourceKey` against the plugin's original colour images if available, e.g. `variantImageMap`, or by the excluded value ids) so they are never used as another colour's thumbnail.
- `mapColourImages()`: never give one image to two different colours through `fallbackFirst` or compound reuse when that image is another colour's SKU photo; prefer leaving the colour without a thumbnail (flag `variant_no_image`) over a wrong or repeated one.
- Make every thumbnail lookup keyed by colour identity, never by index/position: `variantImages`, option `imageUrl`, `combo.imageUrl`, generated images, `swatchUrlForColour`, `planVariantMedia`, `buildColourToMediaMap`.
- Tests: colours [Black, White, Red, Blue] with distinct SKU photos, exclude Red (and separately exclude the first colour): remaining colours keep their own photos in Review swatches and in the push media plan; no repeats; excluded photos not reused.

---

## Do not break
- Spy Competitors pages and import, 1688 plugin import, Review editing, push to Shopify (drafts), R93 translation both ways, R94 non-standard variants, crop rules, Command Center, tracking.
- R95 automatic refill rule and its tests (`test/r95-shelf-refill.test.js`).
- MCP tools that already exist keep their names and argument contracts (only additive changes).
- Daily import caps.

## Tests to add (`test/r98-ai-picks-import.test.js` or split by area)
1. No `api(` call in `src` passes `body: JSON.stringify(`.
2. `POST /api/shelf/dismiss`, `/api/shelf/import`, `/api/shelf/refill`, settings PATCH accept object bodies.
3. Category mapping helper: women's shoes → Women's Fashion; men's accessories → Men's Fashion; garden light → Home & Kitchen; misc from General competitor → only General (or both fashion categories + fashion kind).
4. Auto fill, refill, request more and `list_spy_candidates` respect `pick_categories`; `add_to_shelf` rejects off-category unless allowed.
5. Shelf import of a spy pick creates an `intake_jobs` row with `source = 'spy'` and the same payload shape as `POST /api/spy/products/:id/import` (mock fetch), marks the pick accepted, respects the daily cap, reports per-pick errors.
6. Spy colour image mapping works when colour is the second option.
7. Non-English destination store: option labels/values translated; phone-model options unchanged.
8. Ask for more / Refresh to full: keep existing open items, add only into free slots, count room from open items only, don't change the R95 clock.
9. Bulk dismiss up to 500 ids; undo restores.
10. `list_spy_candidates`: mix interleaves best and new; falls back to feed; junk filtered; compact payload has no URLs by default; category filter.
11. Description builder: plain bullet lines, dashed lines, and `<ul>` inside description produce exactly one list; bullets-only-in-description still yields one list.
12. Thumbnails with excluded colours as in Part H.
13. Existing tests still pass.

## Done-when checklist
- [ ] Dismiss, Import, Fill now and settings Save on AI Picks work (no "Request body is not valid JSON.").
- [ ] Each store can choose Women's Fashion / Men's Fashion / Home & Kitchen / General; auto fill, manual fills and Claude follow it.
- [ ] Import from AI Picks creates the same Review listing as a Spy / 1688 import, translated into the store language (title, description, variant labels, option values), with correct variant thumbnails.
- [ ] Select all, range select, per-card dismiss with undo, and bulk dismiss work, also on mobile.
- [ ] Ask for more and Refresh to full add picks without replacing uncleared ones and respect the shelf limit.
- [ ] Claude gets compact, category-aware candidates mixing best sellers and newest, falling back to the feed, with junk filtered.
- [ ] Descriptions never show bullets twice.
- [ ] Deselecting colours never repeats or shifts variant thumbnails.
- [ ] `TZ=UTC npm test`: no new failures (known env-dependent tests: disconnected Shopify candidate-to-job, go-live blocked without token, and the R85 setup test when `META_ACCESS_TOKEN` is set). `npm run build` succeeds. Restore any `tmp/*.png` dirtied by tests (`git checkout -- tmp/`).
- [ ] Commit on `r98-ai-picks-import-fixes`, `git push -u github r98-ai-picks-import-fixes`, stop and reply with a short summary ending in **"pushed"**. Never merge, never touch `main`, `.env` or deploy.
