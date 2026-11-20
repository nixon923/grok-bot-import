# FIX_S4_FLOW — Chrome Plugin → Hub core flow (make 100 imports/day easy)

Model: **Claude Opus** for Part A. Part B can go to a Cursor cloud agent (or Sonnet) after Part A merges.
Repo: moar-brands hub. Branch: create `s4-flow` from `main` (c200389). Do NOT touch Product-Import-Employee-v2.
Test command (must stay green, no paid calls):
`env -u KIE_API_KEY -u VERTEX_SERVICE_ACCOUNT_JSON -u SHOPIFY_API_KEY_ADLER_HOUSE -u SHOPIFY_API_SECRET_ADLER_HOUSE -u GEMINI_API_KEY -u GOOGLE_API_KEY npm test`

## Locked rules (do not change)
- LISTING_ALL_IN_ONE / SEO_TITLE_SIMPLE prompts stay byte-identical (existing test enforces it).
- Pricing: 6.858 CNY/USD fixed, 33–34% COGS, charm pricing (e.g. $124.99 US / £89.99 UK); cost per item sent.
- Shopify push: DRAFT only, never Active; no Shopify tags; no Shopify category; Vendor = store name;
  product_type from fixed list only: WOMEN>{CLOTHING,BOTTOMS,SHOES,BAGS,ACCESSORIES}, MEN>{same}, HOME, MISC.
  GMC collection = Adler House only.
- No real Kie/Gemini/Vertex/Shopify calls in tests (mock everything). Never print secrets. No force-push.
- Plugin version bump: extension-brandr/manifest.json → **1.6.0**.

---
## PART A — must do (in this order)

### A1. BUG (item 4): approved doubts make the product vanish  ← fix first
Root cause (verified in code):
1. `server/importv2/learn.js:28-50 answerDoubt()` only sets `import_doubts.status='answered'` (+ optional learn_rule). It **never touches `intake_jobs.lane`**, so the job stays `lane='doubt'` forever.
2. `src/importv2/ImportsPage.jsx:222-230`: in the Doubts lane the UI shows only `DoubtStack` (open doubts from `GET /v2/doubts` → `listOpenDoubts`, routes.js:271) and **hides the job grid** (`display:none`). Once both doubts (pipeline caps at 2, `pipeline.js:617`) are answered → "No open doubts", and the job is in no other lane → it disappears. `DoubtStack.answer()` (ImportsPage.jsx:663-675) just drops the card.
3. Same invisibility when a job gets `lane='doubt'` with **zero doubt rows**: `assignLane` (confidence.js:76-86) sends to doubt on any hard flag or confidence<0.6, but `generateDoubts` (confidence.js ~95-120) only covers some codes (few_images, chinese_text, missing_cost…); `no_size_chart_apparel`, `shoe_gender_unknown`, `seo_title_lint`, low confidence (pipeline.js:592-597) can create no question → invisible job.
4. Also: `listV2Jobs`/`laneCountsV2` (pipeline.js:758/779) filter `group_id != ''` → any job without group is invisible; `pushing` lane isn't in the UI LANES (ImportsPage.jsx:11-17), so a stuck push is invisible too.
5. Side bug: `/plugin/v1/import-check` (server/app.js:1049) checks lanes `'processed','pushed'` which don't exist (real: ready/check/doubt/done/pushing) → IMPORTED badge only works via shopify_product_id.
Fix:
- In `answerDoubt` (or the route at routes.js:279 and the bot duplicate botRoutes.js:121): after answering, if the job has **no open doubts left**, move it to `lane='check'` (or `ready` if no remaining hard flags apart from the answered ones) and apply the answer (e.g. shoe gender → set tags/sizes; missing cost → store cost). Return `{ doubt, job_lane }`.
- Every job must be visible in exactly one lane. Add an **All** chip. Never hide the grid. Remove the `group_id != ''` filter (or backfill group_id for orphan jobs in schema.js migration). Show `pushing` jobs in Ready with a spinner state.
- Fix import-check lanes: imported = job exists in any lane except failed; return its lane.
- Re-check prod read-only after deploy: `SELECT lane,count(*) FROM intake_jobs GROUP BY lane` and jobs in lane doubt with 0 open doubts → migrate them to `check` (one-off idempotent migration in schema.js).

### A2. Replace Doubt lane with one simple **Review** view (item 5)
Problem: everything with a hard flag goes to doubt; doubt image has **no CSS** (`.iv2-doubt-img` is not styled anywhere in src → renders at natural size = huge).
- Lanes become: **Review** (was check+doubt), **Ready**, **Failed**, **Done**, **All**. Keep `lane` values in DB backward-compatible (map doubt→review in UI, or migrate to `check`).
- Review = the existing product view (two-pane), pre-cropped gallery thumbnails (max 160px tiles, hero ≤ 360px), with:
  - flags shown as small inline chips with a one-tap fix (e.g. "No size chart → [Use generated] [Skip]", "Shoe gender? → [Women] [Men]"). Old doubt questions render inline as these chips — no separate stack.
  - **Rejected candidates** strip (collapsed by default): images dropped by the pipeline with reason; click to add back.
  - **Crop fix**: click a kept image → simple crop box locked to the job's photo shape (1:1/4:5/2:3), Save re-crops server-side (sharp, no paid calls).
  - Big **Approve → Shopify draft** button + keyboard: A=approve, J/K=next/prev, X=reject. After approve, auto-advance to next.
