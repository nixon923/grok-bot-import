# FIX_S6 — Review speed + crop/gallery + remaining S5 leftovers

Repo: `grok-bot-import`. Base: `main` (`ca80984`). Do **not** touch `Product-Import-Employee-v2` except as **read-only** reference for Part B.
Test command (no paid API keys, must pass 100%):
`env -u KIE_API_KEY -u VERTEX_SERVICE_ACCOUNT_JSON -u SHOPIFY_API_KEY_ADLER_HOUSE -u SHOPIFY_API_SECRET_ADLER_HOUSE -u GEMINI_API_KEY -u GOOGLE_API_KEY npm test`

Diagnosed read-only on prod job `ij_ad6c4489c9ca` (1688 offer `999049651986`, Adler House, plugin source, lane `check`). No Shopify writes, no paid AI.

## Locked rules (do not break)
- `LISTING_ALL_IN_ONE` / `SEO_TITLE_SIMPLE` stay byte-identical (enforced by test).
- Pricing: `6.858` CNY/USD (`server/charmPricing.js`), 33–34% COGS, charm pricing.
- Shopify push: **DRAFT only** (never Active). `vendor` = store name. `productType` from fixed categories only (`WOMEN|MEN` × `CLOTHING|BOTTOMS|SHOES|BAGS|ACCESSORIES`, plus `HOME`, `MISC`). Plural **BOTTOMS**, never BOTTOM. GMC collection = Adler House only.
- Tests must mock all AI/Shopify calls. Never print secrets. Never force-push.

## Design goal (500+ reviews/day)
Jobs-to-be-done: confirm a nearly-finished draft, catch exceptions, move on. Pipeline does ~95% (dedupe, quality drop, auto-sort, auto-crop, charm price, colour cleanup, size chart HTML). Human only confirms flags and occasional image/crop edits.

Keep the product-page layout Tony liked: images left; title, SEO, price, compare-at, COGS/weight/BEROAS, variants, description, size chart on the right; exceptions (`Needs your eye`) first.

Keyboard (already J/K next/prev, A approve — extend, do not remove): `X` remove focused image, `1–9` jump to thumbnail, drag to sort. Queue filmstrip of remaining Review jobs at the bottom of the panel. Bulk-approve items with no hard flags (Part A can add the API + a conservative button; do not auto-push).

---

## Root causes (verified)

