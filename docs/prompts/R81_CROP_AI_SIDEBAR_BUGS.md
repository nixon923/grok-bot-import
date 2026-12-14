# Model: Sonnet

# R81: Crop-all duplicates AI images + AI images vanish on sibling listings + sidebar rail/Bot API — three bug fixes (model: **Claude Sonnet**)

You are in the `grok-bot-import` repo (React + Vite in `src/`, Express + `node:sqlite` in `server/`). Paste-and-run prompt. Do NOT plan out loud; fix. One branch, three bugs. Root causes below were **reproduced on a scratch DB** — do not re-investigate, just fix and test.

**Why Sonnet (not Opus):** bug 3 looked like it needed deep investigation, but it is already reproduced and the fix is mechanical (copy a file + rewrite 3 fields).

**How to run (owner):** `/clear` → `/model sonnet` → paste this whole file → skip Plan mode.

## Setup (strict git rules)
1. `git checkout main && git pull`
2. `git checkout -b r81-crop-ai-sidebar-bugs`
3. NEVER touch `main`. NEVER read or edit `.env`. NEVER deploy. No live network in tests. Never print tokens.
4. Verify with `env -u META_ACCESS_TOKEN npm test` and `npm run build`. **Two known pre-existing, unrelated failures — ignore them:** (a) `r68-meta-capi` "CAPI modes … go live blocked without token even with test"; (b) `smoke.test.js` "candidate to job fails clearly when Shopify is not connected". Anything else red is yours.
5. When done: commit, `git push -u origin r81-crop-ai-sidebar-bugs`, reply "Pushed r81-crop-ai-sidebar-bugs" + 5-line summary. **STOP.** No merge, no deploy, never force-push.

## Locked rules
- **Allowed files — EDIT:** `server/importv2/manualCrop.js`, `server/importv2/sharedFiles.js`, `server/importv2/routes.js` (ONLY the new heal call in `GET /v2/imports/:id`, ~L251), `src/Shell.jsx`, `src/styles.css` (ONLY inside the UIUX-V1 block), `docs/IMPORT_V2_PROGRESS.md` (append 4 lines). **NEW:** `test/r81-crop-ai-sidebar.test.js`.
- **Do NOT touch:** `.env`, `src/importv2/ImportsPage.jsx` (client crop-all code is correct — it sends the right ids and `onCropped` matches by id), `extension/`, `extension-brandr/` (the Chrome plugin has **no** Crop-all path: only a shape selector, so no plugin change and no version bump), `server/pnl/*`, `server/meta/*`, existing tests (edit only if an intended change truly breaks one).
- `src/styles.css` is test-guarded (`test/uiux-v1.test.js` "static wiring"): the markers `/* UIUX-V1` (L3334) < `/* R79 command center` (L3527) < `/* R80 attribution */` must stay in that order; after R80 every selector must start with `.at`; in the UIUX-V1 block `border-radius` is only `0|1px|2px|var(--r)`, no `backdrop-filter` except `none`. **Edit the existing rail rule in place — add nothing after `/* R80 attribution */`.**
- Keep `/docs` the server route (`smoke.test.js` fetches it) — only the sidebar link goes.

---

## BUG 1 — "Crop all" turns every AI image into the same (cropped) image
**Root cause (verified):** `server/importv2/manualCrop.js` `writeReviewCrop` L106: `const rawName = String(img.filename || `${img.id || 'img'}-crop.jpg`);`. AI images in `payload.generated_images` are created with **no `id` and no `filename`** (`imageGen.js` L311: `{ url, type:'generated', colour, reference_source }`), so every AI crop is written to the **same file** `pipeline-images/<job>/img-crop.jpg`; each crop overwrites the previous one. All AI entries then point at that one file (different `?v=` only), so every AI tile shows whichever crop was written last (e.g. Brown). Reproduced: 3 AI images → `crop_many` → 1 file `img-crop.jpg`, 3 entries all `filename:'img-crop.jpg'`. The same applies to single `action:'crop'` on an AI image (routes.js L783). Existing test `r74-ai-images.test.js` Test 6 hides it because its fixtures give every AI image an `id`.

