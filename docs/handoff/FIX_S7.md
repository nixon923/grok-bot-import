# FIX_S7 — Weight, true-ratio crop, supplier tray, calmer Review

Repo: `grok-bot-import`. Base: `main` (`1e28e5b`, S6 live). This brief lives on branch `s7`.
Do **not** edit `Product-Import-Employee-v2` except as **read-only** reference for the cost calculator layout.
Do **not** merge or deploy. Do not launch further agents from this branch.

Test command (keys unset, must pass 100%):
`env -u KIE_API_KEY -u VERTEX_SERVICE_ACCOUNT_JSON -u SHOPIFY_API_KEY_ADLER_HOUSE -u SHOPIFY_API_SECRET_ADLER_HOUSE -u GEMINI_API_KEY -u GOOGLE_API_KEY npm test`

Diagnosed read-only on prod job `ij_d1194599b6fa` (1688 offer `838990749713`, Adler House, plugin, lane `ready`). Title: *Mélanie Urban Edge Faux Leather Bomber Jacket*. No Shopify writes, no paid AI.

## Locked rules (do not break)
- `LISTING_ALL_IN_ONE` / `SEO_TITLE_SIMPLE` stay byte-identical.
- Pricing: `6.858` CNY/USD, 33–34% COGS, charm prices, `quoteFromCogsV2` + `landedFromSupplier`. DRAFT only. Vendor = store name. Fixed product types (`BOTTOMS` plural). GMC = Adler House only.
- Never print secrets. Never force-push.

## Design goal
500+ reviews/day, ~95% already done. Less is more: Apple-level clarity, no extra chrome, purposeful colour, anyone can pick it up. Pipeline prepares; the human confirms and occasionally adds or crops a photo.

---

## Root causes (verified on `ij_d1194599b6fa`)

1. **Weight shows 1 g, page says 670 g, and it is not editable.**
   Combos are all `670` g. 1688 pack `unitWeight` is `0.67` (kilograms). `resolveWeightG` / `reviewEconomics` prefer `unitWeight` / persisted `weight_g` over combo grams, then `Math.round(0.67) === 1`. That `1` is written to `payload.weight_g` and sticks. Review has no weight field (only a CNY cost input).
2. **COGS $11.08 / 16.3% is a display bug; price $59.99 followed the wrong weight.**
   Review sets `cogsUsd = cost_cny / 6.858` (product only: `76 / 6.858 = 11.08`) and `cogsPct = 11.08 / (59.99 + 7.99) = 16.3%`. It never uses landed cost. Actual landed at the bad 1 g weight is **$19.20** (product + ¥10 domestic + YunExpress intercept + platform), and `quoteFromCogsV2` correctly yields **$59.99** (32% of price). With the real **670 g**, freight is ¥75.36, landed **$25.59**, quote **$79.99**. Fix the grams, re-quote, and show landed (not product-only CNY) with COGS% = landed / price (v2, stores have free shipping).
3. **White padding on 1:1 crops, and the “1:1 locked” box is a wide rectangle.**
   (a) `clampCropBox` treats `width`/`height` as fractions of the image, so a “1:1” box on a landscape close-up is visually landscape (`widthFrac === heightFrac`, not equal pixels). (b) Auto / Re-crop `smartCrop` paints the tight product onto a white `clean_white` canvas, then `fit: 'fill'` — that is the baked-in white pad. Manual save already uses `fit: 'cover'` (good) but starts from a non-square box.
4. **Description / supplier photos cannot be added back.**
   The plugin did extract **24** `descriptionImages`. `collectCandidates` caps descriptions at 40 (fine). `orderAndCap` then **silently keeps 10** for the gallery (`gallery.slice(0, 10)`). Ten description URLs and two of eight main gallery URLs are in neither `gallery` nor `dropped` — they vanish. The 4-colour lineup on the 1688 detail page is that kind of unused candidate (or was dropped as `collage`). Dropped (10) is only the quality rejects. There is no “Add from supplier” tray.

