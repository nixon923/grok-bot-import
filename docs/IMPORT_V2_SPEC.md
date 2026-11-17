# Import v2: build spec

**For:** Claude Code, building on the `import-v2` branch.
**Owner:** Tony (CTO). Tony reviews, runs it live, merges and deploys. You don't.
**Read first:** `CLAUDE.md`. Everything there still applies. Where this spec is stricter, follow this spec.
**Auto Importer (understand → write → push):** follow `docs/IMPORT_V2_KEYWORDS_COPY.md`. Where that addendum differs from §3, §5.1 dock controls, or the Shopify push notes here, the addendum wins.
**Prompts, plugin dock, brand names, and scale:** follow `docs/IMPORT_V2_PROMPTS_PLUGIN.md`. Where it differs on those topics, that file wins.

**Goal:** 100+ quality products per store per week, across up to 20 stores, with the owner spending minutes, not hours. All three routes (plugin, 1688 Finds, Spy) feed **one** pipeline that ends in **one** batch review. Grok Bot is the exception-handler only: it answers doubts and fixes failures through a small Bot API. The app, the extension, Gemini (Vertex) and Kie do the bulk work.

---

## 0. Rules for this build (non-negotiable)

1. **Branch `import-v2` only.** Create it from `origin/main`. Never commit to, merge into or push `main`. This overrides the "Git / Origin" section of `CLAUDE.md` for this task.
2. **Never force-push.** No history rewrites of pushed commits.
3. **Additive migrations.** New tables go in `server/importv2/schema.js` through `ensureImportV2Schema(db)`, called once at the end of `migrate()` in `server/db.js`. Don't drop or rename anything. `ALTER TABLE … ADD COLUMN` with a default is allowed only on `intake_jobs`, guarded by `PRAGMA table_info`, and must be idempotent.
4. **Drafts only.** Shopify products are always created with `status: "draft"`. Never set a product Active, never publish to a channel. Add a test that fails if any new code path sends `status` other than `draft`.
5. **Pricing stays code.** Reuse `server/pricing.js`, `server/charmPricing.js`, `server/compareTiers.js` as they are (round-up charm sale prices ending in 4.99 or 9.99, and compare-at tiers). No model ever outputs a price.
6. **One text call per product per store.** Copy returns **one** result (not options). Image selection is **one** vision call per product (all thumbnails in one request), cached by image hash in `vision_cache`.
7. **No Grok Bot calls from the app.** Grok bots call *us* (Bot API, §8). The app never calls Grok.
8. **Mock mode.** `MOAR_MODEL_MOCK=1` (existing) plus new `IMPORT_V2_MOCK=1` make every model, Kie, Shopify and 1688 call use fixtures under `test/fixtures/importv2/`. Label mock output as mock. You need no API keys. Don't ask for any.
9. **No new runtime npm dependencies.** `sharp` (already installed) does all image work. Playwright for screenshots is installed with `--no-save` only.
10. **Tests.** `npm test` green after every commit; all existing tests keep passing. New tests in `test/iv2-*.test.js`.
11. **Commits** small, messages start `Import v2:`. Push after each milestone: `git push -u origin import-v2`.
12. **Secrets.** Never print, log, commit or return tokens, keys or `.env`.
13. **Progress.** Keep `docs/IMPORT_V2_PROGRESS.md` current (milestone, done, next, "Decisions for Tony"). A new session resumes from it.
14. **Don't ask the owner technical questions.** Decide, write it under "Decisions for Tony", continue.
15. **Less is more.** Remove or hide UI rather than add it. Every new control must earn its place (§9).

---

## 1. The model in one picture

```
 Plugin (BRANDR dock) ─┐
 1688 Finds / AI Picks ─┼─► Intake ─► Read ─► Images (select+crop) ─► Copy (per store) ─► Price ─► Checks
 Spy (rip)            ─┘    (one group, N stores)                                                 │
                                                                                                   ▼
                                     Ready ◄──── confidence ≥ store threshold, no flags ───────── Lanes
                                     Check ◄──── 0.6–threshold, soft flags                          │
                                     Doubts ◄─── hard flag or < 0.6 → one question, 2–3 tap answers │
                                     Failed ◄─── error (Grok bot retries/fixes via Bot API)        ▼
                                                                         Batch review (50) ─► Shopify drafts
 Every edit + every doubt answer ─► edit_events ─► learn_rules (per store) ─► next prompts (no fine-tuning)
```

