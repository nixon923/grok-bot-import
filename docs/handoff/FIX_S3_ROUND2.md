# FIX_S3_ROUND2: Session 3, round 2 (Claude Code brief)

## How to run
- **Model:** Opus. Not Sonnet 1M, not Haiku.
- **Start:** `git checkout import-quality && git pull`. The head must contain `551724e` (S3 core polish). Run `npm ci && npm test` and make sure it's green first.
- **Finish:** commit, then `git push` to `import-quality` (never force-push, never merge), then tell Tony. Tony reviews, runs the contact sheet and merges.
- **Hard rules:**
  - DRAFT only, no tags, no Shopify category on push.
  - **No paid calls in tests or scripts:** mock Gemini, Vertex, Kie and Shopify.
  - **Never edit the original prompts** (`LISTING_ALL_IN_ONE_*`, `SEO_TITLE_SIMPLE_*`, size-chart prompts). `test/prompt-fidelity.test.js` stays green.
  - Never modify Product-Import-Employee-v2.
  - Never print or commit secrets.

## Why this round
Tony ran `runImagePipeline2` on the real loafer (offer 733419122555) and got **3 of 37 photos kept**:
- the exposure filter (`imageFilters.js:246`) threw out every clean white-background shot
- 8 different photos were marked as duplicates
- no colour got a photo
- the hero was a model + shoe collage

The fix is architectural: **code does only the dumb checks, and Gemini makes the judgment calls.**

**Acceptance on the loafer fixtures:**
- **≥ 8 good photos** kept, and the hero is a clean full-shoe shot
- every colour has a photo
- no Chinese text in any output, and no product cut off
- ≤ 1 lifestyle image
- all outputs are the chosen shape at 1080 px wide
- **under 10 s** and under 1¢

---

## 1. Photo selection redesign

### 1.1 Code filters (the only non-AI rejects)
- **Remove** exposure, aspect-ratio, blur and entropy as hard rejects. They may be computed as *signals* passed to Gemini or the fallback, but they never drop anything on their own.
- **Keep:**
  - **Too small:** short side < 500 px (`too_small`).
  - **Duplicates:** exact sha256 matches, plus near-exact matches judged on **trimmed content** (strip uniform borders first). Same cluster only if **dHash ≤ 5 AND pHash ≤ 6**. Keep the largest/sharpest image, ties to gallery → sku → description.
- **Test on the real fixture:** the three white-background side views are not dupes of each other or of the on-model shots. Only true re-uploads cluster.

### 1.2 One Gemini call per product (`imageVision.js`)
- **Call:** cheapest Flash-tier through `callV2Model`, batched (≤ 30 thumbnails at 384 px, labelled `#i`), temperature 0, JSON schema, one retry on invalid JSON. Log tokens and cost; the target is < $0.01.
- **Prompt:** pass the title, gender/department and the English colour list.
- **Per image:**
```json
{ "i":0,
  "type":"product_clean|on_model|detail|lifestyle|collage|size_chart|text_graphic|packaging|other",
  "chinese_text":false, "other_text_or_logo":false, "text_box":[x,y,w,h]|null,
  "quality":1-5, "hero_score":0-10, "full_product_visible":true,
  "view":"front|side|back|top|sole|three_quarter|detail|na",
  "colour":"Glossy Black|null",
  "product_box":[x,y,w,h],
  "panels":[[x,y,w,h], ...] | null }
```
  Boxes are fractions from 0 to 1. `panels` is set when the image is a stacked or side-by-side composite.
- **Collage splitting:** when `panels` is set, cut each panel out as its own candidate (id `img_7_p1`…). Re-check each panel for tiny size or duplicates, then classify it with a second *batched* call of only the new panels (still one extra call max, still < 1¢ total). Panels with text or Chinese text are dropped like any other image. A collage is **never** a hero as a whole.
- **Keep/drop rules:**
  - Drop `size_chart` (route it to `sizeChart.js` for clothing), `text_graphic`, `packaging`, `other`, `quality < 3`, `other_text_or_logo`.
  - Drop `chinese_text` unless the crop around `product_box` leaves the `text_box` fully outside the frame (re-check after cropping).
- **Hero:** the highest `hero_score` `product_clean` image with `full_product_visible`, a front or three-quarter view, and no text, preferring the first colour. Never a collage or panel strip.