Also confirmed: `_cleanedColours` is still `Coffee` (no alias). Clicking a ratio pill already calls `action: 'shape'`, which re-crops every file (the lag). Compare-at batch math already exists (`server/compareTiers.js`: 20/10/10/10 per 50) but Review has no pill. Plugin 1.7.2 already has size-3-down, arrow-key variant titles, pin-to-sidebar, and a resize handle. The missing plugin bit is **drag-select** for an EU shoe range (today it is min/max number inputs).

---

## PART A — cheap Cloud Agent (composer-2.5)

Model: **composer-2.5**. Branch: **`s7-fix` from `origin/s7`** (this brief is already on `s7`; do not branch from `main` or the brief is missing). Commit and push `s7-fix`. **Do not merge or deploy.** Do not restyle Review (Part B). You may add small APIs, data fields, and tests that Part B will hook up. Do not change locked prompts or the 6.858 / 33–34% formula.

### A1. Weight in grams, editable, and re-quoted
- Treat pack `unitWeight` of `0 < n < 20` as **kilograms** when combo weights are in the hundreds of grams (0.67 → 670). Prefer positive `variantCombinations[].weight` in grams when `unitWeight` looks like kg or would round to 1. Never persist `weight_g = 1` from `Math.round(0.67)`.
- Write `payload.weight_g` in grams. Review/econ fallbacks must not prefer a kg `unitWeight` over `weight_g` / combo grams.
- PATCH (or extend the existing item PATCH) so Review can edit weight grams and supplier CNY, then re-run `landedFromSupplier` + `quoteFromCogsV2` and save `copy.price` / compare-at.
- `reviewEconomics` must use **landed** USD (product + domestic + freight + platform, FX 6.858), not `cost_cny / 6.858`. COGS% = landed / sale price (v2). Keep BEROAS, but do not add $7.99 into that % (stores have free shipping).
- Tests: this job (`76` CNY + `10` domestic + `670` g, US clothing) → `weight_g === 670`, landed ≈ `$25.59`, quote ≈ `$79.99`. `unitWeight: 0.67` alone must not become 1 g.

### A2. Compare-at tiers
- Keep `TIER_SHARES` 0.4 / 0.2 / 0.2 / 0.2 per batch of 50 (20 at 50% off, 10 at 30%, 10 at 10%, 10 none). Persist the assigned tier on the job/copy.
- Expose current tier and a `retierCompare` (or PATCH) so a 50 / 30 / 10 / none control can change it and rewrite `compare_at`. `none` clears compare-at.
- Tests: shares and retier.

### A3. Colour alias
- Add `Coffee → Brown` next to Olive/Green and Apricot/Beige (case-insensitive). Test it.

### A4. Supplier tray data (do not design the tray)
- After `orderAndCap`, every unused kept image, every dropped image, and every collected candidate that never entered gallery/dropped must remain on the payload (e.g. `image_pipeline.supplier_tray` or equivalent) with `id`, `url`, `reason` (`capped` / `dropped:collage` / …).
- Add image actions: `add_from_tray` (move into gallery) and keep `drop`. Do not delete tray entries when capping at 10 auto-kept images.
- Default-exclude amateur / candid supplier shots (mannequin, hanger, phone-shot, messy grey backdrop). Prefer professional on-model / studio / generated in the auto gallery. Put excluded shots in the tray, not the gallery. Reuse vision `type` if you can; add a conservative heuristic + tests. Tony must be able to add them back.
- If the plugin skips lazy 1688 detail-page images, widen extract (read-only of the existing 1688 extract — pull all description images, still cap collect at 40). Do not break size-chart exclusion from the product gallery.
- Tests: capped leftovers appear in the tray; a mannequin-like fixture is not auto-kept; `add_from_tray` works.