- **Import group.** One source product sent to 1..N stores. Images are prepared once and shared. Copy is generated once **per store** (unique title, description, SEO, in that store's language). Price is per store currency.
- **Lanes, not pages.** Imports shows Ready, Check, Doubts, Failed, Done. The owner lives in Ready (bulk approve) and Doubts (one tap each).

---

## 2. Per-store rules (code, never the model)

New table `store_rules` (one row per store, seeded for `adler-house` and `adler-bay`, editable in Store Settings):

| Field | Example (adler-bay) | Use |
| --- | --- | --- |
| `language` | `en-GB` (`de` for a German store) | Copy prompt language and variant/option label translation |
| `size_system` | `UK` (`US`, `EU`) | Shoe/clothing size conversion and chart column order |
| `size_option_label` | `SIZE (UK)` (`GRÖSSE (EU)` for DE, `SIZE (US)`) | Shopify option name for size on shoes; clothing uses localized `Size` |
| `color_option_label` | `Colour` (`Color`, `Farbe`) | Shopify option name |
| `default_aspect` | `3:4` | Default crop/generation aspect |
| `ready_threshold` | `0.85` | Confidence needed for the Ready lane |
| `picks_per_week` | `25` | AI Picks target for Romanoff/T'Challa |
| `return_note`, `extra_json` | | Free per-store overrides |

Deterministic helpers in `server/importv2/locale.js`:

- `optionLabels(store)` → localized option names.
- `translateVariant(name, lang)` → color/size dictionary first (e.g. `green→Olive` cleanup in English, `Olive→Oliv` in German, `Black→Schwarz`), learned aliases second (§7), model only as fallback inside the single copy call.
- `shoeChart(sizes, from, to)` → conversion table (women's and men's, EU/UK/US) and column order with the store's system first. Tested with goldens.
- English stores share English copy rules but get unique copy per store. US vs UK vocabulary keeps using `server/markets.js` and `copyRank.js`.

## 3. Product rules

- **Name:** first word of the title is a random high-perceived-value name from the built-in `names.js` bank (no owner-curated lists; Brand page is merged into Prompts). Unique per store against existing titles. Duplicate → pick another from the bank (no model call). Details: `docs/IMPORT_V2_PROMPTS_PLUGIN.md` §1.
- **SEO keywords drive copy.** The keyword string (e.g. `Women's Business Casual Elegant Long Sleeves Velvety Festive Dress Winter`) is filled by, in order: the user's dock input, the BRANDR keyword extractor (`1688-title-keywords.js`), or the copy call itself. Title, SEO title and description must cover its head terms; `copyRank.scoreCopy` checks overlap and lowers confidence if weak.
- **One result.** The copy prompt asks the model to reason briefly and return one best title, one hook-first description, one SEO title. Keep `thinkingBudget` ≤ 512. Remove the multi-option path from the v2 flow (legacy endpoints may stay).
- **SKU = 1688 offer ID** (the BuckyDrop offer code). Variant SKU = `<offerId>-<supplierSkuId>` when the supplier SKU id is known, else `<offerId>-<n>` (n = 1-based variant index). Product metafields: `moar.offer_id`, `moar.supplier_url` (`https://detail.1688.com/offer/<offerId>.html`). Spy rips with no 1688 source: `SPY-<shortDomain>-<handleHash6>`, and later get the real offer ID when a supplier is matched. Changes `sku` in `server/shopify.js` only for v2 jobs; old jobs unchanged.
- **Images by category:**
  - Clothing: selected supplier photos + (if "Generate" on) 1 Kie image per chosen variant using the chosen reference thumbnail. Optional toggle "+ detail shot": one extra Kie call that takes the first generated variant image and asks for an up-close fabric/detail shot.
  - Home/generic (lighting, garden lights, toys, kitchen, decor, pets, etc.): selected supplier photos + (if Generate is on) lifestyle scene shots (product in context, not on-model). Default **1** lifestyle shot (configurable `lifestyle_count`) + kept supplier details. See `docs/IMPORT_V2_PROMPTS_PLUGIN.md` §2.

## 4. Image pipeline v2 (`server/importv2/images.js`)

Input: every image the extension or reader found — main gallery **and** description images.

1. **Fetch + dedupe** (code). Download once, store under `DATA_DIR/media`. Dedupe with a 64-bit dHash from `sharp` (resize 9×8 greyscale); Hamming ≤ 6 = duplicate, keep the larger one.
2. **Select + classify** (one vision call per product). Send all unique images as 384px thumbnails in one Vertex request to `IMPORT_VISION_MODEL` (default `gemini-2.5-flash-lite`, fallback the existing text model). Return per image: `keep`, `drop_reason`, `type` (`model|flatlay|detail|lifestyle|packshot|size_chart|banner|collage|other`), `variant` (colour or empty), `product_box` (fractions), `text` (`none|latin|chinese`), `quality` 0–1. Plus `order` (array of image ids) and `hero_per_variant`. Cache by sha256 of the sorted image hashes. The existing per-image `modelClient` call stays for v1 jobs.
3. **Crop** (code, `sharp`). `trim()` uniform borders first (kills white bars), then crop to the store/user aspect around `product_box` with 6% margin using the existing `server/crop.js` math. If the box can't fit the aspect without cutting the product: if the background is plain, `extend()` with the sampled edge colour (never white bars unless the background is white); otherwise mark the image `needs_extend` and drop it unless "AI extend" is on (Kie, off by default).
4. **Order + thumbnails** (code). Hero = best front `model` or `packshot` of the first variant; then model shots, details, lifestyle, back. Every variant gets the best image of its colour as its variant image. Drops: size charts (the size chart is rebuilt as text/table), banners, collages, any Chinese text. After that, **cap the gallery at 15 images** (target 10–15; most listings need fewer than 10). Always keep the hero and each variant thumbnail first; drop the lowest-quality extras.
5. **Generate** (Kie, optional per the dock): unchanged `kie.js`/`imagePipeline.js`, plus the detail-shot toggle.
6. **Checks** (code) → flags: fewer than 3 kept images (hard), variant without an image (soft), all images low quality (soft), Chinese text survived (hard).

Upgrade path (do **not** build now; note in progress doc): if live QA shows >10% loose crops, add BiRefNet-lite (MIT) via a sidecar for pixel masks, or Photoroom Remove Background API at $0.02/image for packshots.

## 5. Routes into the pipeline

### 5.1 Plugin (BRANDR dock), route #1
The BRANDR extension becomes the one extension (MOAR Send stays as is, no new work). Full dock layout, tag-chip rules, queued Send, shortcuts, and QoL are in `docs/IMPORT_V2_KEYWORDS_COPY.md` §8 — that file wins if this section disagrees.

Visible by default: store multi-select chips; **tag chips** exactly like today (e.g. `[MEN][SHOES]` — always visible, never under an Override; auto-detect pre-fills when possible; optional; a manual set always wins and drives the image-prompt path and our internal category; empty tags let Stage 1 decide; amber chip only when auto-filled tags disagree with Stage 1; never sent to Shopify as product tags); variant multi-select (select all / invert + colour thumbnail grid); image-gen toggle and aspect chips; **Send** and **Send & next tab**. Note / size chart is collapsed. Send is queued (returns a group id immediately; badge shows in-flight count; error toast with Retry). Remember last stores, image-gen, and aspect, including **per category**. Shortcuts: Enter = Send, S = stores, G = image gen. Must work on 1688 detail pages without a reload.

It posts to `POST /api/v2/import` (desk) or `POST /bot/v1/import` (bot). Scraped payload includes offer ID, all gallery + description image URLs, variants with supplier SKU ids, stock, cost, size table if present, plus `tags`, `tags_manual`, `note`, `size_chart_paste`.

### 5.2 1688 Finds and AI Picks, route #2
- **Supplier catalog scan (zero AI tokens).** New extension action "Scan suppliers": opens each vetted (approved) supplier's `offer_list_url` in a background tab one at a time (the owner's own logged-in 1688 session), reads the offer grid from the DOM (offer ID, title, thumb, price, sold count), paginates up to `SCAN_MAX_PAGES` (default 3), waits 4–8 s between pages, stops on any captcha/slider and reports it. Posts batches to `POST /api/v2/catalog`. Also a "Scan this page" button on any 1688 shop/list page.
- New table `supplier_offers` (offer_id PK, supplier_url, title, title_en, image_url, price_cny, sold, season, department, first_seen, last_seen, status `new|queued|imported|skipped`). Already-imported offer IDs (via SKU/metafield or `intake_jobs`) are marked `imported` in code.
- **Triage (cheap).** New offers are batched 50 titles per call to Flash-Lite: English title, department, season, `fit_score` 0–1 for each store's niche. Code then distributes the top `picks_per_week` per store into AI Picks (existing `pick_items`, `source='catalog'`), in-season first (`picks/engine.js` `seasonWindow`).
- **T'Challa** keeps dropping JSONL into Finds (unchanged) and, weekly, may add new suppliers to the CSV. The Grok browser is a **fallback only** when a scan is blocked.
- **Bulk add:** in Finds/AI Picks, select products → choose stores → **Import**. Agent defaults apply (supplier photos, store aspect, auto keywords; no dock tags, Stage 1 decides category). Same pipeline as 5.1.

