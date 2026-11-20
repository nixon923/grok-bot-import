# FIX_S5 — Urgent Bugfixes + Review Overhaul + Spy & Plugin Upgrades

Repo: `grok-bot-import`. Base branch: `main` (`c545d84`). Do NOT touch `Product-Import-Employee-v2`.
Test command (no paid API keys, must pass 100%):
`env -u KIE_API_KEY -u VERTEX_SERVICE_ACCOUNT_JSON -u SHOPIFY_API_KEY_ADLER_HOUSE -u SHOPIFY_API_SECRET_ADLER_HOUSE -u GEMINI_API_KEY -u GOOGLE_API_KEY npm test`

## Locked rules (do not break)
- `LISTING_ALL_IN_ONE` / `SEO_TITLE_SIMPLE` prompts stay byte-identical (enforced by test).
- Pricing: `6.858` CNY/USD fixed (`server/charmPricing.js`), 33–34% COGS, charm pricing; cost per item sent.
- Shopify push: **DRAFT only** (never Active), no Shopify tags, no Shopify category, `vendor` = store name, `productType` from fixed categories only (`WOMEN>{CLOTHING,BOTTOMS,SHOES,BAGS,ACCESSORIES}`, `MEN>{same}`, `HOME`, `MISC`), GMC collection = Adler House only.
- Tests must mock all AI/Shopify calls. Never print secrets. Never force-push.

---

## PART 1 — URGENT (cheap Cloud Agent, tight scope)

Model: **cheaper/fast cloud agent model** (keep context & edits tight). Branch: `s5-p1` from `main`.

### 1.1 B1 — Prompt saving bugs (`src/importv2/PromptsPage.jsx`, `server/promptLibrary.js`)
Root causes verified:
- `PromptsPage.jsx:233` (override store chips) and `:417` (House Rules store filter) share the same `storeSlug` state — clicking a store in House Rules silently switches the editor out of `Default` (`*`) into Store Override mode, hiding `Base prompt`.
- `PromptsPage.jsx:144-165` saves category then loops backgrounds; any background error aborts before `setNotice('Saved.')` while `<Banner>` sits above `.pv2-layout` outside the scrolled editor pane.
- `server/importv2/schema.js:118` `prompt_versions` is never written on save (`PromptsPage.jsx:102` always empty).
- `server/promptLibrary.js:194` `normalizeCategoryPath` rejects single-segment paths (`HOME`, `MISC`).
- `PromptsPage.jsx:14-27` still has the stale 2-word `generateBrandName()` instead of calling `brandName.js` rules.

Fix:
- Decouple `ruleFilterStore` from `overrideStoreSlug` in `PromptsPage.jsx`.
- Put inline save status/error right next to the Save button in addition to top Banner; save category and surface per-row background errors cleanly without losing category save feedback.
- Record a row in `prompt_versions` whenever `saveLibraryCategory` updates `base_prompt`.
- Allow single-segment fixed paths (`HOME`, `MISC`) in `normalizeCategoryPath`.
- Replace `PromptsPage.jsx` preview generator with an endpoint/helper using `server/importv2/brandName.js` (one word, Western/French, blocklisted).

