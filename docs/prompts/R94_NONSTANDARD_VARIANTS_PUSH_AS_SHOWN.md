# R94 — Push Non-Standard Variants (Phone Models, Compatibility, Styles, etc.) to Shopify As Shown

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.
**Prerequisite:** Run this on `main` **AFTER R93 (`r93-variant-option-translation`) has been merged into `main`**. Build cleanly on top of R93's `locale.js` helpers (`isColorOptionName`, `isSizeOptionName`, `translateOptionLabel`, `translateVariant`, `normalizeLang`) and multi-option support.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r94-nonstandard-variants-push`.
- Push only that branch: `git push -u github r94-nonstandard-variants-push`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens, API keys, OAuth tokens, or passwords. Never touch deploy config, Dockerfile, Railway, or env settings.
- No real Shopify, Kie, Vertex, or Gemini network calls in tests — inject fakes/mocks only.
- Additive DB changes only (no DB schema changes are needed).
- **Size chart & apparel rules (do not break):** Keep AI-generated size charts untouched; never drop size rows. Never run clothing `sizeShiftDown`, shoe size expansion, or clothing `checkSizeSanity` on non-size options (like `Model`, `Compatibility`, `Style`) or non-apparel products (like phone cases).
- **AI images & colour swatches (do not break):** Colour-to-image variant linking must continue working identically whether Option 2 is `Size`, `Model`, `Style`, or anything else.
- Surgical, clean code. Run `TZ=UTC npm test` and `npm run build`, verify green (restore any `tmp/*.png` dirtied by tests), push, and stop with `pushed`.

---

## Goal & verified root causes (from production phone-case failure)
A real phone-case listing (*"Odile Magsafe Fibre Card Case"*) with colours (`Black`, `Khaki`, `Blue`, `Green`, `Brown`) and phone models (`IPHONE 15 PRO MAX`, `IPHONE 15 PRO`, `IPHONE 16`, `IPHONE 15`, `IPHONE 18`, `IPHONE 17`, `Samsung a17 / A18`) failed to push to Shopify with:
`productSet errors: input,variants,1: The variant 'Black' already exists.; input,variants,2: The variant 'Black' already exists.; input,variants,3: The variant 'Black' already exists.; ...`

And in **Edit variants**, `Colour` showed the 5 colour chips while `Size` was completely empty (`+ add` only), even though the variant rows below clearly listed `Green / IPHONE 15 PRO MAX`, `Green / IPHONE 16`, `Blue / Samsung a17 / A18`, etc.

Verified root causes in the codebase (verify exact line numbers after pulling post-R93 `main`):
1. **Non-standard options ignored in `shopifyPush.js` & missing-option jobs never repaired at push time:** `shopifyPush.js` (`parseVariants` / `buildProductSetInput`) looks for `colorIdx` and `sizeIdx`. When Option 2 is a non-size option (`Model`, `Phone Model`, `Style`, `Specification`, `型号`, etc.) OR when an **existing DB job** has `shopifyOptions` missing/empty for Option 2 while `variantCombinations` still carries `optionValues: ['Black', 'IPHONE 15 PRO MAX']` or `label: 'Black / IPHONE 15 PRO MAX'`, Option 2 is ignored → every model under `Black` collapses to `Colour = Black` only → Shopify rejects duplicate `'Black'` variants (or dedup silently wipes out all phone models!).
2. **Slashes inside option values (`Blue / Samsung a17 / A18`) get split incorrectly:** Naive `.split(/\s*\/\s*/)` or `.split('/')` in `shopifyPush.js` fallback path (`:505`) and `server/intake/normalize.js` (`:132,148`) splits `'Blue / Samsung a17 / A18'` into 3 tokens and drops `'/ A18'` (or invents a bogus 3rd option).
3. **Edit variants & Review UI hardcode only `Colour` and `Size`:** `src/importv2/ImportsPage.jsx` (`VariantChips`, `:1931-1936`, `:2103-2115`, `:2200+`) ONLY renders `colour` and `size` rows. Any option that isn't Color or Size (like `Model`) is completely hidden in Review and shows as an empty `Size` row in Edit variants.
4. **`variantEdit.js` drops non-Color/non-Size options in `syncFallbackVariants` (`:140`)** and assumes callers pass `'colour'` or `'size'` rather than arbitrary option names/indices.
5. **`listingText.js` (`englishizeListing`) can leave CJK option names untranslated** (e.g. `型号` / `适用型号` / `规格`) or strip options when only the name had CJK while values were Latin model names like `IPHONE 15 PRO MAX`.