1. **Auto generated 3:4, not 1:1.** Crop itself was correct (`image_pipeline.shape = 1:1`). Two bugs produced the 3:4 *generated* image: (a) plugin Auto sends `aspect: importSettings.imageAspectRatio || '4:5'` (`extension-brandr/content.js` ~743 and `agentPayload.js` ~442) because Auto is `''`; (b) `generateV2Images` (`server/importv2/imageGen.js:122`) uses `storeRules.default_aspect` **first**, and both stores are `'3:4'` in `store_rules`. So Kie gen + `cropToFile` ran at 3:4 even after Auto crop chose 1:1.
2. **Brand "Xena".** `server/importv2/brandName.js` picks from a large people-name list that includes `Xena`, ornate names (`Célestine`, `Mélisande`, `Églantine`), and no product-word list. `generateBrandName` ignores category, so a jacket can get a warrior-princess name and a watch can never get `Ridge` / `Velocity`.
3. **Price / COGS / compare-at / weight all "—".** 1688 *did* send `unitPriceRMB = 110`, `domesticShippingRMB = 10`, and `variantCombinations[].weight = 800`. But `unitWeight = 0` (plugin copies pack `fields.unitWeight` only, `1688-extract.js` ~1936, and never backfills from combo weight). Pipeline never writes charm prices onto `copy.price`. Review `reviewEconomics` (`ImportsPage.jsx` ~65–79) only reads `payload.cost_cny` / `weight_g`, ignoring `unitPriceRMB` and combo weight — so the panel shows em dashes even though cost exists. (Pipeline `hasSupplierCost` already treats `unitPriceRMB` as cost, so there was no `missing_cost` flag.)
4. **Variant names.** S5 correctly flagged `"Picture color"` as a supplier code, but Vision returned `colourDetections: { "Picture color": "Picture color" }`, so `cleanColourName` kept the code. No preset alias table exists yet (`Olive → Green`, `Apricot → Beige`).
5. **Size chart `\n\n\n`.** `payload.ai_size_chart_html` is a *JSON-encoded* string (`"\"Size Chart\\n<table..."`). `sanitizeSizeChartHtml` (`sizeChart.js:39`) does not unwrap fences/quoted JSON or unescape `\n`. Review then `dangerouslySetInnerHTML`s that quoted text, so the escapes show as literal characters. A real table is inside once unwrapped.
6. **Colour thumbnails.** `shopifyOptions.Color.values[].imageUrl` and `image_pipeline.variantImages` already exist; Review `VariantChips` has no UI to pick a gallery image as the swatch for each colour.
7–8. **Crop editor + gallery.** See Part B. Data issues under the bad UI, for Part A: `buildPanelImages` concatenates generated + cropped pipeline URLs + raw supplier URLs (dedupe is exact-URL only, so every crop is a "duplicate" of its alicdn original) and includes the size-chart image (`payload.images[7]`). Effect at `ImportsPage.jsx:426-445` always `setShot(0)` when `payload` / `initialImages` / `copy` change, so polling/re-render bounces the hero to the first image. Pipeline already dropped exact dupes / low quality / some text graphics (`dropped` 15, gallery 9) but Review added the originals back.
9. **Queue in the review modal.** The panel only shows `index / total` and ‹ ›. No filmstrip of the rest of the Review lane.
10. **Product category "not set".** `copy.product_type` is `WOMEN>CLOTHING` and `suggested_taxonomy_gid` is `gid://shopify/TaxonomyCategory/aa-1-10-2`, but Review never *displays* product type or category, and `shopifyPush.js` (~326–331) builds the draft with `productType` only and an explicit `// NO category — set separately after push` that never happens.

Leftovers still open: Spy FX is a fixed table (`server/spy/fx.js`); Spy bulk import has no tag chips; Retry re-runs the whole job; `majorityShapeFromDimensions` has no `2:3` bucket (ratios `< 0.76` all become `3:4`); copy regen/compare *state* still loads in `V2Panel` but the old compare-title UI is gone from the product-page layout; image-first keyword step is unbuilt; `railway.toml` must migrate before 1 Dec 2026.

---

## PART A — cheap Cloud Agent (composer-2.5)

Model: **composer-2.5** (tight context). Branch: `s6-fix` from latest `main`. Commit and push. **Do not merge or deploy.** Do not edit crop-editor overlay UX or the gallery grid layout (Part B). You may change `buildPanelImages` and the bounce `useEffect` because those are bugs, not the redesign.

### A1. Auto / generated shape defaults to 1:1
- Plugin: Auto (`photoShape === ''`) must send `aspect: 'auto'` or omit it — **never** coerce to `'4:5'`. `shape_locked` stays false. Button tooltip should say “majority of supplier photos, default 1:1”, not “store default”.
- `generateV2Images`: aspect = `payload.image_pipeline.shape` || (locked `settings.shape` / `settings.aspect`) || `'1:1'`. **Do not** prefer `storeRules.default_aspect` for Auto jobs.
- `majorityShapeFromDimensions`: add a `2:3` bucket (e.g. `< ~0.72` → `2:3`, `0.72–0.76` → `3:4`). Unknown/tie → `1:1`.
- Tests: Auto payload does not become `4:5`; gen aspect uses pipeline shape `1:1` even when store default is `3:4`.

### A2. Brand names
- Curate `brandName.js`: simple, high-perceived Western/French *people* names (add `Alessia`, `Graham`, `Amber`, `Arlo`; drop or demote `Xena` and very ornate forms). Keep denylist. Still one word, not a real brand.
- Add a small `PRODUCT_WORD_NAMES` list (`Ridge`, `Velocity`, …) used **only** for watches, shoes / footwear, outdoor / trekking, bags — never for a normal clothing jacket. Pass category/tags into `generateBrandName`.
- Tests: jacket / `WOMEN>CLOTHING` never picks from the product-word list; a shoe/watch can; `Xena` is not in the clothing pool.

