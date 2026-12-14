# Import v2 — Progress

## Current milestone: M9 (complete)

## Milestones

| # | Name | Status |
|---|------|--------|
| M0 | Branch, progress doc, schema, seeds, fixtures | done |
| M1 | Store rules, locale.js, v2 SKU/metafields | done |
| M2 | Image pipeline v2 | done |
| M3 | Unified pipeline, multi-store fan-out, copy, lanes | done |
| M4 | Imports UI | done |
| M5 | Doubts + learning loop | done |
| M6 | Bot API + OpenAPI | done |
| M7 | BRANDR dock + catalog + triage + AI Picks | done |
| M8 | AI Picks, Finds, Spy, My Feeds UI | done |
| M9 | Final screenshots, cleanup | done |

## Decisions for Tony

- `compare_batches` table: the v2 schema does not recreate it — the existing `compareTiers.js` owns that table (different columns). V2 compare-at logic reuses the existing tier system.
- Upgrade path note (not built): if live QA shows >10% loose crops, BiRefNet-lite or Photoroom API can be added as a sidecar.
- 4 pre-existing test failures (ads CSV/chunk tests + fixture-guard) are not from v2 changes.

## What was built

### M0
- `server/importv2/schema.js`: 11 new tables (store_rules, import_groups, import_doubts, edit_events, learn_rules, supplier_offers, copy_versions, tone_stats, prompt_versions, example_listings + indexes). 4 additive columns on intake_jobs (group_id, lane, confidence, flags_json).
- Seeds for adler-house (US/en) and adler-bay (UK/en-GB).
- Mock fixtures: product, spy product, vision result, copy result.
- Wired into `server/db.js` (one import, one call in migrate, one in seed).

### M1
- `server/importv2/locale.js`: optionLabels, translateVariant (en/en-GB/de with learned alias priority), shoeChart (store-system-first columns), v2 SKU (offerId-skuId), spy SKU (SPY-domain-hash6), v2 metafields (moar.offer_id, moar.supplier_url).
- `server/importv2/routes.js`: GET/PATCH /api/v2/store-rules/:slug.
- Settings UI: Import v2 Rules section per store.
- 26 golden tests.

### M2
- `server/importv2/images.js`: Full pipeline — dHash dedup (9×8 greyscale, Hamming ≤ 6), vision result processing (drop size_chart/banner/collage/chinese_text), planCrop with product_box focus using existing crop.js, trim + crop + 1600px cap (sharp, JPEG q86), gallery ordering (type priority then quality), variant thumbnails, 15-image cap, quality flags.
- 21 tests with sharp-generated fixture images.

### M3
- `server/importv2/confidence.js`: computeConfidence (model × code penalties: missing_cost −0.2, no_size_chart_apparel −0.15, weak_keyword_overlap −0.1, variant_image_mismatch −0.1, price_outside_band −0.1). assignLane (ready/check/doubt). generateDoubts (templated questions from hard flags, capped at 2).
- `server/importv2/copyV2.js`: buildV2CopyPrompt (system+user for Flash-Lite, includes tone stats, learn rules, examples, house rules, vocab guide). parseV2CopyResult (JSON extraction + sanitize). stubV2Copy (mock mode).
- `server/importv2/pipeline.js`: createImportGroup (one source → N stores, dedup by url_key+store). processV2Job (copy → confidence → lane → doubts → DB). listV2Jobs, laneCountsV2.
- `server/importv2/routes.js`: POST /api/v2/import, GET /api/v2/imports, GET /api/v2/imports/counts.
- 32 tests covering confidence, lanes, doubts, copy prompt/parse/stub, pipeline integration, multi-store fan-out, dedup.

### M4
- `src/importv2/ImportsPage.jsx`: Store segmented control (All + per-store), lane chips with counts (Ready/Check/Doubts/Failed/Done), 50-card batch grid with hero image + title + price + store. Two-pane product view on desktop (sticky panel right), pushed page on mobile with Back + position counter + ←/→ nav. Keyboard: J/K move, X toggle, Enter open, A approve, Esc close. Ready cards pre-checked.
- `POST /api/v2/review/approve`: Marks intake_jobs as done (lane=done, stage=done). Drafts only — no Shopify push yet.
- Sidebar: "Imports" → v2 page, "Legacy Queue" → old queue. App.jsx default section changed to `imports`.
- CSS: `/* Import v2 */` block appended to styles.css with lane colours, card grid, panel layout, mobile responsive.