### 5.3 Spy, route #3
- **Rip:** take the competitor's images (through the same select/crop pipeline), variants and price (exact competitor price, existing rule), and regenerate title, description and size chart in our format and store language. Optional "Regenerate images" toggle. SKU per §3.

## 6. Data (new tables, `server/importv2/schema.js`)

- `store_rules` (§2).
- `import_groups`: `id, source (plugin|finds|picks|spy|bot), source_url, offer_id, settings_json (stores, image mode, aspect, variants, ref thumbs, tags, keywords), images_json (shared prepared set), created_at, updated_at`.
- `intake_jobs` additive columns: `group_id TEXT DEFAULT ''`, `lane TEXT DEFAULT ''` (`ready|check|doubt|failed|done`), `confidence REAL DEFAULT 0`, `flags_json TEXT DEFAULT '[]'`.
- `import_doubts`: `id, intake_job_id, store_slug, kind, question, options_json, answer, remember INTEGER DEFAULT 1, answered_by (owner|bot), status (open|answered|expired), created_at, answered_at`.
- `edit_events`: `id, intake_job_id, store_slug, field, before, after, created_at` — written on every manual edit in review.
- `learn_rules`: `id, store_slug ('*' = all), scope (title|description|seo|variant|image|tags), kind (alias|rule|example), text, before, after, source (edit|answer|bot), hits INTEGER DEFAULT 0, active INTEGER DEFAULT 1, created_at`.
- `supplier_offers` (§5.2).