### 1.3 Non-AI fallback (no key, or the call fails → flag `vision_unavailable`)
- Keep gallery and SKU images. Keep description images only if they pass a simple "clean product" test: uniform light edge strip (low variance), a single trimmed content bbox covering 25–90% of the area, and little high-frequency text (edge density in horizontal bands below threshold).
- **Clean white-background shots must survive.**
- Composite detection: a strong full-width or full-height seam of background colour → split into panels.
- Hero: SKU or gallery image with the cleanest edge strip and the largest single bbox.
- **Fallback target on the loafer:** ≥ 6 kept, every colour has a photo, hero = clean shoe.

### 1.4 Crop last
- Crop around `product_box` to the product's shape (§2). The product fills about 82% of the limiting side, with consistent scale across the gallery.
- **Never cut the product.** Extend the canvas with the edge colour on plain backgrounds. On busy backgrounds, reframe looser.
- At most 1.6× upscale (Lanczos3 plus a light sharpen), otherwise `low_res_after_crop`.
- Output: sRGB, progressive JPEG q86, 1080 px wide.

### 1.5 Colours and push
- **Colour mapping bug:** `collectCandidates` reads `v.value`, but the plugin sends `v.name` (Chinese). Use `v.name || v.value`, then `translateVariant`.
- `pipeline.js` builds `colourOptions` from `payload.variants`, which doesn't exist. Derive it from `shopifyOptions` (the colour option, translated).
- **Each colour gets one photo,** in this order: its SKU image → the best kept image whose Gemini `colour` matches → for compound colours (X Fleece-Lined) the base colour's photo with `variant_image_reused` → otherwise the Doubt `variant_no_image`.
- **Push:** when pipeline images exist, link each colour's processed media to all its variants (`productVariantsBulkUpdate` with `mediaId`, or `variant.file` = the staged URL). There is one media item per base colour, shared by its Fleece-Lined twin, and no `alicdn` URL ever reaches Shopify.
- **Media READY:** after the push, poll `product.media.status` (backoff, max 60 s). Delete local files only when everything is READY. If any are FAILED, flag `media_failed` and keep the files.
- **Filenames:** transliterate with NFD + strip diacritics: "Élise Platform Loafer" → `733419122555-elise-platform-loafer-1.jpg`.

## 2. Photo shape (aspect ratio)
- **One shape per product.** The options are `1:1`, `4:5`, `2:3`, `3:4`.
- **Store Settings:** add a per-category default-shape table. Seed it as clothing/bottoms 4:5, shoes/bags/accessories 1:1, long dresses/coats 2:3. The existing store aspect (Adler House 4:5, Adler Bay 3:4) becomes the store fallback for anything unmapped. Use the compact dark UI, no blue borders.
- **Resolution order:** plugin manual pick (locked) → learned default (§3.3) → category default → store fallback.
- **AI override (only when not locked):** if the hero's `product_box` would be squeezed (the product fill on the limiting side falls below 70% or the product gets cut), switch to the best-fitting shape. Store `shape_reason` (e.g. "Tall boot: 4:5 would shrink it, used 2:3") and show it on the review card.
- **Review card:** a one-tap shape switch (1:1 / 4:5 / 2:3 / 3:4) re-crops **all** kept images from the stored originals and boxes, with **no AI call**. It saves the choice for learning.
- **Plugin (`extension-brandr`):** add a compact "Photo shape" picker next to Send: **Auto** (default) / 1:1 / 4:5 / 2:3 / 3:4. Send it as `settings.shape` plus `shape_locked: true` when it isn't Auto.
  - Keep the panel compact: max height of about 70 vh with internal scroll, sections stacked vertically, long variant lists collapsed.
  - Works in Hub and Local mode.

## 3. Smart variant cleanup
### 3.1 Colours
- Title Case all English colours ("Matte black" → "Matte Black").
- **Supplier codes** ("Color 3", "A款", "A-style", "Style 2", "#3", "款式一"): replace with the colour Gemini reports for that colour's SKU photo. If it's unknown, raise the Doubt `variant_name_unclear` with the photo.
- **Near-duplicates:** normalise into clear, distinct options:
  - "Black" and "Black (thin)" → "Black" / "Black Lightweight"
  - 加绒, plus velvet, velvet-lined → "Fleece-Lined"
  - Never output two options that differ only in case or punctuation.