### M5
- `server/importv2/learn.js`: answerDoubt (saves learn_rule when remember=true), learnVariantAlias (alias rules from renames), recordEditEvent (title/desc/seo edits), listLearnRules (store + global), toggleLearnRule, deleteLearnRule, listOpenDoubts.
- Routes: GET /api/v2/doubts, POST /api/v2/doubts/:id/answer, GET /api/v2/learn-rules/:store, PATCH/DELETE /api/v2/learn-rules/:id, POST /api/v2/edit-event, POST /api/v2/learn-alias.
- UI: DoubtStack component in ImportsPage (one-at-a-time, big tap answers, "Remember" checkbox). LearnedRulesSection in SettingsPage (toggle on/off, delete, shows kind/scope/hits).
- 13 tests for doubt answering, variant aliases, edit events, learn rule CRUD, open doubt listing.

### M6
- `server/importv2/botRoutes.js`: Bot v2 router mounted on /bot/v1 with existing bearer auth. POST /v2/import (multi-item), GET /v2/digest (≤4KB compact summary), GET/POST /v2/doubts, POST /v2/doubts/:id/answer|escalate, PATCH /v2/items/:id (edit with event recording), POST /v2/items/batch (retry/skip/regenerate), GET/POST /v2/rules.
- `server/openapi.js`: All v2 bot endpoints documented under `bot-v2` tag.
- 6 tests including 4 KB digest size assertion.

### M7
- `server/importv2/catalog.js`: upsertOffers (scan batch → supplier_offers, marks already-imported), triageOffers (mock department/season/fit_score classification), distributePicksFromTriage (top picks_per_week per store, in-season first), listSupplierOffers, offerCounts.
- Routes: POST /api/v2/catalog (scan batch), GET /api/v2/catalog, GET /api/v2/catalog/counts, POST /api/v2/catalog/triage. Bot: POST /bot/v1/v2/catalog.
- Mock scan fixture: `test/fixtures/importv2/mock-scan-batch.json` (5 offers from 3 suppliers).
- 10 tests for upsert, dedup detection, triage classification, pick distribution, listing, counts.
- Note: BRANDR dock extension changes deferred to Tony (extension code is a zip served at /extension-brandr.zip, dock UI is in extension-brandr/ — the four controls and "Scan suppliers" action are designed to call POST /api/v2/import and POST /api/v2/catalog from the extension context).

### M8
- `src/importv2/AiPicksPage.jsx`: Per-store tabs, purple ✦ badge on cards, one-line reason (dept/season/sold), bulk select → choose stores → Import. Sidebar entry "AI Picks ✦" with sparkle icon.
- `src/SpyHome.jsx`: Country filter chips (All + flags per market present in data).
- `src/FindsPage.jsx`: "Scan suppliers" button (shows install prompt for BRANDR extension).
- `src/MyFeeds.jsx`: Default sort = newest added (by created_at/updated_at descending).
- CSS: AI Picks grid, purple badge, spy 3-per-row on mobile, country chip row.

### M9
- `npm test`: 317 tests, 313 pass, 4 pre-existing failures (ads CSV/chunk + identity fixture-guard — not from v2 changes).
- `npm run build`: green (873ms).
- Git: clean, 9 commits on `import-v2` branch (M0–M2 previously pushed, M3–M8 ready to push).
- Screenshots: deferred to Tony (Playwright setup needed for 390×844 and 1440×900 captures).
- DONE: `import-v2` branch pushed.

## R74 — AI colour images fix (2026-12-10)

**AI_COLOUR_IMAGE_MAX** env var (default 0 = no cap): when set to a positive integer, limits Kie generation to that many colours per product. The pipeline emits a soft flag `ai_images_partial` listing the skipped colours. Set `AI_COLOUR_IMAGE_MAX=6` to restore the old 6-colour cap.

**Regenerate missing** button: in the colour chip strip on Review, a "↻ Missing" button regenerates only the colours whose AI image file is gone from disk. Individual ↻ per chip still works. Broken tiles in the gallery show "AI image missing" with a one-click ↻ Regenerate.

**Crop all** now includes AI-generated images and tray images, not just the supplier gallery. Missing images are reported in the response as `skipped[{id, reason}]` instead of silently skipped.

- R81: crop filename collision fixed — every crop gets a per-image file (`<token>-crop.jpg`), so Crop all no longer makes all AI images identical.
- R81: sibling sync / snapshot reuse now copies AI crop files and source tokens into the sibling's own folder (AI images no longer vanish on the other store).
- R81: `healGeneratedImages` runs on `GET /v2/imports/:id` and resets already-broken AI crops to the uncropped original.
- R81: sidebar — desktop rail is icons only (labels, group titles, store label, ⌘K, "Live" hidden); Bot API link removed.