**Fix (manualCrop.js only):** give every crop a stable, per-image filename.
- In `writeReviewCrop`, replace L106-107 with: `const token = mediaTokenFromUrl(img.source_url) || mediaTokenFromUrl(img.url);`.
  - if `token` (an AI `/m/<hex>` image, even if already cropped — its `source_url` keeps the token): `rawName = `${token}-crop.jpg`` — **ignore any existing `img.filename`** (old data has the shared `img-crop.jpg`).
  - else: `rawName = img.filename || `${img.id || sha1(String(img.source_url || img.url || '')).slice(0,16)}-crop.jpg`` (use `node:crypto`; never the literal `img`).
  - keep the existing `path.basename` / sanitise / `startsWith(outDir…)` guard and the `bustPipelineUrl` `?v=rev` cache-bust.
- Nothing else in `routes.js` crop / crop_many needs to change (they already spread `written.image` so `filename`/`pipeline_url`/`crop_rev` become per-image).

**Regression test (`test/r81-crop-ai-sidebar.test.js`, copy the `openTestDb/insertJob` helpers and the express-router + `fetch` pattern from `r74-ai-images.test.js` Test 6; insert jobs with `source` `'plugin'`):**
- Job with 3 AI images in the REAL shape (`{url:'/m/<tok>', type:'generated', colour}` — **no id, no filename**), each token file a solid, different colour (use `sharp`). `POST …/images {action:'crop_many', imageIds:[tok1,tok2,tok3], shape:'3:4'}` → assert 3 distinct `filename` values, 3 distinct files on disk, and each file's mean colour (`sharp(file).stats()`) matches its OWN source colour (not the last one).
- Single `action:'crop'` on image 2 afterwards leaves files 1 and 3 byte-identical to before.
- Second `crop_many` (already-cropped entries) still gives 3 distinct files.

## BUG 3 — AI images disappear from a sibling listing (same source, other store)
**Root cause (verified by repro — do this one before bug 2 as the bug-1 fix feeds it):** when store A's gallery is synced to sibling store B (`syncGalleryFromJob` → `applyGalleryToJob` in `sharedGallery.js` L107-165, also `applySnapshotToPayload` for later imports), B gets a copy of A's `generated_images`. A **cropped** AI entry has `url`/`pipeline_url` = `/m/pipeline/<A>/<file>-crop.jpg` and `source_url` = `/m/<tokenA>`. `sharedFiles.js` has two gaps:
1. `adoptGeneratedImages` (L217) does `if (!token) continue;` (L233) — cropped entries have no `/m/<token>` in `url` so they are skipped: **the crop file is never copied** into B's folder, and `source_url` (still A's token) is never adopted.
2. `adoptPipelineFiles` (L157) only copies files for `gallery`/`dropped`/`supplier_tray`, but then rewrites `/m/pipeline/<A>/` → `/m/pipeline/<B>/` inside `generated_images` as plain text (L189-200) whenever A's gallery has any supplier file.
Result (reproduced: A = 1 supplier image + 3 cropped AI images, sync to B): B's AI entries point at `/m/pipeline/<B>/img-crop.jpg` which **does not exist** → the AI images vanish from B (and with no supplier file in A, B silently depends on A's folder/tokens, so it breaks later when A's files are cleaned). It matches "disappear after a while after the same source was pushed".

