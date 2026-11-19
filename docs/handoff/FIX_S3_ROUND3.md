# FIX_S3_ROUND3: Session 3, round 3 (Claude Code brief)

## How to run
- **Model:** Opus.
- **Start:** `git checkout import-quality && git pull`. The head must include Tony's commit "S3r2 box fixes".
- **Finish:** commit, then `git push` to `import-quality` (no force, no merge), then tell Tony.
- **Rules:** DRAFT only, no tags, no category, no paid calls in tests, original prompts untouched (fidelity test stays green), never modify Product-Import-Employee-v2, never print secrets.

## Where round 2 stands
- **Tests:** 706 pass.
- **Done:**
  - SEO lint is wired (pipeline.js:419), and prompts are byte-identical.
  - Plugin is 1.5.0 with the Photo shape picker.
  - The Hub `GET /plugin/v1/import-check` route exists and the plugin calls it via hubFetch.
  - Variant cleanup and size sanity are in.
  - Media READY polling is in, and the filename is `elise`.
- **Not mergeable yet,** because the photo acceptance can't be proven and the fallback still lets bad photos through.

Tony fixed three bugs on the branch (with tests):
1. SKU colour links were lost when a SKU photo URL was also in the gallery, so no colour mapped. `collectCandidates` now attaches `colourKey` to the existing candidate.
2. Glossy and Matte Black SKU shots were merged as duplicates. `clusterDedupe` now never merges images linked to different colours.
3. `orderAndCap` discarded untyped `product_clean` images, so the fallback kept 1 photo. Leftover `product_clean` images now fill up to 10.

After those fixes, the real loafer in fallback mode keeps 10 images and all 4 colours map. Tony's sheet is `/workspace/review-shots/s3r2-contact-sheet-fallback.png` on his box. The remaining gaps are below.

## 1. Golden contact sheet is fake (blocker)
`scripts/image-contact-sheet.mjs` only tiles every fixture image. It **never runs `runImagePipeline2`**, and when `vision.json` is missing it writes a stub. Fix it:
- **Commit the fixtures:** `test/fixtures/images/733419122555/*` from `fetch-fixture-images.mjs` (≈1.4 MB, OK).
- **Hand-write `vision.json` (and `panels.json`)** by actually looking at each fixture image. Use real types, `chinese_text`, colour, `product_box` and `panels` for the split model+shoe image (`gallery-00`) and the multi-outfit collage. Never auto-generate a stub; exit non-zero if it's missing.
- **The script runs the real pipeline** on the local fixture files (`fetchImpl` reads from disk, no network) in `--mode ai` (with `mockVision` from `vision.json`) and `--mode fallback`.
- **What the sheet shows:**
  - final gallery in order: index, type, view, colour(s), score, hero frame, shape + `shape_reason`
  - dropped thumbnails with reasons
  - colour → photo rows
  - total ms and cost
- **Turn the acceptance into a test** (`test/golden-images.test.js`, using local fixtures):
  - **AI mode:** ≥ 8 kept, hero = clean full-shoe `product_clean` (never `gallery-00` whole), all 4 colours mapped (Fleece-Lined variants reuse the base colour photo), zero images with `chinese_text` in the frame, no cut product (box inside crop), ≤ 1 lifestyle, < 10 s.
  - **Fallback mode:** ≥ 6 kept, all colours mapped, hero clean, same text and lifestyle rules.

## 2. Fallback lets Chinese text and collages through (blocker)
In fallback mode, gallery and SKU images are kept unconditionally. On the loafer, that kept:
- the two Fleece-Lined SKU shots with large Chinese banners
- the split model+shoe image (`gallery-00`)
- a 6-outfit collage
- an on-model shot with Chinese captions

Fix:
- **Gallery and SKU must pass a check too:** run `cleanProductTest` plus a **text-band detector** (rows of high horizontal edge density forming short dark strokes in a band; tune it on these fixtures) plus the **seam/composite detector** (§1.3 of round 2: split on a background seam, otherwise drop as `collage`).
- **Fleece-Lined / compound colour SKU photo fails the text check:** reuse the base colour's photo (`variant_image_reused`), never the text image.
- **Unknown in fallback:** keep only when no clean alternative exists, and never as hero.
- Heuristic `product_box` is currently fixed at `[0.05,0.05,0.9,0.9]`. Use the real trimmed content bbox so crops are centred and never cut.

## 3. Learning: variant renames are not stored
`learned_defaults` gets shape rows (pipeline.js:706), but no `variant_rename` or `photo_swap` is written or applied.
- Write on review-card rename, hero swap and keep/drop override.
- Apply renames on the next import for the same store+category. Show "learned" chips.
- Add tests.

## 4. Small checks
- `golden:images` must exit non-zero when acceptance fails.
- Confirm the plugin shape picker sends `settings.shape` + `shape_locked`, the server honours the lock (AI can't override), and the review-card switch re-crops with no AI call. Add a test if one is missing.
- Plugin stays **1.5.0** unless plugin files change again; if they do, bump to 1.5.1 and update the README changelog.

**Commit:** `import-quality S3r3: real golden sheet + fixtures, fallback text/collage guard, learned renames`. Push, then tell Tony.