### A3. Weight → charm price on the Review payload
- Plugin: if `unitWeight` is missing/0, set it from median/max positive `variantCombinations[].weight` (this job would be `800`).
- Pipeline: set `payload.cost_cny` from `unitPriceRMB` / `price_cny` when unset; set `payload.weight_g` from `unitWeight` or combo weight; run existing `landedFromSupplier` + `quoteFromCogsV2` and write `copy.price`, `copy.sale_price`, and compare-at (store rules) onto the stored copy **before** Review. Use locked `6.858`.
- Review `reviewEconomics`: use `unitPriceRMB` and `weight_g` / `unitWeight` / combo weight as fallbacks so the panel cannot show "—" when those fields exist.
- Tests with this job’s numbers (`110` CNY + `10` domestic + `800` g, Adler House): price, COGS, compare-at, and weight are present and non-zero.

### A4. Colour cleanup presets + Vision retry
- Add a preset alias map in `variantCleanup.js` (case-insensitive): at least `Olive → Green`, `Apricot → Beige`. Apply after title-case, before doubting.
- If a name matches `SUPPLIER_CODE_RE` and Vision echoes the same code (or is empty), do not keep `"Picture color"` — treat as missing, leave the soft flag, and if a *real* colour was detected on that SKU’s image (`image_pipeline.gallery[].colour` when it is not itself a supplier code), use that.
- Tests: `Olive`→`Green`, `Apricot`→`Beige`; `"Picture color"` + useless detection stays flagged and does not stay as a cleaned colour if a real gallery colour exists.

### A5. Size chart HTML unwrap
- In `sanitizeSizeChartHtml` (or immediately before): strip markdown fences; if the text is a quoted / JSON string, `JSON.parse` or unescape; turn literal `\n` into newlines; then sanitize. Must produce a real `<table>`.
- Test: the exact stored `ai_size_chart_html` shape (leading quote + `\\n` + escaped table) renders to HTML containing `<table` and no visible `\n` sequence.

### A6. Colour variant thumbnail picker
- In Review variants, each colour gets a small swatch that opens the current gallery (or a compact picker) so Tony can set that colour’s thumbnail. Persist (PATCH job payload / existing image route). Prefer existing `variantImages` / option `imageUrl`.
- Keep it minimal; no new crop UI.

### A7. Gallery composition + bounce (not the grid redesign)
- `buildPanelImages`: **generated + `image_pipeline.gallery` only**. Do not append raw `payload.images` supplier URLs. Never include `sizeChartImageUrl` / `sizeChartCandidates` / `image_pipeline.sizeCharts` in the product gallery (those stay under Size chart).
- Auto-sort on build (also write this order back when the pipeline finishes): generated and on-model first, then clean product shots, white-background / packshot last.
- Bounce: do **not** `setShot(0)` unless `job.id` changed. If the current URL is still in the new list, keep its index.
- Tests: size-chart URL excluded; supplier alicdn URL that already has a pipeline crop is not a second tile; changing `payload` without changing `job.id` does not reset the hero in a unit-testable helper (extract the index-preserve function if needed).

### A8. Product type + category in Review; apply taxonomy on draft
- Show **Product type** (`copy.product_type`, e.g. `WOMEN>CLOTHING`) in the Review details (editable only via the existing tag/type rules — no free text, no `BOTTOM`).
- Show suggested Shopify product category (the stored GID is enough, with a short label if you already have a map).
- In `shopifyPush.js`, actually apply `suggested_taxonomy_gid` on the draft after `productSet` (the comment already promised this). Still DRAFT-only. If the Admin API field is rejected, surface the error in `shopify_push_error` — do not make the product Active.
- Test: Review JSON/display includes `WOMEN>CLOTHING`; push input or follow-up mutation includes the stored GID; status remains `DRAFT`.

