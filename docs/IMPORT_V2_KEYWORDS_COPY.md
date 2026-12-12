# Auto Importer: understand → write → push

**For:** Claude Code, on the `import-v2` branch. Additive to `docs/IMPORT_V2_SPEC.md` — where they differ, this file wins (including §5.1 dock controls).
**Do not** change the separate legacy importer repo. Legacy job/intake copy paths may stay for old jobs.

The owner lands on a 1688 listing, picks variants, glances at the auto-detected tag chips like `[MEN][SHOES]` (and changes them only if needed), optionally turns on image generation, optionally pastes a size chart or a short note, and hits **Send**. Everything else is automatic. The frontend stays simple; the backend does the work. Teaching is a chat box, not a form.

---

## 0. Why a prescreen exists

Suppliers rarely use Western feature words such as "Quilted". The Chrome dock's title-tag classifier (`extension-brandr/1688-product-classifier.js`) is often wrong, and those tags currently pick the image-generation prompt via `candidate.category_path` → `resolveForCandidate` (`server/promptLibrary.js`). The owner should not have to set `[MEN][SHOES]` on every listing, but the **existing tag chips stay visible and editable** in the dock, exactly as they work today — never hidden under an Override. Auto-detect (`1688-product-classifier.js`) pre-fills them when it can; they stay optional. If the owner sets or changes them, that pick always wins and drives the image-prompt path and our internal category. If they are left empty, Stage 1 decides. If they were only auto-filled and Stage 1 disagrees, the review UI shows an amber chip (§8). These dock tags are **internal only** and are never sent to Shopify as product tags. Stage 1 also works out features, the keyword phrase, variant names, and the size chart.

---

## 1. Pipeline (one hired importer)

```
Send → Read → Image select/crop/order (SPEC §4) → Understand (Flash, 1 call)
     → Write (Lite, 1 call per group) → [optional Kie, using Understand's category]
     → Price (code) → Lanes → Batch review → Shopify draft
     → productUpdate category + seo.title → read back → reorder/verify images
```

Image *selection* (SPEC §4) runs first so Understand gets a real hero and a real detail shot. Optional Kie generation moves to **after** Understand, because the prompt path comes from the owner's manual dock tags when set, otherwise from Stage 1's category. This amends the SPEC picture only when Generate is on.

---

## 2. Stage 1 — Understand (`gemini-2.5-flash`, one call)

**Input**

- Two shrunk images: the §4 hero, plus the best `detail` (if none, a second clear product shot). If there is no pasted or supplier-text size chart, and §4 marked a `size_chart` image, attach that as a third image in the **same** call.
- Translated supplier title and attributes (`materialAttrs` in `extension-brandr/agentPayload.js`, plus specs). Translate in code first. If attributes are thin, say so — do not pretend they are complete.
- Selected variant names, store size system, house rules, optional owner note / pasted size chart.
- Three nearest examples from the examples bank for the same category (title, keyword phrase or SEO title, our category).

**Output (one JSON object)**