### 1.2 B2 — Zero images in Review, broken Kept thumb, Vision 404, SEO lint false fails
Root causes verified on prod job `ij_ad6c4489c9ca`:
1. **No `/m/pipeline` route (`server/app.js`)**: `pipeline.js:519` writes cropped files to `<dataDir>/pipeline-images/<jobId>/<filename>` and `ImportsPage.jsx:849,873` requests `/m/pipeline/${img.filename}`. `server/app.js` has no `/m/pipeline` route, so `express.static`/SPA fallback (`server/app.js:1070`) serves `200 text/html` (`index.html`, 922 bytes) -> broken `<img>` (alt text only).
2. **Hero & gallery ignore real images (`src/importv2/ImportsPage.jsx:211,313,330`)**: `ImportsPage` reads `payload.images?.gallery`, which is `undefined` because plugin imports store `payload.images` as an Array of supplier URLs (`server/intake/normalize.js:104`). Meanwhile `payload.image_pipeline.gallery` and `payload.generated_images` (`/m/<token>`) are ignored by the main hero/thumbnails -> renders `'B'` placeholder.
3. **`Vertex 404` kills Vision triage (`server/importv2/imageVision.js:11`, `server/importv2/copyV2.js:87-112`)**: Prod uses Vertex (`us-central1`) with no Gemini API key fallback. `gemini-2.5-flash-lite` returns **HTTP 404** in `us-central1` (`copyV2.js:285` only worked because `runWrite` had a `WRITE_MODEL -> UNDERSTAND_MODEL` fallback). `imageVision.js:11` (`VISION_MODEL = 'gemini-2.5-flash-lite'`) has no fallback, so `imagePipeline2` falls back to `heuristicTriage`, which falsely dropped 17 collage panels as `chinese_text` and 3 more as `text_graphic` -> `Only 1 image(s) kept`.
4. **SEO lint false fails (`server/importv2/seoLint.js:249-259`, `server/importv2/pipeline.js:416`)**: All 6 candidates failed `unsupported_claim: fur` even though `stage1.features` included `"Faux Fur"`. `seoLint.js` checks `titleLower.includes('fur')` vs `!evidenceLower.has('fur')` without checking if `'fur'` is a token/substring of an evidenced phrase (`'faux fur'`), and `pipeline.js:416` omits `stage1.keyword_phrase`, `payload.title`, `payload.titleKeywords`, and `payload.materialAttrs` from `evidence`.

Fix:
- Mount `GET /m/pipeline/:jobId/:filename` (and legacy-safe `GET /m/pipeline/:filename` searching/resolving safely within `pipeline-images/`, path-traversal guarded) in `server/app.js`, and store `jobId` + URL `/m/pipeline/${jobId}/${filename}` in `imagePipeline2`/`pipeline.js` + `ImportsPage.jsx`.
- Build card & panel gallery from `[...generated_images, ...image_pipeline.gallery, ...supplierImagesFallback]` so generated, cropped kept, and supplier photos all show in Review.
- In `callV2Model` (`copyV2.js`) or model constants (`imageVision.js`, `pipeline.js:309`): default to `gemini-2.5-flash` (or automatically fall back to `gemini-2.5-flash` on `404` when using `gemini-2.5-flash-lite` on Vertex). Never silently lose Vision triage to a 404.
- In `seoLint.js`: split evidenced phrases into tokens AND match word boundaries so `"Faux Fur"` satisfies `'fur'`/`'faux fur'`; pass `stage1.features`, `stage1.keyword_phrase`, `payload.title`, `payload.titleKeywords`, `payload.materialAttrs` into `evidence` in `pipeline.js:416`.

### 1.3 B3 — Missing size chart for apparel (`server/importv2/pipeline.js:290-324, 573-595`)
Root causes verified:
- `pipeline.js:309` hardcodes `model: 'gemini-2.5-flash-lite'` -> `Vertex 404` -> `payload.ai_size_chart_html` never populated.
- `pipeline.js:574` marks `effectiveHasSizeChart = false` when `stage1.size_chart_missing` is true even if `payload.size_chart` has `image_url`.
- `pipeline.js:589` checks `stage1.variants` for sizes instead of `payload.shopifyOptions`, making `no_size_chart_apparel` a hard flag even when `XS/S/M/L` exist.

Fix:
- Use `gemini-2.5-flash` (with 404 fallback) for size chart extraction; if `sizeChartImageUrl` exists and extraction fails, keep `size_chart_image_url` visible in Review with a clear retry button.
- Check `payload.shopifyOptions` for sizes when deciding soft vs hard flag; display size chart HTML / source image in Review.