### A5. True-ratio crop, no white pad
- `clampCropBox(box, aspectRatio, imageAspect)`: lock **pixel** aspect (`(widthFrac * imgW) / (heightFrac * imgH) === aspectRatio`). A 1:1 box on a landscape photo must look square. Update `s6-cropB` tests.
- Auto crop and `action: 'shape'` / re-crop must **not** extend a white (or sampled) canvas around the product. Fill the target frame with the photo (`cover` / centre on `product_box`). No baked-in white bars.
- Manual `action: 'crop'` already uses `fit: 'cover'` — keep that, but honour the pixel-correct box.
- **Selecting a ratio only sets `pipeline.shape`.** It must not re-crop. Add `action: 'recrop_all'` (or equivalent) for the Re-crop button. Tests for both.

### A6. Plugin leftover only
- 1.7.2 already has size-3-down, arrow-key variant titles, pin-to-sidebar, and a resize handle. **Do not redo those.**
- Add **drag-select** on EU shoe size chips (press-drag a range to keep, others excluded). Keep the min/max inputs as a fallback if they are cheap to leave. If you touch the plugin, bump manifest to **1.7.3** and update the version test.
- Do not redesign the dock.

### A7. Auto-order data
- When the pipeline finishes, write gallery order: generated and on-model first, clean professional product shots next, white-background / packshot last. Part B animates drag; you just persist a sensible initial order.

---

## PART B — Claude Opus (Review UI only)

**Branch from `origin/s7-fix`, not from `main` or `s7`.** After Part A is pushed: `git fetch`, `git checkout -b s7-ui origin/s7-fix`. Read this file. Complete **only Part B**. Commit and push `s7-ui`. **Do not merge or deploy.** Do not change locked prompts, pricing math, or Shopify push.

Goal: a calmer, enterprise Review. Less is more. Do not add a feature wall. Keep the product-page layout (images left; title, SEO, price, compare-at, cost, variants, description, size chart right; filmstrip at the bottom). Keyboard J/K, A, X, 1–9 stay.

### B1. Compare copy
Replace the fat `[Compare (6)]` buttons under title / SEO / description with a **small icon button flush to the field** (same regenerate/compare behaviour, quieter).

### B2. Compare-at pill
Next to compare-at, a small segmented control: **50% / 30% / 10% / None**, showing the assigned tier, editable. Hook Part A’s retier API. Do not show batch accounting.

### B3. Cost calculator
Replace the inert WEIGHT 1 g row with a compact calculator, in the spirit of the old Product-Import app (read-only): editable supplier CNY, editable weight (g), line items for domestic + freight + landed USD, sale price, COGS%, margin, BEROAS. Numbers come from Part A. One tight block, not a spreadsheet. Editing cost or weight recalculates.

### B4. Gallery + tray + crop chrome
- Remove the Hero / ★ button. The first image is the hero (drag to first to change it).
- Add an **Add from supplier** tray (collapsed by default, e.g. “12 more from supplier”) for Part A’s tray list. Click or Add puts a shot into the gallery. Professional default gallery; candid shots live here until added.
- Drag-reorder: smooth animation (transform, not a jump).
- Thumbnail / hero frames **follow the selected ratio** (1:1 tiles when 1:1, 4:5 when 4:5) so a 4:5 description shot can be used whole.
- Ratio pills only select the shape. **Re-crop all** is the only control that re-crops. No lag on pill click.
- Crop overlay: the locked box must be visually the chosen ratio (Part A math). No Hero/Drop/Crop labels, no before/after pairs (already true — keep it).

### B5. Overall polish
Tighten spacing and hierarchy so the page feels quiet and production-ready. Do not add new panels, tours, or settings. Do not restyle the whole app shell.

---

## Out of scope
Spy live FX, Spy bulk tag chips, image-first keywords, `railway.toml` migration (due 1 Dec 2026), Adler House Shopify keys, any Shopify write, any paid AI call.