---

## Implementation Plan

### 1. Shared `reconcileOptionsFromVariants(payload, opts)` + smart label splitter (`server/importv2/variantOptions.js`)
Create a clean, pure, deterministic module `server/importv2/variantOptions.js` (no DB, no AI, usable by both server and frontend or mirrored cleanly in `src/importv2/`):
1. **`inferOptionName(values, index, existingName)`**:
   - If `existingName` is a clean non-empty string (not blank, not raw CJK after translation), keep it!
   - Translate common CJK supplier option names if still present: `型号` / `适用型号` / `手机型号` → `'Model'`, `规格` / `款式` → `'Style'`, `材质` → `'Material'`, `尺寸` / `尺码` → `'Size'`, `颜色` → `'Color'`.
   - If no `existingName` (synthesizing a missing option axis from `variantCombinations`):
     - If values match device/phone models (`/\b(iphone|samsung|galaxy|pixel|ipad|airpods|huawei|xiaomi|redmi|oneplus|oppo|vivo|pro\s*max|ultra|plus|mini|a\d{2}|s\d{2})\b/i`) → `'Model'`.
     - Else if values look like clothing/shoe sizes (`isUniversalSizeToken` or `One Size`/`Einheitsgröße` etc. for >50% of values) → `'Size'`.
     - Else → `index === 0 ? 'Option 1' : `Option ${index + 1}``.
2. **`splitVariantLabel(label, { expectedCount, knownFirstValues })`**:
   - Never blindly `.split('/')` when a value itself can contain `/` (like `Blue / Samsung a17 / A18` or `Black / iPhone 15 / 15 Pro`)!
   - If `knownFirstValues` (e.g. `['Black', 'Khaki', 'Blue', 'Green', 'Brown']`) is non-empty:
     - Sort `knownFirstValues` longest-first; if `label` starts with `<first> / ` (case-insensitive), return `[first, remainder]` where `remainder` keeps any internal `/` intact (e.g. `['Blue', 'Samsung a17 / A18']`)!
   - Otherwise, if `expectedCount >= 2`:
     - Split on `/\s+\/\s+/` (spaced slash first, or `/\s*\/\s*/` if no spaced slash), taking the first `expectedCount - 1` parts and joining the remaining parts back with `' / '` so trailing slashes like `Samsung a17 / A18` are NEVER lost or turned into a 3rd option!
   - If `expectedCount` is not specified, split on the first `' / '` into `[first, rest]` when there is a spaced slash.