### 1.4 B4 — Variant names not cleaned & not pushed (`server/importv2/variantCleanup.js`, `shopifyPush.js`, `pipeline.js`)
Root causes verified:
- `variantCleanup.js:26`: `STOCK_CODE_RE = /\b[A-Z0-9]{6,}\b|\b\d{5,}\b/gi` has `/i`, matching **any 6+ letter English word** (`Picture`, `Apricot`, `Burgundy`, `Yellow`, `Coffee`, `Champagne`). On `"Picture color"`, it stripped `"Picture"` -> `"Color"`!
- `shopifyPush.js:117-143`: `parseVariants` never applies `payload._cleanedColours` / `payload._colourRenames`.
- `pipeline.js:491`: runs `cleanColourOptions` *before* `runImagePipeline2`, so `geminiColourMap` is empty and junk/code names (`Color`, `Picture color`) aren't replaced by Vision-detected SKU colours.

Fix:
- Remove `/i` from `[A-Z0-9]{6,}` (must require at least one digit or all-caps code like `/(?<![a-z])\b(?=[A-Z0-9]*\d)[A-Z0-9]{6,}\b|\b\d{5,}\b/`), and add `"Picture color"` / `"Color"` / `"Colour"` / `"As shown"` to `SUPPLIER_CODE_RE` so they trigger Vision colour replacement or a Review colour flag.
- Run Vision colour mapping first (or re-run `cleanColourOptions` with `geminiColourMap` after `imagePipeline2` when `geminiColourMap` has hits), and apply `payload._colourRenames` inside `shopifyPush.js:parseVariants`.
- Apply Doubt answers (e.g. shoe gender `Women`/`Men` → update `payload.tags` to include `WOMEN`/`MEN`).

### 1.5 B5 — Auto photo shape from supplier image majority (`server/importv2/pipeline.js`, `imagePipeline2.js`)
Root cause: `resolveShape` falls back to `store_rules.default_aspect` (`3:4`), forcing square (`1440x1440`) supplier photos into `3:4` crops.
Fix: In `Auto` (when plugin `shape_locked` is false and no learned override exists), inspect downloaded supplier image dimensions (`afterCheap` / `downloaded`): pick the majority bucket (`0.88 <= w/h <= 1.14` → `'1:1'`, `0.76 <= w/h < 0.88` → `'4:5'`, `< 0.76` → `'3:4'`/`'2:3'`), with **`'1:1'` as default** when tied/unknown. Manual plugin pick (`shape_locked`) always wins. Record reason e.g. `auto:majority-1:1`.

### 1.6 Review panel essentials (`src/importv2/ImportsPage.jsx`, `server/importv2/routes.js`)
- **Gallery with hero + thumbnails** on the left (Shopify product-page style, `flex`/`grid` responsive), **details on the right**: Title, SEO Title, Brand Name + Shuffle, COGS (computed via locked 6.858 + shipping/weight), Price + BEROAS (calculated from price & landed COGS), Weight, Variants (colours + sizes editable), Size chart preview, Description HTML, Flags/Doubts.
- **Sticky review panel on top** (pin panel header + sticky positioning on desktop/scroll).
- **Delete imports**: `DELETE /api/v2/imports/:id` (plus bulk delete selected) in UI and server.
- **Per-import progress & retry**: show job stage/step status (`fetching` / `cropping` / `copy` / `ready` / `pushing` / `done` / `failed`) on cards & panel, auto-poll while any visible job is active (`queued`/`processing`/`pushing`), and Retry button for failed jobs/steps.

**Part 1 Acceptance Tests** (`test/s5-part1.test.js` + existing suite):
- `GET /m/pipeline/:jobId/:filename` returns `200 image/jpeg` (path traversal returns 400/404).
- `callV2Model` retries `gemini-2.5-flash` when `gemini-2.5-flash-lite` 404s on Vertex.
- `seoLint.lintSeoTitle` passes `"Faux Fur"` when evidence has `'Faux Fur'`.
- `cleanColourOptions(['Apricot', 'Burgundy', 'Picture color', 'Dark brown'])` preserves `Apricot`/`Burgundy`/`Dark Brown` and flags or maps `Picture color` (never outputs `'Color'`).
- `shopifyPush` applies `payload._colourRenames` to variants.
- `resolveShape` picks `'1:1'` when majority of supplier images are square.
- `DELETE /api/v2/imports/:id` deletes job + doubts.
- `saveLibraryCategory` writes `prompt_versions` and accepts `HOME`/`MISC`.

