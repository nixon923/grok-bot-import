# R82 — Make "Crop all" fast (especially with AI images)

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start with `git checkout main && git pull`. Then `git checkout -b r82-crop-all-speed`.
- Do NOT touch `main`, `.env`, deploy config, or Railway. Never open `.env`.
- Keep crop *results* identical in behaviour: same crop boxes, same per-image filenames (R81 fix in `writeReviewCrop`), same `applyWrittenCrop` / `rewriteVariantThumbsAfterCrop` logic, and AI images must stay cropped and stay on the listing.
- Small, surgical changes only. No UI redesign.

## Problem
"Crop all" (`src/importv2/ImportsPage.jsx` `cropAll()` → POST `/api/v2/jobs/:id/images` action `crop_many` in `server/importv2/routes.js` ~line 835) is very slow when AI-generated images are present. Causes:
1. **Sequential loop**: `crop_many` awaits each image one at a time (load → metadata → render → write).
2. **Remote-first loading**: `loadImageBuffer` in `server/importv2/manualCrop.js` tries `fetch()` on every `http(s)` candidate (10 s timeout) BEFORE checking the local `/m/<token>`, `/m/pipeline/...` or `img.file` copy. Slow/expired URLs stall each image.
3. **Double decode**: `planMaxCrop` calls `sharp(buf).metadata()`, then `renderFractionCrop` calls it again on the same buffer.
4. **Heavy encode**: AI images are large/high-res; output uses `mozjpeg: true` (very slow) + lanczos3 on the full-size source.

## Fix (do all)
1. **Local first** in `loadImageBuffer` (`manualCrop.js`): for each candidate in the same order (`source_url`, `url`, `pipeline_url`), try `bufferFromLocalUrl(url)` first, then `img.file` if it exists, and only then `bufferFromRemote`. Keep `source_url` priority so a re-crop never crops the crop. Lower the remote timeout to 6 s.
2. **Single metadata read**: let `planMaxCrop` return `{ box, meta }` (or accept a precomputed meta) and pass `meta` into `renderFractionCrop` / `writeReviewCrop` via an optional param so the source is measured once. Keep the existing signatures backward compatible (optional params) — other callers (single `crop` action, sibling sync in `sharedFiles.js`/`sharedGallery.js`) must keep working unchanged.
3. **Faster encode** in `renderFractionCrop`: use `.jpeg({ quality: 86, progressive: true, mozjpeg: false })`. Add `sharp(buf, { failOn: 'none' })`. Keep `kernel: 'lanczos3'` only if output ≤ 2048px, otherwise it's fine as is — do not change output dimensions.
4. **Parallel with a cap** in `crop_many` (`routes.js`): split into two phases.
   - Phase A (parallel, concurrency 4, write a tiny inline `mapLimit` helper — no new deps): for each id, resolve `img` + indices, `loadImageBuffer`, `planMaxCrop`, `writeReviewCrop`. Return `{ id, gIdx, genIdx, tIdx, img, written }` or a skipped reason.
   - Phase B (sequential, in original id order): apply the existing mutation logic exactly as today (`applyWrittenCrop` on gallery/generated/tray, `rewriteVariantThumbsAfterCrop`, push to `cropped`, `applied += 1`). Mutations of `gallery`/`generated`/`tray`/`payload` happen ONLY in phase B.
   - Filenames are per-image (R81), so parallel writes cannot collide. If two ids resolve to the same image, crop it once (dedupe by the resolved object).
5. Same treatment for `recrop_all` (~line 914): local file first (use `img.file` before fetching `img.url`), and concurrency 4 via the same helper.

## Tests
- Add/extend a test (next to existing importv2 tests) that runs `crop_many` logic on ~6 generated images + 2 gallery images with local `/m/<token>` files and asserts: every image gets its own `-crop.jpg`, no two cropped URLs are equal, generated images keep `pipeline_url` set, order of `cropped` matches the request order, and `fetch` is never called when a local copy exists (stub global fetch to throw).
- Run the full test suite + `npm run build`. Ignore these pre-existing failures only: "candidate to job fails clearly when Shopify is not connected", "go live blocked without token even with test".

## Done when
- Crop all on a job with 6+ AI images finishes in a few seconds locally, results identical to before.
- Tests + build pass (except the known pre-existing failures).
- Commit, `git push -u origin r82-crop-all-speed`, then STOP. Reply "pushed".