- `gender` (`women|men|kids|unisex`), `department`, `category` — `category` must be one value from our fixed list (~40, below). This list drives the image-prompt path and the Shopify taxonomy lookup, unless the owner **manually set dock tags** (e.g. `[MEN][SHOES]`): those always win and map to our category / prompt path. Auto-filled tags that Stage 1 disagrees with get an amber chip in review (§8). Empty tags: Stage 1 decides.
- `features[]`: `{ name, evidence: "image"|"text"|"inferred", confidence }`. Inferred features (e.g. Quilted) are allowed only when visually clear in the attached photos, and must be flagged `inferred`. If confidence on an inferred feature is < 0.6, drop it from copy or send the field to Doubts.
- `keyword_phrase` in the owner's style, e.g. `Women's Elegant Winter Fleeced Line Water-Resistant Hooded Quilted Puffer Jacket`.
- `variants[]`: cleaned English colour and size names (normalize "army green" → a house-rule colour, sizes into the store's system). Code then applies `server/importv2/locale.js`.
- `size_chart`: rows from the pasted text, from supplier text/HTML table, or read from a size-chart image. `size_chart_missing: true` if none.
- `confidence` 0–1, and at most **two** doubt questions (one-tap answers). Fields or overall confidence < 0.6 → Doubts lane.

---

## 3. Our category list and image prompts

Keep a single table in `server/importv2/categories.js` (~40 values). Seed from the extension taxonomy plus the gaps the stores actually sell (outerwear, skirts, home). Each row: `id`, `label`, `gender`, `department`, `image_prompt_path`, `shopify_taxonomy_gid`.

Suggested ids (Claude may tidy names, not the count much):

- Women: dresses, tops, outerwear, bottoms, skirts, swimwear, heels, sandals, flats, sneakers, boots, loafers, bags-shoulder, bags-tote, bags-crossbody, bags-backpack, bags-clutch, jewellery, belts, hats, scarves
- Men: tops, bottoms, outerwear, sneakers, loafers, formal, boots, sandals, bags, belts, watches, wallets, hats
- Kids: shoes, tops, bottoms
- Home: cushions, throws, decor
- Fallback: unisex-other

**Image prompts today are a blocker.** `IMAGE_LIBRARY_SEED` (`server/imageLibrarySeed.js`) only has five paths: `WOMEN>CLOTHING`, `WOMEN>BOTTOM`, `MEN>CLOTHING`, `MEN>BOTTOM`, `MISC>ALL`. `resolveForCandidate` requires an exact path and has no parent fallback, so `WOMEN>SHOES` already fails. Expand the library so each of the ~40 ids maps to a path. If a specific prompt is not written yet, fall back to a parent path (e.g. `WOMEN>SHOES>HEELS` → `WOMEN>SHOES` → `WOMEN>CLOTHING`) and never block generation. New paths can start by inheriting the parent `base_prompt`. **Shoes and Bags image-generation prompts are pending from the owner**; until they are pasted into Prompts, those paths use the parent fallback.

Look up real Shopify taxonomy GIDs (`gid://shopify/TaxonomyCategory/…`) from the official taxonomy when filling the table.

---

## 4. Stage 2 — Write (`gemini-2.5-flash-lite`, one result, no options)

**Use Flash-Lite by default.** Stage 1 already did the visual work and produced verified features, the keyword phrase, and the category. Writing a title, description, and SEO title from that brief is a text job. Lite is 3× cheaper on input and 6× cheaper on output than Flash, and examples plus a code validator are the quality gate. Retry once on Flash only if Lite fails validation (length, unverified feature word, missing SEO title).

**Output only:** `title` (branded storefront name; existing `names.js` uniqueness still applies), `description` (one full hook-first body + bullets → `description_html` in code), `description_tone`, `hooks` (exactly 3 one-line openings in other tones — not full descriptions), `seo_title`. **No SEO meta description. No six-description option lists. No category from this call.** Tones and hooks are specified in §14.

English is the master, produced in the Lite call (or in the same call as the store language when the only target is non-English). Unique copy per store on multi-store adds: one Lite call writes all remaining stores (UK is a unique English rewrite with `server/markets.js` vocab, not a new language). Keyword-phrase language equivalents are produced here, not a separate sheet.

House rules (editable per store-group in Settings) plus optional priority words (100–200) ride along, same idea as before (Vegan Leather / Man-made Leather / Cowhide Leather, colour only for a single variant, season/occasion when true). Seed in `server/importv2/houseRules.seed.md`.

Map into existing fields: `chosen_title`, `description_html`, `seo_title`, `brand_name`, `keyword_phrase`, `verified_features`, `confidence`. **Do not** generate Shopify product tags. Drop `global.title_tag` / `global.description_tag`. Internal category is Stage 1's `category`, never a model-written Shopify GID.

---

## 5. Examples bank