---

## PART 2 — Claude Opus (after Part 1 merges)

Model: **Claude Opus**. Branch: `s5-p2` from updated `main`.

### 2.1 1688-only inline crop editor in Review view
- Only when `job.source === 'plugin'` / 1688 URL: in the Review gallery view, show a single combined panel tab/section listing **all 1688 source images** (kept vs dropped/not imported, original vs cropped preview side-by-side).
- Click any image -> interactive **drag-to-crop box** (aspect-locked to job shape, or unlockable) + Save re-crops server-side via `sharp` (no paid AI calls), plus one-click Keep / Drop / Set Hero.

### 2.2 Image-first keyword step for titleless/non-1688 sources
- In `copyV2.js` (`runUnderstand`), if source title is missing/short/code-only (`source !== 'plugin'` or unusable title), inspect product images first to derive a clean Google-shopping English `keyword_phrase` before feeding the locked listing/SEO prompts.

### 2.3 Spy upgrades (`server/spy/`, `src/SpyStore.jsx`, `server/importv2/`)
- **Bulk import** from Spy store lists using the v2 pipeline (`source: 'spy'`) with same options as plugin (store(s), category chip, style chip, photo shape).
- **Currency conversion**: convert competitor store currency (USD/EUR/GBP/AUD/CAD etc.) to target store's currency when computing reference prices.
- **Size chart & shoe system**: extract size chart from competitor Shopify `body_html` or product metafields (common size-chart app keys); if none, show "No size chart". For shoes, always use our store's shoe size chart and normalize to target store's shoe system (detect mislabeled charts/variants e.g. UK store using US shoe sizes and convert).
- **Manual COGS section**: input box in Spy/Review for supplier cost (e.g. from AliPrice / AliExpress) that recalculates retail price at 33–34% COGS with charm pricing (`6.858` CNY/USD locked for CNY, direct FX for USD/GBP).
- **Competitor-Spy copy prompt**: separate copy prompt option/set for `source === 'spy'` so competitor products get fresh brand, title, description, and SEO title without copying competitor copy (keep locked `LISTING_ALL_IN_ONE` / `SEO_TITLE_SIMPLE` prompts untouched and byte-identical; add a separate `spy_listing` / prompt key tested independently).

**Part 2 Acceptance Tests**: crop save endpoint re-crops JPEG to box; Spy bulk v2 import; currency conversion + COGS-driven price; shoe US→UK detection/normalization; Spy prompt does not alter locked prompts.

---

## PART 3 — Chrome Plugin QOL (Low Priority, Claude / Sonnet)

Model: **Claude Sonnet** (or low-cost cloud agent). Branch: `s5-p3` from `main`. Bump `extension-brandr/manifest.json` → **1.7.0**.

1. **Three-pill dropdown tag UI** (`[WOMEN][CLOTHING][CAFE]`): replace multi-row chip grid with compact 3 pills (Gender/Group · Category · Optional Background/Style). Clicking any pill opens a dropdown of valid fixed options (no typing).
2. **Resizable + minimal width**: drag handle to resize dock width down to a compact minimum (`~260px`), persisted in `chrome.storage.local`.
3. **Dock-to-sidebar toggle**: pin/stick dock flush to browser viewport edge as a collapsible sidebar.
4. **Local vs Hub strict isolation**: Local mode keeps original endpoints, taxonomy, and settings completely untouched; Hub mode keeps its own separate storage keys & endpoints.
5. **Shoe drag-select EU range + Clothing `3↓`**:
   - When `SHOES` tag selected: hide `1↓`/`2↓` buttons; add a compact drag-select EU size range control (e.g. 35–42) that passes normalized EU sizes to the hub for US/UK translation.
   - When `CLOTHING`/`BOTTOMS` selected: add `3↓` (`sizeShiftDown3`) alongside `1↓`/`2↓` (server `applyShiftDown` supports 3-step shift).
6. **Fast variant title edit**: `ArrowUp` / `ArrowDown` inside variant name inputs moves focus directly to the previous/next variant row.