- **Strip** leftover Chinese, emoji, promo words (free shipping, hot, new, sale, 包邮, 爆款) and stock codes (long digit or SKU-like tokens) from option names. If nothing meaningful remains, raise the Doubt.

### 3.2 Size sanity (raise the Doubt `size_sanity` with the reason)
- A shoe size isn't in the original chart.
- There's a gap in a consecutive run (e.g. 36, 38 with no 37).
- Sizing is mixed men's and women's in one listing.
- Clothing labels are mixed (S/M/L plus numeric) with no chart to reconcile them.

### 3.3 Learning (simple lookup table, no ML)
- **Table:** `learned_defaults(store_slug, category, kind, key, value, count, updated_at)`. `kind` is one of `variant_rename` (raw/clean → user's name), `shape`, `photo_swap` (e.g. "prefer on_model hero"), `photo_drop_reason`.
- **Write:** on every review-card rename, shape switch, hero swap and keep/drop override.
- **Apply on the next import of the same store and category:** renames apply automatically. Shape and hero preferences apply when `count ≥ 2`. Show "learned" chips on the card so the user can see why.

## 4. Kept from round 1 (still required)
1. **Golden visual check:**
   - `scripts/fetch-fixture-images.mjs` saves the loafer's gallery, SKU and description images (free public URLs) at ≤ 900 px to `test/fixtures/images/733419122555/`, and commits them.
   - Hand-write `vision.json` (plus a `panels.json` for the second call).
   - `scripts/image-contact-sheet.mjs` renders the kept images in order (index, type, view, colour, score, red frame on the hero, shape and reason), the dropped thumbnails with reasons, and the colour → photo rows.
   - `npm run golden:images` runs **both** modes (mocked AI and fallback) to `tmp/contact-733419122555-{ai,fallback}.png`. Commit the AI-mode PNG.
   - Tests assert the acceptance numbers above, determinism (same input → same sha256 and order), and timing.
2. **SEO lint wired in:**
   - In `copyV2.js`, lint all 3 candidates with `seoLint.js`. Take the recommended one if it passes, else the best passing one.
   - If none pass, make **one retry** with the failed rules as a user-turn note (the system prompt is untouched), then raise a hard Doubt `seo_title_lint`.
   - Save to `payload.copy_report`, and add an end-to-end test (loafer, mocked model).
3. **Description-format golden test:** `test/copy-golden.test.js` + `test/fixtures/copy-golden/original-style.json`. Check the structure p, p, ul>li×4, then the size chart, plus the length bands and banned words. Also assert that `copyV2` sends the 4 original prompts with no added prefix or suffix.
4. **No paid calls in tests:** guard any test that can reach Kie, Vertex, Gemini or Shopify with `ALLOW_PAID_TESTS=1` (skipped by default). Add a global test hook that fails if `fetch` hits those hosts.
5. **English 1688 pages:**
   - The Description tab regex becomes `/详情|商品详情|产品详情|description|details|product details/i`.
   - Supplier badges come from context `signs.isSlsj` / `isFactory` first, then English DOM text.
6. **Background thumbnails:** create a 384 px thumbnail at intake for queued and background jobs.
7. **Send errors:** in Hub mode, Send shows the server error. It never silently falls back to the legacy route.
8. **IMPORTED badge in Hub mode:**
   - Add `GET /plugin/v1/import-check?storeId=&offerId=&spuCode=` (plugin-token auth), returning `{imported, status, shopifyProductId}` from `intake_jobs` by canonical offer URL + store. It counts as imported once it's in Review or pushed.
   - `content.js checkKnownImportStatus` uses `BrandrApi.hubFetch` in Hub mode (`localFetch` stays for Local mode), sends the offer id from `/offer/(\d+)`, and clears the cache after Send.
   - Add a route test.
9. **Plugin version:** `extension-brandr/manifest.json` → **1.5.0**. Add a short changelog in the plugin README.

## 5. Commits
1. `import-quality S3r2: Gemini photo judgment, collage split, crop-last, colour→variant media, media READY`
2. `import-quality S3r2: per-category photo shapes, review re-crop, plugin shape picker, plugin 1.5.0`
3. `import-quality S3r2: smart variant cleanup, size sanity, learned defaults`
4. `import-quality S3r2: golden contact sheet, SEO lint wired, copy golden, polish`

Push to `import-quality`, then tell Tony. Don't merge.