### A9. Leftovers if time (same branch, no scope creep)
- Review queue filmstrip (thumb + title of other Review jobs) at the bottom of the panel; click jumps. Keyboard J/K already move — keep them in sync.
- Restore compact regen/compare controls for title / SEO / description using the `regen` state already fetched in `V2Panel` (do not change locked prompts).
- Retry: if you can identify a failed *step* cheaply, retry that step; otherwise leave a clear label that Retry re-runs the pipeline (do not invent a fragile partial-retry).
- Spy: do not build live FX in this pass unless it is a 10-line comment + TODO. Tag chips on Spy bulk can wait.
- Do **not** migrate `railway.toml` here (deadline 1 Dec 2026 — separate task).

### Part A acceptance
- New `test/s6-partA.test.js` covering A1–A5 and A7 at minimum, plus existing suite green with keys unset.
- `npm run build` succeeds.
- No Shopify writes, no real Vertex/Kie calls in tests.

---

## PART B — Claude Opus only (fresh session): crop editor + gallery grid UX

Branch: `s6-crop` from latest `main` (or from `s6-fix` if Part A has already landed — prefer `main` + rebase if needed). **Commit and push. Do not merge or deploy.** Do not change locked prompts, pricing, Shopify push, brand lists, or plugin aspect defaults (Part A).

Read-only reference: https://github.com/nixon923/Product-Import-Employee-v2 — its crop UI (single image, **fixed-ratio** box, **drag to move and resize**). Do not copy code verbatim; improve it.

### What is wrong today
The 1688 editor shows a **before/after pair** for every photo and three actions labelled **Hero / Drop / Crop**. That is not how Tony thinks. He wants one image, obvious actions, a crop box that behaves like the old app, and almost no work at 500 products/day because auto-crop already ran.

### Build this
1. **Gallery (left column of the existing product-page layout)**  
   An expanded thumbnail **grid** of kept images (the list Part A already cleaned). See all at once. Hover/select: **Remove** (X / keyboard X). **Drag to reorder**. Click to make hero (or a quiet “Hero” on the focused tile only). No before/after pairs in the grid.

2. **Crop as an overlay, not a second copy of the gallery**  
   One “Adjust crop” (or double-click) opens an overlay on the **original** source image with a **fixed-ratio** box matching the job shape (1:1, 4:5, 2:3, 3:4). Drag to move; drag handles to resize; box stays on-ratio and inside the image. Save calls the existing `POST /api/v2/jobs/:id/images` `action=crop` (`cropBox` fractions). Cancel closes. Keyboard Esc closes.

3. **Automation, not more buttons**  
   Pipeline crop is the default (already stored as `pipeline_url`). The overlay is for exceptions. Add **“Accept all crops”** (no-op if already cropped) and **“Re-crop all to this shape”** only if the shape `action=shape` endpoint already exists — one click, no per-image tour. Do not add new AI models or paid calls.

4. **Queue filmstrip** at the bottom of the Review panel if Part A has not already added it: remaining Review jobs, click to switch, keep J/K.

Keep CSS in `src/styles.css` under `iv2-` classes. Mobile: grid wraps; overlay is full-width. Plugin-only crop stays 1688/plugin (`job.source === 'plugin'`).

### Part B acceptance
- Tests for overlay cropBox math (ratio locked, clamped 0–1) if you add a helper; existing `test/s5-crop.test.js` still passes (plugin-only, bounds, persist).
- No Hero/Drop/Crop mystery row of before/after pairs.
- `npm test` (keys unset) + `npm run build`.
- No merge, no deploy, no prompt/pricing/Shopify-status changes.

---

## Split
| Work | Who |
|---|---|
| A1–A9 bugs, pricing, names, chart HTML, gallery data, category, leftovers | composer-2.5 on `s6-fix` |
| Crop overlay + gallery grid UX | Claude Opus on `s6-crop` only |
| Live FX, Spy bulk chips, railway.toml, image-first keywords | later, not this brief |

## Claude paste (one line)
`Read docs/handoff/FIX_S6.md and complete only Part B (crop editor + gallery grid UX). Branch from latest main as s6-crop, commit and push. Don't merge or deploy. Don't change locked prompts, pricing, or Shopify push.`
