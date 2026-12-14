# R83 — Re-cropping an image zooms in further every time ("crops the crop")

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: `git checkout main && git pull`, then `git checkout -b r83-recrop-original`.
- Do NOT touch `main`, `.env`, deploy config, or Railway. Never open `.env`.
- Keep R81 (per-image crop filenames, AI images stay on listing, sibling sync/heal) and R82 (Crop all: gallery panel only, concurrency 4, local-first loading) working.
- Surgical changes only.

## Bug (user report)
Crop an image → Save. Open the crop editor again (or move the box) → Save. The result is zoomed in more each time, in the wrong place, not the chosen square — and that zoomed image is what gets pushed to Shopify.

## Root cause (diagnosed)
Every crop must be cut from the UNTOUCHED ORIGINAL, with the crop box as fractions of the ORIGINAL. Today the second crop reads the first crop:
1. **Server overwrites the original pipeline file.** Gallery images (`server/importv2/imagePipeline2.js` ~1003) have `file`/`filename` = the processed pipeline file and `pipeline_url=/m/pipeline/<job>/<filename>`. `writeReviewCrop` (`server/importv2/manualCrop.js`) uses `img.filename` as the output name, so the crop OVERWRITES that original file in place.
2. **Loader then reads the crop as "source".** `loadImageBuffer` (R82 local-first) checks local candidates `[source_url, url, pipeline_url]`; for a supplier image `source_url`/`url` are remote https, so it falls through to `pipeline_url` → the now-cropped file → crop of a crop. (`if (hasFile && !img.crop_box)` doesn't help because pipeline_url hit earlier.)
3. **Crop editor likely shows the cropped image** (`cropEditorSrc(...)` in `src/importv2/ImportsPage.jsx` ~lines 933, 959–967, 3042) while passing the saved `crop_box` (fractions of the original) → box drawn on the wrong image, so "move the crop" lands in the wrong place.

## Fix
1. **Never overwrite originals.** In `writeReviewCrop`, ALWAYS write to a distinct crop filename: `<base>-crop.jpg` where base = media token, or `path.parse(img.filename).name`, or id/sha1 hash (keep R81 uniqueness). If the name already ends in `-crop`, don't append again. Never write to the file referenced by the image's original `file`.
2. **Remember the original once.** On the first crop, store `orig_file` (the pre-crop `img.file`) and `orig_url` (pre-crop local `pipeline_url` or `/m/<token>` url) on the image, and never change them on later crops (`applyWrittenCrop` in `server/importv2/routes.js` ~71 must preserve them; also anywhere images are copied — sibling sync in `sharedFiles.js`/`sharedGallery.js`, R81 heal, tray → gallery, `rewriteVariantThumbsAfterCrop` must not touch them).
3. **Loader = original only.** `loadImageBuffer` order: `orig_file` (exists) → local `orig_url` → local `source_url` → local `url` ONLY if it isn't a `-crop` file → `img.file` only if `!img.crop_box` → remote `source_url`/`url` (6s) → last resort none. NEVER return bytes from `pipeline_url` or `file` once `crop_box` is set. Any path that looks like `*-crop.jpg` is never a crop source.
4. **Editor shows the original.** `cropEditorSrc` (client) must return the original image (orig_url → source_url → url; never the `-crop` pipeline_url) so the saved `crop_box` overlays correctly. Thumbnails/gallery tiles still show the cropped result.
5. **Legacy jobs** already damaged (original pipeline file overwritten, no orig_file): if `crop_box` exists and `orig_file` is missing, load from remote `source_url` (the supplier URL) rather than the local overwritten file. If that fails, return the existing error ("No source image — cannot crop").

## Tests (add to existing importv2 tests)
- Gallery image with remote source_url + local pipeline file: crop with box A, then crop again with box B → second output equals cropping the ORIGINAL with box B (compare dimensions/pixels against a direct sharp crop of the original), original file bytes unchanged, output filename ends `-crop.jpg` and is not the original filename.
- Repeat crop 3 times with the same box → identical output each time (no progressive zoom).
- AI generated image (`/m/<token>`): same repeat-crop test.
- Crop all (`crop_many`) after a manual crop still crops from the original.
- Stub `fetch` to throw where a local original exists.
- Run full suite + `npm run build`. Ignore only pre-existing failures: "candidate to job fails clearly when Shopify is not connected", "go live blocked without token even with test". Restore any `tmp/*.png` the tests modify; don't commit them.

## Done when
Re-cropping/moving the crop any number of times always cuts from the original at the chosen square; tests + build pass. Commit, `git push -u origin r83-recrop-original` (and also push the branch to the `github` remote if that's the one configured), then STOP and reply "pushed".