## 7. Doubts and learning (no fine-tuning)

**Confidence** = model `confidence` × code penalties (weak keyword overlap −0.1, missing cost −0.2, no size chart for apparel/shoes −0.15, variant/image mismatch −0.1, price outside store's band −0.1). Lane: `≥ ready_threshold` and no flags → Ready; `≥ 0.6` → Check; else or any hard flag → Doubt.

**Doubts** are one question with 2–3 tap answers plus "Other…". Generated by code from the flag (templates), not by a model. Examples: "Is this a dress or a long top?" [Dress] [Top]; "Cost missing. Use ¥ 68 from the page?" [Yes] [Enter cost]; "Green or Olive for this shade?" [Olive] [Green]. Ask only on hard flags. Batch them: Doubts lane shows all open ones as a stack; answering advances to the next.

**Learning:**
- Variant renames in review → `learn_rules(kind='alias')` immediately (code applies before the next copy call; zero tokens).
- Doubt answers with "Remember" (default on) → a rule (`kind='rule'`, templated text).
- Text edits to title/description/SEO → `edit_events`. Weekly (Sunday), one Flash call per store distills the last week's edits into ≤ 8 short rules; they appear in Store Settings → "Learned" for one-tap keep/remove. The last 3 approved listings per store+category are injected as few-shot examples.
- Prompt assembly order: store prompt → active `learn_rules` (max 12, newest/most-hit first) → 3 examples → product data. Cap the rules block at 600 tokens.

## 8. Bot API additions (`/bot/v1`, existing bearer auth, documented in `server/openapi.js`)

Designed so a Grok bot can run a full day in a few calls with small responses (≤ 4 KB each by default).

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/bot/v1/import` | One or many items: `{ items: [{ url \| payload, stores: [], images: {mode, aspect}, tags, keywords }] }` → group ids |
| `GET` | `/bot/v1/digest?since=` | One compact summary: counts per lane per store, open doubts (id + question + options), failed (id + error), learned-rule proposals. The bot's daily entry point |
| `GET` | `/bot/v1/doubts?status=open&limit=` | Open doubts, compact |
| `POST` | `/bot/v1/doubts/:id/answer` | `{ answer, remember }`; bots answer only factual doubts, owner gets the rest |
| `POST` | `/bot/v1/doubts/:id/escalate` | Leaves it for the owner, with a one-line note |
| `PATCH` | `/bot/v1/items/:id` | Fix fields: `title, description, seo_title, variants, tags, keywords, image_order, drop_images` (records `edit_events` with source bot) |
| `POST` | `/bot/v1/items/batch` | `{ ids, action: retry \| regenerate_copy \| regenerate_images \| skip }` |
| `GET/POST` | `/bot/v1/rules` | List / add a learn rule (`{ store, scope, text }`) |
| `POST` | `/bot/v1/catalog` | Bot-side catalog drop (same shape as extension) |
| `GET` | `/bot/v1/picks?store=&week=` | AI Picks for a store; `POST /bot/v1/picks` to add Romanoff's picks |

No endpoint approves into Shopify. Approval stays a human click (desk `POST /api/v2/review/approve`).

## 9. UI (match the desk exactly)

**Style:** compact dark macOS, Apple-level restraint. No blue borders, no hover links, no horizontal scroll at 390 px. Same sidebar on mobile behind the menu button; **no bottom tab bar** (remove any that exists). Color carries meaning only: green = Ready, amber = Check, purple = AI (Picks, generated), red = Failed. One primary button per screen.

**Sidebar (Products):** Imports · AI Picks ✦ · 1688 Finds · Spy · My Feeds. AI Picks uses a purple sparkle icon (reuse `extension-brandr/sparkle-icons.js` art).

**Imports**
- Top: store segmented control (`All · Adler House · Adler Bay …`, counts), lane chips (Ready, Check, Doubts, Failed, Done) with counts.
- **Batch review:** grid of up to 50 cards (hero image, title, price / compare-at, store flag, small flag dot). Ready cards are pre-checked. One primary button: **Approve 50 → Shopify drafts**. Keyboard: `J/K` move, `X` toggle, `Enter` open, `A` approve selected.
- **Product view (fixes the full-screen popup):** desktop = two-pane: list left, sticky panel right, `Esc` or × closes, `←/→` prev/next. Mobile = pushed page with a sticky top bar: `‹ Back`, `3 / 50`, Approve. Never a modal that traps the user. Images strip with drag-to-reorder, tap to drop, star = variant thumbnail.
- **Doubts lane:** one card at a time, big tap answers, "Remember" on by default.
- **Regenerate and brand in review:** see Auto Importer §§11–13. No extra review step before Send; Approve still creates drafts only.

**AI Picks:** per-store tabs; cards with purple ✦ badge and one-line reason; bulk select → stores → Import. Settings gear (top right) = picks per week per store.

**1688 Finds:** supplier list as clean rows: initial avatar, name, category, last scanned, new-offer count, status dot. One button "Scan suppliers" (shows how to run it from the extension if not installed). Product grid: newest first, store chooser for bulk import, multi-store allowed.

**Spy:** country filter/sort (from `spy_stores.market`), mobile grid = 3 cards per row (compact card: image, price only). Card action: Rip → stores.

**My Feeds:** default sort = newest added.

## 10. Allowed edits to existing files

`server/db.js` (one import + one call), `server/app.js` (mount `server/importv2/routes.js` on `api` and bot routers), `server/index.js` (start/stop weekly learn + triage scheduler), `server/openapi.js` (add §8), `server/shopify.js` (v2 SKU + metafields, still draft), `server/copy.js` (single-result v2 prompt builder in a new exported function; existing functions unchanged), `src/App.jsx`, `src/Shell.jsx`, `src/ImportPage.jsx`, `src/ProductPanel.jsx`, `src/AiPicks.jsx`, `src/FindsPage.jsx`, `src/SpyPage.jsx`, `src/SpyHome.jsx`, `src/MyFeeds.jsx`, `src/SettingsPage.jsx`, `src/styles.css` (append one `/* Import v2 */` block; you may delete rules only for the bottom tab bar), `extension-brandr/*`, `.env.example` (append). New code goes in `server/importv2/`, `src/importv2/`, `test/iv2-*`.

If the `support` branch has merged first, rebase onto it and keep both sidebar groups.

## 11. Screenshots (required; Playwright, `--no-save`)

Save to `docs/screenshots/import-v2/`. Take **each at 390×844 and 1440×900**. Look at them yourself and fix off-style issues before committing.

| Name | What |
| --- | --- |
| `imports-ready` | Store tabs, lane chips, 50-card batch grid, Approve button |
| `imports-panel` | Product view open (desktop two-pane, mobile pushed page with Back) |
| `imports-doubts` | Doubts lane, one question with tap answers |
| `images-before-after` | Raw supplier set vs selected/cropped/ordered set for one fixture |
| `ai-picks` | Purple ✦ Picks per store, settings gear |
| `finds-suppliers` | Supplier rows + Scan suppliers |
| `spy-country` | Country filter, 3-per-row on mobile |
| `store-rules` | Store Settings: language, size system, labels, threshold, Learned rules |
| `dock` | BRANDR dock with the four controls (render `extension-brandr` popup/dock HTML locally) |

## 12. Tests (`node --test`, new files)

- Schema idempotent; existing tables untouched except the four `intake_jobs` columns.
- `shoeChart` goldens (UK first for adler-bay, `SIZE (UK)` label; EU first + `GRÖSSE (EU)` for a mock `de` store).
- `translateVariant`: `green→Olive` (en), `Black→Schwarz` (de), learned alias wins over dictionary.
- SKU: `<offerId>-<skuId>` and fallback; Spy SKU format; v1 jobs unchanged.
- Image pipeline with fixtures: dedupe, size chart and Chinese-text images dropped, `trim()` removes a white border, crop hits the exact aspect, every variant has a thumbnail, no white padding added to a non-white background.
- Copy: one model call per store per product; fan-out to 2 stores gives 2 different titles and 1 shared image set.
- Lanes: thresholds route fixtures to Ready/Check/Doubt as specified.
- Learning: a variant edit creates an alias used by the next job; rules block ≤ 600 tokens.
- Bot API: digest ≤ 4 KB with fixtures; batch actions; no route can approve to Shopify; all Shopify payloads have `status: "draft"`.
- Catalog: posting offers marks already-imported offer IDs `imported`; triage batches 50 per call (count mock calls).

## 13. Milestones and acceptance criteria

- **M0.** Branch, progress doc, schema + seeds, mock fixtures. Tests green. Push.
- **M1.** Store rules + `locale.js` (language labels, variant translation, shoe charts) + v2 SKU/metafields. Store Settings fields. Goldens pass.
- **M2.** Image pipeline v2 (§4) with the before/after screenshot.
- **M3.** Unified pipeline: `import_groups`, multi-store fan-out, single-result copy, confidence + lanes, `POST /api/v2/import`. One model call per store verified by test.
- **M4.** Imports UI: store tabs, lanes, batch review 50, two-pane/pushed product view, keyboard. Bottom tab bar gone. Screenshots.
- **M5.** Doubts + learning loop (§7), Learned rules UI. Tests.
- **M6.** Bot API (§8) + OpenAPI docs. Tests incl. 4 KB digest.
- **M7.** BRANDR dock four controls + "Scan suppliers"/"Scan this page" + `/api/v2/catalog` + triage + AI Picks distribution. Mock scan fixture.
- **M8.** AI Picks, 1688 Finds, Spy, My Feeds UI changes (§9). Screenshots.
- **M9.** All screenshots at 390 and 1440 inspected and fixed. `npm test` and `npm run build` green, git clean, pushed. End with `DONE: import-v2 branch pushed`.

### Tony's live checklist (after Claude Code)

- Deploy the branch to a Railway preview first; run 10 real Adler House products through all three routes.
- Measure: kept/cropped image quality on 50 products (target ≥ 90% no touch), copy edits per product, Ready-lane share (target ≥ 70%).
- Run one supplier scan from the owner's Chrome; confirm no captcha storm.
- Then merge, deploy, and point Quentin/T'Challa/Romanoff at `/bot/v1/digest`.

## 14. Environment (append to `.env.example`, names only)

```
# Import v2
# IMPORT_V2_MOCK=1 uses fixtures (never in production)
# IMPORT_VISION_MODEL=gemini-2.5-flash-lite
# IMPORT_LEARN_CRON=0 turns the weekly rule distiller off
# SCAN_MAX_PAGES=3
```

## 15. Requirements checklist

Every item below is specified. The section is the one to follow.

- ✅ Three intake routes (Chrome plugin, 1688 Finds, Spy) into one pipeline — Goal, §1, §5
- ✅ Per-store language and shoe size system (store's country first; option label `SIZE (UK)`) — §2
- ✅ SKU = 1688 offer code (for BuckyDrop) — §3
- ✅ Multi-store adds share images, unique copy per store — §1, Auto Importer §4
- ✅ Clothing: 1 generated image per variant + optional close-up; home/generic: 1 lifestyle shot by default (configurable) + supplier details — §3
- ✅ Image select/crop, consistent aspect, no white borders, sort, per-variant thumbs, cap 10–15, description images allowed — §4 (gallery and description images in; cap in step 4)
- ✅ Keyword phrase in the owner's style, house rules, past examples — Auto Importer §§2–5
- ✅ Copy is only title, description, and SEO title — Auto Importer §4
- ✅ No Shopify product tags — Auto Importer §6
- ✅ Shopify taxonomy category set and verified by read-back — Auto Importer §6
- ✅ Image order pushed and verified by read-back — Auto Importer §6
- ✅ Teach-by-chat plus learning from edits — Auto Importer §7, §7 here
- ✅ Bots ask only on clear doubts (daily digest; not per product) — §7, §8, Auto Importer §7
- ✅ AI Picks (Romanoff) as their own per-store tab, purple ✦, weekly count setting — §2 `picks_per_week`, §9
- ✅ Spy sortable by country; 3 cards per row on mobile — §9
- ✅ My Feeds sorted newest first by default — §9
- ✅ Imports grouped by store (store segmented control) — §9
- ✅ Full-screen preview fixed (two-pane / pushed page, not a trapping modal) — §9
- ✅ Same sidebar drawer on mobile, no bottom tab bar — §9
- ✅ Pricing deterministic: round-up charm (4.99 / 9.99) and compare-at tiers — §0 rule 5
- ✅ Finds = in-season, unimported products from vetted suppliers; bulk add to one or more stores — §5.2
- ✅ Lanes Ready / Check / Doubts / Failed / Done; bulk approve as Shopify drafts — §1, §7, §9
- ✅ Never set products Active — §0 rule 4
- ✅ Image-prompt library expanded with parent fallback; Shoes and Bags prompts pending from the owner — Auto Importer §3
- ✅ Plugin **tag chips** stay visible like today (e.g. `[MEN][SHOES]`); auto-detect pre-fills; optional; manual set always wins (image prompts + internal category); empty → Stage 1 decides; amber chip only on auto-filled disagreement; never sent as Shopify product tags; dock speed QoL — Auto Importer §8, §5.1
- ✅ Regenerate in review (per-field + all copy, 3–5 SQLite versions, optional hint; image regen = one Kie call) — Auto Importer §11
- ✅ Images on the Railway volume (no Cloudinary/R2); 1600px cap; delete immediately after a verified Shopify push — Auto Importer §12
- ✅ No extra review step; lanes already are the review; Approve = Shopify drafts — Auto Importer §11, §9
- ✅ Brand names: built-in unique random names, no curated lists; Brand page merged into Prompts; Shuffle in review — Prompts/plugin §1, Auto Importer §13
- ✅ Description tones (Witty, Luxury, Persuasive, Emotional, Craftsmanship, Style, Comfort): one best full description + 3 hooks; tap/force expands in one Lite call; learn picks per category — Auto Importer §14
- ✅ Prompts page: tag tree with parent fallback, per-store overrides, scene presets, preview, version history — Prompts/plugin §2
- ✅ Home/generic lifestyle generation (Stage 1 decides when tags are empty; default 1 lifestyle + supplier details, count configurable) — Prompts/plugin §2, §3 of the SPEC
- ✅ Compact 360 px plugin dock (tags → scene thumbs → variants → stores, unique copy, shared images default, optional unique images) — Prompts/plugin §3, §5.1
- ✅ Scale plan for 500+/week (worker/Kie/sharp caps, Shopify points + 50k-variant/day-1000 rule, idempotent SKU, auto-retry, digest, Spy price flag) — Prompts/plugin §4–5
- ✅ Multiple Gemini and Kie API keys: secret pool, round-robin, per-key tracking, 429/quota failover + cooldown; Kie concurrency `3 ×` keys; never log keys — Prompts/plugin §4
- ✅ Shopify uploads: one sequential queue per store (stores in parallel), cost-aware throttle/backoff, idempotent retry — Prompts/plugin §4
- ✅ Prompts seed only the existing 5 paths plus parent fallback; the owner adds the rest later in the Prompts page — Prompts/plugin §2