3. **`reconcileOptionsFromVariants(payload)`**:
   - Pure function (does NOT mutate `payload`). Returns `{ options, rows }` where:
     - `options`: array of up to 3 `{ name, values: string[], index, isColor, isSize }` (using R93's `isColorOptionName` / `isSizeOptionName`).
     - `rows`: normalized variant rows aligned to `options`, each carrying `{ optionValues: string[], combo, rawIndex }`.
   - How it repairs broken/incomplete `shopifyOptions` (including **existing DB jobs** on Retry Shopify push!):
     - Start from `payload.shopifyOptions || []` and `payload.variantCombinations || []` (falling back to `payload.variants || []` if `variantCombinations` is empty).
     - For each combo:
       - Prefer structured `combo.optionValues` (trimmed strings) when `Array.isArray(combo.optionValues)` and `combo.optionValues.length > 0`.
       - If `combo.optionValues` is missing or has fewer entries than `combo.label` clearly represents (e.g., `combo.optionValues` is `['Black']` or missing while `combo.label` is `'Black / IPHONE 15 PRO MAX'` or `'Blue / Samsung a17 / A18'`), derive the parts using `splitVariantLabel(combo.label, { expectedCount: Math.max(2, opts.length), knownFirstValues })`!
       - Never drop an index just because `shopifyOptions[k]` was missing or had `values: []`!
     - Determine `maxAxes = Math.min(3, Math.max(opts.length, ...rows.map(r => r.optionValues.length)))`.
     - For each axis `k` in `0 .. maxAxes - 1`:
       - Collect distinct non-empty values in appearance order from `rows[i].optionValues[k]` (falling back to `opts[k].values` if `rows` is empty).
       - Skip any axis that truly has 0 values across all rows and options.
       - Compute axis name via `inferOptionName(axisValues, k, opts[k]?.name)`.
     - Guarantee every row has a non-empty value for every active axis (if a sparse row is missing a value on an active axis, fill `'Standard'` so Shopify `productSet` never rejects a missing option value).
     - Cap at Shopify's 3-option maximum (if >3 somehow exist, join axis 2+ with `' / '` into axis 2).

### 2. `server/importv2/shopifyPush.js` — Push variants **as shown** (new jobs AND retrying existing jobs!)
1. **Use `reconcileOptionsFromVariants(payload)` inside `parseVariants` & `buildProductSetInput`:**
   - Every active option axis (1, 2, or 3 — whether `Colour + Model`, `Colour + Size`, `Colour + Model + Material`, `Model` only, `Style` only, etc.) is preserved in `productOptions` and in every `variantInputs[i].optionValues`.
   - Apply R93's `translateOptionLabel(axis.name, lang, storeRules)` for option names and `translateVariant(val, lang)` for option values (note: phone models like `IPHONE 15 PRO MAX` and `Samsung a17 / A18` are untouched by `translateVariant`).
   - Keep colour-option handling (`colourRenames`, `buildColourToMediaMap`, `linkVariantColourMedia`, `dropSingleColourOption`) attached to the axis where `axis.isColor === true` (if any).
   - **Guard apparel/shoe logic:**
     - Only run `expandShoeVariants` / shoe `sizeLabel` override when `shoeListing && sizeAxisIdx >= 0`.
     - Only run clothing `applyShiftDown` when `isClothingProduct(tags) && sizeAxisIdx >= 0` (NEVER shift a `Model` or `Style` axis!).
   - **Full-tuple deduplication (Pass 2 + Guard):**
     - Key deduplication on the **entire active option-values tuple**: `v.optionValues.map(nc).join('|')` (not just `color|size`)!
     - Result: `Black / IPHONE 15 PRO MAX`, `Black / IPHONE 16`, `Blue / Samsung a17 / A18` are all distinct variants and push cleanly to Shopify — zero `The variant 'Black' already exists` errors and zero silently dropped models!
     - True exact duplicates (identical full tuple) are still deduped (keeping the row with `salePrice` / `costCny`), and the pre-`productSet` guard checks the full tuple.
   - **Shopify 100-variant limit note:** If a product has >100 unique variants, keep existing behavior or log a clear warning (do not crash on normal phone cases like 5 colours × 7 models = 35 variants).

### 3. Fix `server/importv2/variantEdit.js`, `server/importv2/listingText.js`, and `server/intake/normalize.js`
1. **`server/importv2/variantEdit.js`**:
   - `findOptionIndex(options, kind)`: continue supporting `'colour'`/`'color'` and `'size'` via `isColorOptionName`/`isSizeOptionName`, AND match any exact option name (case-insensitive, e.g. `'Model'`, `'Style'`, `'Option 2'`) OR numeric index string/number.
   - `addOptionValue`, `removeOptionValue`, `renameOptionValue`: if `payload.shopifyOptions` is missing/empty for an axis present in `variantCombinations`, reconcile `payload.shopifyOptions` from `reconcileOptionsFromVariants(payload)` first so editing a broken existing job repairs it cleanly on Save!
   - `syncFallbackVariants(payload)`: preserve all option values on `payload.variants` (not just `color` and `size`) and keep `combo.label = combo.optionValues.filter(Boolean).join(' / ')`.
2. **`server/importv2/listingText.js`**:
   - In `englishizeListing(payload, lang)`: translate CJK option names (e.g. `型号`/`适用型号` → `Model`, `颜色` → `Color`, `尺码` → `Size`, `规格`/`款式` → `Style`) before filtering, and never drop an option whose values are non-CJK (like `IPHONE 15 PRO MAX`).
3. **`server/intake/normalize.js`**:
   - Use `splitVariantLabel` in `variantMapFromScraped` and `variantStockFromScraped` so values containing `/` (like `Samsung a17 / A18`) are never truncated.

### 4. Review & Edit Variants UI (`src/importv2/ImportsPage.jsx`)
1. Replace the hardcoded `['colour', 'size']` rendering in `VariantChips` with the actual reconciled option axes from `payload.shopifyOptions` + `payload.variantCombinations` (mirror the same reconciliation logic cleanly in a small helper in `src/importv2/` or inline in `ImportsPage.jsx`):
   - **Non-edit (Review) view:** Show **every** option axis that has values — e.g. **Colour** (with thumbnails, swatch picker, and AI regen `↻ All` / `↻`) AND **Model** (chips for `IPHONE 15 PRO MAX`, `IPHONE 15 PRO`, `IPHONE 16`, `Samsung a17 / A18`, etc.), or **Size** (sorted canonically via `sortUniqueSizeValues` ONLY when `isSizeOptionName(opt.name)` is true!). Never sort phone models with clothing size sort!
   - **Edit variants view:** Show a row for each actual option axis with its real label (e.g. `Colour`, `Model`, not an empty `Size` row!) and all its chips, with click-to-rename, `×` to remove, and `+ add` — passing the option's actual name (or `'colour'`/`'size'`) to `addOptionValue` / `removeOptionValue` / `renameOptionValue`. If a job has only 1 option (e.g. `Colour`), keep a clean `+ add` option or only show `Size` when no 2nd option exists.

---

## Tests to add (`server/importv2/r94-nonstandard-variants.test.js`)
Write thorough unit/integration tests (all mocked, no real network calls):
1. **Phone case push (`Colour` + `Model`):** Product with 5 colours (`Black`, `Khaki`, `Blue`, `Green`, `Brown`) and phone models (`IPHONE 15 PRO MAX`, `IPHONE 15 PRO`, `IPHONE 16`, `IPHONE 15`, `IPHONE 18`, `IPHONE 17`, `Samsung a17 / A18`) builds a valid `productSet` input with BOTH `Colour` and `Model` in `productOptions`, all 35 unique variants in `variants`, zero duplicate `'Black'` collisions, and `Samsung a17 / A18` preserved intact as a single option value.
2. **Retry of an EXISTING broken DB job (exact screenshot scenario!):** Payload where `shopifyOptions` has `[{ name: 'Colour', values: ['Black', 'Green', 'Blue'] }]` (or a 2nd option with `values: []`) while `variantCombinations` has `[{ optionValues: ['Black', 'IPHONE 15 PRO MAX'], label: 'Black / IPHONE 15 PRO MAX' }, { optionValues: ['Black', 'IPHONE 16'], label: 'Black / IPHONE 16' }, { optionValues: ['Blue', 'Samsung a17 / A18'], label: 'Blue / Samsung a17 / A18' }]` → `buildProductSetInput` reconstructs the `Model` option from `variantCombinations` and produces valid 2-option `productSet` output with zero duplicates.
3. **Slash inside option value in label-only fallback:** `variantCombinations` with missing `optionValues` and `label: 'Blue / Samsung a17 / A18'` (with known colour `'Blue'`) splits cleanly into `['Blue', 'Samsung a17 / A18']`, NOT 3 options and NOT dropping `'/ A18'`.
4. **3-option non-standard product (`Color` + `Model` + `Finish`):** All 3 options preserved in `productOptions` and `variants[].optionValues`; full-tuple dedup keeps distinct 3-tuples and drops only exact duplicate 3-tuples.
5. **Non-apparel guard:** Phone case with `Model` option does NOT get clothing `sizeShiftDown` or shoe expansion applied.
6. **`variantEdit.js` on non-standard options:** `renameOptionValue`, `addOptionValue`, and `removeOptionValue` work cleanly on `option: 'Model'` (including repairing an existing payload whose `shopifyOptions` was missing `Model`), and `syncFallbackVariants` does not drop `Model`.
7. **Colour-to-image linking preserved:** `buildColourToMediaMap` still links `Black`, `Green`, `Blue` thumbnails to all their phone-model variants.

---

## Done when
- All new tests in `server/importv2/r94-nonstandard-variants.test.js` pass.
- Full test suite passes with `TZ=UTC npm test` (no new failures; restore any `tmp/*.png` dirtied by tests).
- `npm run build` succeeds cleanly.
- Branch `r94-nonstandard-variants-push` pushed to `github`.
- Stop and reply: `pushed`.