**Fix (`sharedFiles.js`):** make `adoptGeneratedImages` handle every entry, not just bare-token ones. For each entry in `payload.generated_images`:
- **(a) Own the source token:** consider both `entry.url` and `entry.source_url` when they are a bare `/m/<hex20-64>`. Reuse the existing copy-to-new-token + `rewriteMap` logic (one map per call so the same old token → same new token), and rewrite `url`, `source_url`, and `id` (when `id` equals the old token), plus the existing thumb/variantImages/colour_thumbs rewrites. Missing token file → `entry.missing = true` as today.
- **(b) Own the crop file:** if `entry.url` or `entry.pipeline_url` matches `/m/pipeline/<dir>/<file>` with `dir !== safeId(jobId)`: `mkdir -p pipeline-images/<own>`, `copyFileSync` (always overwrite) the file into the job's own folder, then rewrite `url`, `pipeline_url` to `/m/pipeline/<own>/<file>` **keeping the `?v=…` query**, and set `entry.file` to the new absolute path when it was set. Also rewrite any `shopifyOptions`/`variantImages`/`colour_thumbs` value equal to the old pipeline URL (bare, no query) — reuse the same `rewriteMap` mechanism (map old pipeline URL → new pipeline URL).
- **(c) Never leave it dangling:** if the crop file cannot be copied (source missing) but the entry's `source_url` token file exists, reset the entry to the uncropped original: `url = source_url`, delete `pipeline_url`, `file`, `filename`, `crop_box`, `crop_rev` (then the user can Crop all again). Never delete anything.
- The early `if (!rewriteMap.size) return;` (L~262) must not skip the new copies' field rewrites — restructure so entries are updated even when only pipeline URLs changed.
- Leave `adoptPipelineFiles` as is (its later text rewrite is now harmless because the file already exists in the job's folder).

**Self-heal for jobs already broken in production (small, same file):** export `healGeneratedImages(payload, jobId, dataDir)` → `true` if it changed anything. For each `generated_images` entry whose `url`/`pipeline_url` is a `/m/pipeline/<dir>/<file>`: (1) file missing on disk, OR (2) two or more entries with **different source tokens** share the same pipeline file (the old bug-1 collision) → apply the same reset as (c) when `source_url` token file exists (otherwise set `missing = true`). Call it in `routes.js` `GET /v2/imports/:id` (L251, the call the review panel makes when it opens): parse `job.payload_json`, heal, and only if changed `UPDATE intake_jobs SET payload_json=?` and use the healed row in the response. Wrap in try/catch (never fail the GET).

**Regression tests (same new test file):**
- **A→B sync with crop files:** A has 1 supplier gallery image (file in `pipeline-images/A/`) + 3 AI images cropped via the router (needs bug 1 fix → 3 distinct crop files). Call `applyGalleryToJob(db, 'A', 'B', dataDir)`. Assert for every B `generated_images` entry: `url` is `/m/pipeline/B/…` and the file **exists** in `pipeline-images/B/`; bytes equal A's matching crop; `source_url` token ≠ A's token and its `media/<token>.jpg` exists.
- Same test with A having **no** supplier gallery image (the other branch).
- **Survives the push of A:** after the sync call `deleteImportJob(db, 'A', { dataDir })` (what push does) — all B AI files + B's tokens still exist, `liveReferences`-protected nothing needed.
- **Snapshot path:** `syncGalleryFromJob` on A then `applySnapshotToPayload` onto a fresh payload for job C → same assertions.
- **Heal:** a B payload whose AI entries point at a missing `/m/pipeline/B/img-crop.jpg` with live `source_url` tokens → `healGeneratedImages` returns true and every `url` now resolves; a payload with 2 entries sharing `img-crop.jpg` is reset; a healthy payload returns `false` and is untouched.
- Existing `r74-ai-images.test.js` and `r20-crop.test.js` must stay green.

## BUG 2 — Sidebar: remove "Bot API"; desktop rail must be icons only
**2a — Bot API link.** `src/Shell.jsx` L443: `<a href="/docs">Bot API</a>` inside `<div className="aside-foot sb-foot">`. Delete that `<a>` (remove it everywhere — desktop and mobile; the owner asked for it gone). Keep the Live/Offline `sb-live` indicator; in `styles.css` set `.sb-foot` (L3444, UIUX-V1 block) to `justify-content: flex-start` so the lone status item is left-aligned. Do not remove the `/docs` route or `SettingsPage.jsx`'s "Bot API key" section.

**2b — Collapsed rail shows icon + text.** **Root cause (CSS specificity):** the rail rule `.app.nav-closed .sb-label { display:none }` (styles.css L3451, inside `@media (min-width: 861px)`) has specificity (0,3,0); the base rule L3442 `.app > aside nav a.sb-item .sb-label { … display:inline; flex:1 … }` is (0,3,3) and wins, so nav labels stay visible next to the icon in the 52px rail.
**Fix (styles.css, inside that same `@media (min-width: 861px)` rail block, L3449-3456):** add
`.app.nav-closed > aside nav a.sb-item .sb-label { display: none; }`
and make sure nothing else leaks text in rail mode — also hide with equal-or-higher specificity: `.app.nav-closed > aside .sb-ghead` (group titles), `.app.nav-closed > aside .sb-head .sb-scope, … .sb-k` (store label, ⌘K pill), `.app.nav-closed > aside .sb-live .sb-label` (the "Live" word; keep the dot centred), `.app.nav-closed > aside .sb-badge` text (it is already a 6px dot: keep, but confirm `font-size:0` wins). Each nav item stays a centred 52px icon cell with its `title` tooltip (Shell.jsx already sets `title={rail ? label : undefined}`). The topbar notification bell is outside the aside and is unaffected. **Do not change the mobile drawer** (`@media (max-width: 860px)` block at L3506) — labels must still show there.

**Regression test (static, in the new test file, read `src/Shell.jsx` and `src/styles.css` with `fs`):**
- `Shell.jsx` does not contain `Bot API` nor `href="/docs"`; still contains `sb-live`.
- Slice the `@media (min-width: 861px)` rail block that contains `.app.nav-closed .sb-head` and assert it contains a selector with `nav-closed`, `a.sb-item` and `.sb-label` followed by `display: none`, plus `.sb-ghead`, `.sb-scope`, `.sb-k` hidden; and that the mobile block has no rule hiding `.sb-label`.
- `test/uiux-v1.test.js` "static wiring" still green.

---

## Docs
Append to `docs/IMPORT_V2_PROGRESS.md`: 4 lines — R81: crop filename collision fixed (per-token crop file), sibling sync now copies AI crop files + source tokens, `healGeneratedImages` on job open, sidebar rail labels hidden / Bot API link removed.

## Done when
- [ ] Crop all (and single crop) on a job with several AI images gives each AI image its **own** cropped file and content (test with real-shape AI entries, no id/filename).
- [ ] Syncing A→B (and snapshot reuse) copies every AI crop file + source token into B's own folder/tokens; B's AI images are servable, and still servable after A is pushed/deleted.
- [ ] Opening an already-broken job (missing crop file or shared `img-crop.jpg`) self-heals to the uncropped original (Crop all re-crops it).
- [ ] No "Bot API" link in the sidebar; desktop collapsed sidebar is a pure 52px icon rail (no labels, group titles, store label, ⌘K pill or "Live" word); mobile drawer unchanged.
- [ ] `env -u META_ACCESS_TOKEN npm test` green except the 2 known pre-existing failures (CAPI "go live blocked without token even with test"; smoke "candidate to job fails clearly when Shopify is not connected"); `npm run build` passes.
- [ ] Only the allowed files changed; no `.env`, no `ImportsPage.jsx`, no extension changes; nothing deployed or merged.

## Finish
Commit (messages start "R81:"), `git push -u origin r81-crop-ai-sidebar-bugs`, reply "Pushed r81-crop-ai-sidebar-bugs" with a 5-line summary (bug 1, bug 3 + heal, bug 2a, bug 2b, tests/docs). **STOP.**