- Fewer things should need review: make `no_size_chart_apparel` soft when a size chart can be generated from the variant table; `seo_title_lint` soft when fallback title passes min length.

### A3. Tags = simple fixed categories, click-to-select (items 1, 11, 13)
Current: plugin taxonomy comes from `localFetch('/api/pipeline/extension-taxonomy')` (import-dock-tags.js:11,226) — a *local app* URL that never exists for the hub, so it always falls back to `extension-taxonomy-default.js` (Women/Men/Kids/Unisex/Beauty…, Jewellery, Tops, Dresses + "Niche" slot, import-dock-tags.js:12-13). That's the "too many categories".
- Single source of truth: `server/importv2/categories.js:17-18` FIXED list (WOMEN>{CLOTHING,BOTTOMS,SHOES,BAGS,ACCESSORIES}, MEN>{…}, HOME, MISC).
- New hub endpoint `GET /plugin/v1/taxonomy` → `{ categories: [...fixed], styles: [...] }` where styles = background/style tags editable in PROMPTS (e.g. STREET, STUDIO, BEACH; stored in a `style_tags` setting or derived from image_backgrounds names). Plugin fetches via `hubFetch` (not localFetch); default file mirrors the fixed list only.
- Plugin UI: two rows of **chips** — Category (one of the fixed list, pre-selected by classifier) and Style (optional, one, default none). No text input, no "Type", no "Niche". Last-used choice remembered per store. One click switches.
- Tags drive automation only: category → image prompt path, size chart (CLOTHING/BOTTOMS), shoe-size map (SHOES); style → background scene. Never sent to Shopify.
- **BOTTOM vs BOTTOMS (item 11):** prod has both because the migration at `server/importv2/schema.js:190-193` updates table **`image_library` which does not exist** (real tables: `image_categories.path`, `image_backgrounds.category_path`, db.js:242) and the seed `imageLibrarySeed.js:118/136` INSERT-OR-IGNOREs `WOMEN>BOTTOMS`/`MEN>BOTTOMS` next to old `>BOTTOM` rows. Fix: idempotent migration that, for WOMEN and MEN: if `X>BOTTOM` exists, move its backgrounds + base_prompt into `X>BOTTOMS` (keep user-edited prompt if BOTTOMS is still the seed default), update `image_backgrounds.category_path`, `intake_jobs.payload_json` tags/product_type, `learned_defaults`, then delete `X>BOTTOM`. Also replace singular in `server/spy/signals.js:22,88` ('BOTTOM'→'BOTTOMS'), `server/names.js:9`, `server/imagePipeline.js:338` (match `BOTTOMS?`). Test: after migration only BOTTOMS paths exist and running twice is a no-op.

### A4. One photo-shape control (item 2)
`import-dock.js:432-491` "Aspect" (imageAspectRatio → generated images, agentPayload.js:87-92) and `:493+` "Photo shape" (ds.shape → crop shape, agentPayload.js:436-437) are the same concept. Merge into one **Photo shape** chip row (1:1 · 4:5 · 2:3, default from store rules) that sets both `shape` and `imageAspectRatio`. Server: treat `imageAspectRatio` as alias of `shape` if only one is sent.

### A5. Copy option: SEO title only (item 3)
`import-dock.js:327,411-421` "Simple SEO title" toggle (googleMode simple/full; agentPayload.js:76-85) — server never reads `googleMode` (no hits in server/). Remove the toggle and `full` mode; always send the simple SEO-title path. Keep prompts byte-identical.

### A6. KEYWORDS auto-fill (item 6)
Current: the plugin extracts keywords from the 1688 title and fills the field (`import-dock.js:2129-2131`), then `content.js:365-370` builds `chosenProductName = buildSeoTitleSeed(keywords, title)` which **replaces the supplier title** in `server/intake/normalize.js:101` (`title: brandr.chosenProductName || brandr.title`). Keywords are also passed as TITLE_KEYWORDS (`copyV2.js:443`, `:597-614`). So the model gets the same words twice and no real source title → titles converge/echo the keywords and lose uniqueness.
Fix: keywords field **empty by default** (collapsed "Keywords (optional)"); remove the auto-fill and remove the `chosenProductName` seed override — always send the real 1688 title. If the user types keywords, pass them only as TITLE_KEYWORDS (high-intent hints, as the original prompt intends). Test: payload with no typed keywords has `titleKeywords=[]` and title = source title.