One-time (and later on demand) import from each connected store: Admin GraphQL of existing products → `example_listings` (`store_slug`, `title`, `seo_title`, `keyword_phrase` if we have one, `category` mapped from Shopify's taxonomy or `productType`, `status`). Old listings often have no keyword phrase — use `seo.title` as the style example. Stage 1 receives the 3 nearest in the same category. After each approved v2 push, append the new listing.

---

## 6. Shopify push — category, SEO title, images, no tags

Use Admin GraphQL **2025-01 or later** (`ProductUpdateInput`, argument `product`). Today's `server/shopify.js` is REST + GraphQL `2024-10`, always sets `tags`, writes SEO as metafields, and on HTTP 422 retries **without metafields** (SEO is often dropped). Category GID is never set. `productCreateMedia` does not set position and does not read media back.

For v2 jobs, after the draft exists:

```
productUpdate(product: { id, category, seo: { title } }) {
  product { id category { id name } seo { title } media(first: 30) { nodes { id alt } } }
  userErrors { field message }
}
```

Then **read back** (a follow-up query is fine). Compare `category.id` to the mapped GID and `seo.title` to ours. On mismatch or error: retry once, then show a **red flag** on the item (Failed or Doubts) with the Shopify error. Never silent. Never leave Shopify's auto-suggestion as the success path. If the lookup table has no GID for this category, that is also a red flag, not a skip.

**Images:** attach in the SPEC §4 order (`productCreateMedia` in that order). Query `media` back. If order differs, call `productReorderMedia`, read back again, red-flag if still wrong.

**Do not** send Shopify `tags` on v2 products (`tags` must be omitted or an empty array). Do not write `global.title_tag` / `global.description_tag`. Keep `moar.*` metafields. `product_type` may stay a merchandising string. Drafts only.

---

## 7. Teaching by chat, not by forms

A small **Teach** panel on the product view (and a short shop-wide box in Settings). Backend: `gemini-2.5-flash-lite`. The owner types naturally ("men's fake leather = Man-made Leather", "this was a dress, not a skirt"). The model proposes a house rule, a category correction, or a variant alias; the UI shows a **confirm chip** (Accept / Edit / Dismiss). Accept writes `learn_rules` + `edit_events` and, if it is a correction on this product, reapplies Stage 2 or the category push.

Also: every edit of phrase / title / SEO title / description / category / variants writes before/after `edit_events`. Weekly, one Lite call per store-group proposes ≤ 8 rule additions for Accept / Reject in Settings (SPEC §7). Last 3 approved listings for that store + category stay in the prompt.

**Grok Bot is not called per product.** Once a day, a short digest of Failed + open Doubts goes to the Bot API for Tony/Quentin. No other Grok usage in this pipeline.

---

## 8. Extension dock (front-end simplicity, speed)

Amend SPEC §5.1. Compact dark Apple style, same as the desk. Works on 1688 **detail pages without a reload** (rebind on SPA / URL change). Keep it minimal.

**Always visible, in order**

1. **Stores** — multi-select chips. Remember the last store(s). Also remember image-gen on/off, aspect, and last stores **per category** (so shoes reopen with the last shoe settings).
2. **Tags** — the current chip UI (e.g. `[MEN][SHOES]`), always visible like today, never under an Override. Auto-detect pre-fills them when possible; they stay optional (the owner can clear them). If the owner sets or edits them, set `tags_manual` on the payload: they **always win** over Stage 1 and drive the image-prompt path and our internal category. If left empty, Stage 1 decides. These tags are internal only — never sent to Shopify as product tags.
3. **Variants** — multi-select with **Select all** and **Invert**, plus a compact thumbnail grid for colour variants.
4. **Image generation** toggle. Aspect chips and per-variant reference thumbs only when it is on. Toggle and aspect are remembered (globally and per category, above).
5. **Send**, plus **Send & next tab** (queues this listing, then jumps to the next open 1688 detail tab if there is one).

**Collapsed by default:** **Note / size chart** (paste a table, a measurement note, or a short instruction). Empty = automatic.

**After Send (queued).** Send returns instantly; processing is server-side (`POST /api/v2/import` returns a group id). A small badge on the dock icon (and in the dock header) shows the in-flight count. Failures show a clear error toast with **Retry**. Status is also visible in the desk Imports lanes.

**Amber chip (disagreement).** Only when the tags were **auto-filled** (not manually set, not empty) and Stage 1 disagrees. The Imports review (product panel) shows a small amber chip, e.g. `AI thinks: Men > Shoes` (subtitle: the plugin's auto tags). Tap accepts the AI value (already used provisionally for prompts and taxonomy so Send is not blocked). A smaller `Keep [MEN][DRESSES]` reverts to the auto tags and re-resolves the image-prompt path if Generate was on. Until the owner acts, the item is at least in the Check lane. No chip when the owner set tags manually, and no chip when tags were left empty (Stage 1 simply decides).

**Shortcuts** (when the dock is focused, not while typing in the note box): `Enter` = Send, `S` = toggle the store chip row, `G` = toggle image generation.

**Payload:** existing scrape (including `tags`) + `note`, `size_chart_paste`, `tags_manual`. Extract HTML size-chart **text/rows** when `sizeChartHtmlDetected` is true — today `normalize.js` reads `brandr.sizeChartRows`, but the extension often sends the flag without rows.

Finds / Spy / bulk add use the same pipeline with agent defaults (no dock tags; Stage 1 decides).

---

## 9. Cost per product (estimates, Nov 2026 paid tiers)

Rates: Flash $0.30 in / $2.50 out per 1M tokens; Flash-Lite $0.10 / $0.40. Figures are approximate, not measured.

| Step | Model | What is sent | Est. tokens (in / out) | Est. USD |
| --- | --- | --- | --- | --- |
| Image select/crop (SPEC §4) | Flash-Lite | All unique 384px thumbs, one call, cached by hash | 5–8k / 2–4k | $0.0015–$0.0025 |
| Understand | Flash | 2 images (3 if a chart image), attributes, rules, 3 examples | 4–6k / 0.8–1.2k | $0.0035–$0.005 |
| Write (1 store) | Flash-Lite | Text brief only | 2k / 0.5–0.8k | $0.0004–$0.0005 |
| Write (each extra store) | Flash-Lite | Same batched call | +1k / +0.5k | +$0.0003–$0.0005 |
| **Total, 1 store, no Kie** |  |  |  | **~$0.005–$0.008** |
| **Total, 2 stores, no Kie** |  |  |  | **~$0.006–$0.009** |

Teach chat and the weekly rule proposal are Lite pennies, not per product. 100 products × 2 stores ≈ $0.60–$0.90 of Gemini, paid to Google, not Railway.

**Image generation is excluded from the totals above.** Existing path: Kie `nano-banana-2-1` (`server/kie.js`, overridable by `KIE_IMAGE_MODEL`). The app bills Kie at **$0.005 per credit** (`USD_PER_CREDIT`) using each task's `creditsConsumed`. Typical credits per image are not hardcoded, so USD per generated image is whatever Kie returns in `cost.usd` (logged). One image per chosen variant, plus an optional detail shot.

---


## 11. Review, regenerate, and no extra step

There is **no extra review step before Send**. The plugin queues the import and returns immediately. Review is the existing Imports lanes (Ready / Check / Doubts / Failed / Done). Ready items can be bulk-approved; Doubts need one tap. **Approve** pushes Shopify drafts directly (never Active).

**Regenerate in the product panel** (not a new page): per-field buttons for Title, Description, SEO title, and a single image, plus **Regenerate all copy**. Optional "with a hint" box ("shorter", "more festive") is sent with that call. Each regenerate appends a version; keep **at most 5 versions per field** (drop the oldest unused). Swipe or tap to compare; the chosen version becomes the live field and is what Approve uses.

**Storage of versions:** copy versions are small SQLite rows (`copy_versions`: job/item id, field, body, hint, created_at, chosen). 5 versions × 3 text fields × 150 products is well under 1 MB. Image regenerates write a new file on the volume and record its `/m/:token` in the same table (`field=image`); cap 5 versions per image slot. A copy regenerate costs about one Write call (Flash-Lite, ~$0.0004–$0.0005). An image regenerate costs one Kie generation (billed as today).

## 12. Image storage (no Cloudinary)

**Today:** generated (Kie) and cropped images are downloaded immediately (Kie remote URLs are not kept; they can expire) and saved as JPEG quality 86 under `DATA_DIR/media` (`{token}.jpg`), served at `/m/:token`. `DATA_DIR` is `/app/data` in Docker. Production volume `moar-data` is mounted there, currently **500 MB**, IAD. There is **no Cloudinary** in this app, and **no media cleanup**. Copy lives in SQLite (`candidates.copy_options_json`, `jobs.result_json`, intake `payload_json`). The crop path does not cap long-edge size.

**Estimate for 150 products in review, ~12 images each:** 1,800 files. At current q86 with no resize, typical 150–300 KB (use 200 KB) → **~360 MB**. With a 1600px long-edge cap (add this) → ~100–180 KB (use 150 KB) → **~270 MB**. Text versions are negligible. Without cleanup, 200 products/week would fill a 500 MB volume in about a week.

**Decision: stay on the Railway volume. Do not add Cloudinary or R2.** It is the cheapest robust path: the files already live there, the app already serves them, and Railway bills volume at **$0.15/GB used** (not allocated). Pro volumes can live-resize up to 50 GB with no downtime. 150 products at ~270 MB fit the current 500 MB if we clean up immediately after push; do both:

1. When saving, resize long edge to 1600 px, JPEG 86 (quality stays good enough for Shopify upload).
2. After a **successful** Shopify push and image-order read-back, **delete media immediately** (including unchosen regenerate versions). Unpushed review items are never deleted. Failed pushes keep their files.
3. If used space exceeds ~70% of the volume, live-resize `moar-data` to 5 GB (likely << $1/month at $0.15/GB used). Revisit R2 only if the queue regularly exceeds several GB; skip Cloudinary (egress fees, extra account).

## 13. Brand names (no lists)

The owner will not curate brand-name lists. Remove the Brand page from the sidebar; merge per-store **image-prompt** overrides into the Prompts page (`docs/IMPORT_V2_PROMPTS_PLUGIN.md` §1–2).

A built-in name bank in `server/names.js` (women / men / unisex / home, high perceived value, no trademarks) is the only source. Write picks a random name that is unique on that store. Review has **Shuffle name** only (another bank pick, no model call, no prompt from the owner). Do not invent names in Gemini.

## 14. Description tones (hooks, not six full drafts)

Tones, fixed labels: **Witty, Luxury, Persuasive, Emotional, Craftsmanship, Style, Comfort**. (Luxury is the premium-craft voice — still no banned words like Luxury/Luxe in the copy itself, as in the existing listing prompt.)

The Write call returns **one** full description in the tone it judges best for the product, plus **3 one-line opening hooks** in 3 other fitting tones (`hooks: [{ tone, hook }]`). This replaces today's 6 full descriptions per product. Cost stays inside the same Lite Write call.

**In review:** the chosen description is shown first, with its tone chip highlighted. The 3 hooks sit under it. Tapping a hook runs **one Flash-Lite call** that expands that hook into a full description in that tone (same brief + hint box if used) and saves it as a `copy_versions` row (`field=description`, store the tone). Tone chips let the owner **force any** of the seven tones (including ones that were not in the hooks); that is also one Lite call and a new version. Swipe/tap versions as in §11. The chosen version is what Approve uses.

**Learning:** each time a description is chosen (tap, force-tone, or Approve of the default), increment a per-store + category + tone counter (`tone_stats`). The next Write prompt for that category includes a short preference line, e.g. "In this category the owner has preferred Craftsmanship (12) and Witty (5)." Stats only; no extra model call.

## 10. Acceptance tests

- Understand fixture with a clearly quilted hero and thin supplier text: `Quilted` appears with `evidence: "inferred"` and is allowed in the keyword phrase. Same product, smooth non-quilted photo: `Quilted` is absent; if a stubbed model adds it, code strips it or lanes Doubts.
- Auto-filled tags `[MEN][SHOES]` on a women's dress, not manual: Stage 1 may choose a women's dress id; amber chip appears; Kie uses Stage 1 provisionally until the owner taps Keep or Accept.
- Manual tags `[MEN][SHOES]` (`tags_manual`): they win over Stage 1, drive the image-prompt path and internal category, and produce no amber chip. Empty tags: Stage 1 decides, no chip.
- Dock tags never appear in the Shopify `tags` field (internal only).
- Confidence 0.4, or an inferred feature at 0.4, or `size_chart_missing` on apparel → Doubts, at most two questions, one-tap answers.
- Write returns one title, one full description with a `description_tone`, exactly 3 hook one-liners in other tones, one `seo_title`, no `seo_description`, no tag list, and no array of 6 full descriptions.
- One `de` store: English master + German in the Write call. Two stores `en` + `de`: unique German keyword phrase, unique titles.
- `resolveForCandidate` on an unseeded child path falls back to a parent and does not throw.
- v2 push: GraphQL includes `seo.title` and a taxonomy GID; **no** `tags`, **no** `global.title_tag`. Read-back fixture with a wrong category triggers one retry then a red flag. Media returned in the wrong order triggers `productReorderMedia` and a second read-back; still wrong → red flag. Status is `draft`.
- Examples import stores title + seo title from a Shopify fixture; Understand prompt includes 3 same-category examples.
- Teach: "men's fake leather = Man-made Leather" → confirm chip → Accept writes a house rule used on the next Write call. A phrase edit writes `edit_events` before/after.
- Dock payload: Send with auto-filled tags (not `tags_manual`) and generate toggle works; `note` / `size_chart_paste` appear when the box was used. Manual tags on the payload are what Kie and our category use, even if Stage 1 disagrees (no amber chip). Auto-filled vs Stage 1 disagreement sets an amber chip and Check lane; accepting keeps the AI category; "Keep plugin's" reverts. Empty tags: Stage 1 decides, no chip.
- Queued Send: the import HTTP handler returns a group id without waiting for Understand/Write; a later job updates lanes. Image list after §4 is ≤ 15 and still has a hero plus one thumb per variant.
- Regenerate title in review appends a `copy_versions` row and keeps ≤ 5 versions; choosing one updates the live title. "Regenerate all copy" writes three fields. Hint is stored on the row.
- Approve from Ready pushes a Shopify draft with no extra review step. Image tokens for a pushed, read-back-verified item are deleted immediately; an unpushed item's files remain.
- Shuffle name in review changes only the title prefix from the built-in bank, with no model call and no owner-curated list.
- Tapping a Style hook (when the default was Comfort) creates a new description version in Style from one Lite call. Forcing the Witty chip when it was not in the hooks does the same. Approving a Craftsmanship description increments `tone_stats` for that store+category; the next Write prompt for that category mentions the preference.

## R77: single description, no GMC field, no row-dropped size charts

- **Description** is 650-950 plain-text characters (hook, deciding-facts paragraph, body, 4-6 bullets). It IS the GMC description: Simprosys syncs the product description to Google Merchant Center.
- **SEO meta description** is auto-filled by Shopify from the product description; we send no `seo.description` key.
- **Size chart** never drops rows. When a shift (1-down/2-down/3-down) is set, code relabels the SIZE column in place using `relabelChartSizes`. The AI extracts charts with raw supplier labels (no shift instruction). An `ai_size_chart_shift_applied` marker prevents double-shifting and cross-store leakage on shared charts.
- **`gmc_description`** is no longer generated, stored, pushed, or shown. Old jobs with the field still open and push without error.
- Prompt migration flag: `migration_listing_prompt_r77`. DB rows at the S14 or pre-S14 default are overwritten with R77 defaults; customized rows get GMC blocks stripped and R77 spec appended.