### A7. Brand name: fresh, random, one word, per product (items 7, 12)
Why "Odessa": brand comes from fixed preset pools, not generation:
- `pipeline.js:332` → `pickBrand()` (`brands.js:64+`) → `findPool()` (`brands.js:98-118`) looks up `brand_pools` (store,gender,dept) → (gender,'') → ('unisex',''). `schema.js:~196-205` migrated legacy `brands` rows into `brand_pools` as unisex — legacy names come from `server/brandProfiles.js:6` `['Léa','Penelope','Avéra','Luciel','Rosella','Odessa']`. Fallback `DEFAULT_BRANDS` (brands.js:13-31) is 20 two-word names incl. 'Odessa Lane'. Also `copyV2.js:468` uses DEFAULT_BRANDS.
- Current **Shuffle** (`regen.js:212-235 shuffleBrand`): reads the *legacy* `brands` table (not brand_pools), else a hardcoded 8-name list (`regen.js:222`), picks one ≠ current, writes `payload.copy.brand_name` only (title/description that embed the brand are not updated).
Fix:
- New `server/importv2/brandName.js` `generateBrandName({ gender, avoid })`: deterministic-free local generator (no API) — combine curated **one-word** Western/French name stems + gender-appropriate endings (e.g. women: Maëlle, Solène, Coralie, Ottilie…; men: Lucien, Bastien, Everett…) from a large list (≥300 per gender, plus syllable combiner for more), filtered by: one word, 4–9 letters, Latin letters/accents only, not in `BRAND_DENYLIST` (expand to a JSON blocklist of ≥300 fashion/retail brands incl. Zara, Mango, Celine, Sézane, Maje, Sandro, Ba&sh, Reformation, Aritzia, Everlane, Massimo Dutti, COS, Arket, & Other Stories, Jacquemus, Isabel Marant, Ganni, Toteme, Khaite, Loewe, Bottega, Miu Miu, Ferragamo, Tod's, Aldo, Steve Madden, Sam Edelman, Clarks, Ecco, Vagabond, Charles & Keith…), and not used in the store's last 500 products (`brand_recent`).
- Every product gets a fresh name (drop preset pools from the pipeline; keep `brand_pools` table but unused, or allow an explicit store override only if user sets one in Settings — off by default). No 'Odessa'/preset fallback.
- Shuffle = call generateBrandName again and replace the brand everywhere in payload (copy.brand_name, title, description, SEO title) + record in brand_recent.
- Update tests that assert the old preset pools (phase1/smoke/copy/import-quality-s1 tests referencing 'Odessa') to assert the new rules instead (one word, not denylisted, differs across 50 picks).

### A8. Hub: one Imports page (item 8)
`src/App.jsx:19,46,120` + `src/Shell.jsx:7` still expose **Legacy Queue** (`QueuePage.jsx`, legacy `enqueueIntake`). Remove the Legacy Queue nav + route (redirect `#queue` → `#imports`). Keep legacy server tables untouched (read-only), but stop new writes: Spy import (`server/app.js:956-960`) must use the v2 handler (see B1). One-off: list any legacy queue items not done and offer "Move to Imports" (re-enqueue into v2) — button, not automatic.

### A9. End-to-end acceptance test (required)
`test/s4-flow-e2e.test.js` with in-memory DB, all AI/Shopify mocked:
1. POST `/plugin/v1/import` (plugin payload shape from extension-brandr/agentPayload.js, tags `['WOMEN','SHOES']`, shape 4:5, missing gender signal) → job created with group_id, lane=`doubt`/review, 1–2 doubts.
2. GET jobs lane=review (and lane=all) includes the job; lane counts include it.
3. Answer both doubts via POST `/v2/doubts/:id/answer` → job lane becomes check/ready, still listed (never zero lanes).
4. POST approve → lane `pushing` → mocked push → `done` with shopify_product_id; draft status, no tags, no category, vendor=store name, product_type `WOMEN>SHOES`.
5. GET `/plugin/v1/import-check?offerId=…` → `imported:true`.
Plus unit tests: BOTTOM→BOTTOMS migration idempotent; brand generator rules; no keyword auto-seed; one shape control maps to both fields; taxonomy endpoint returns only the fixed list + styles.

### A10. Plugin 1.6.0
Bump manifest to 1.6.0, rebuild zip, update README. Plugin UI order: Store chips · Category chips · Style chips · Photo shape chips · (collapsed) Keywords · variants/size · Import. Should be 1–2 clicks per product.

Deliver Part A as commits on `s4-flow`; all tests green; no deploy (Tony deploys after review).

---
## PART B — later (cloud agent / Sonnet OK)

### B1. Spy bulk import with same options (item 9)
Today `src/SpyStore.jsx:73` imports one product to the **legacy** queue (`server/app.js:956-960 enqueueIntake`, store only). Change: multi-select checkboxes in Spy lists + "Import selected" sheet with the same options as the plugin (store(s), category chip, style chip, photo shape) → POST to the v2 import handler (same code path as `/plugin/v1/import`, `source:'spy'`), one group per batch. Jobs appear in Imports.

### B2. Mobile responsive (item 10)
Imports/Review usable on phone: lanes as horizontal scroll chips, grid 2 columns ≤ 640px, product view stacks (images on top, details below), sticky bottom Approve bar, tap targets ≥ 44px, no horizontal scroll. Check Imports, Review, Spy, Prompts at 375px width.
