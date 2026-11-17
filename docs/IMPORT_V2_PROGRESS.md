# Import v2 — Progress

## Current milestone: M2 (complete)

## Milestones

| # | Name | Status |
|---|------|--------|
| M0 | Branch, progress doc, schema, seeds, fixtures | done |
| M1 | Store rules, locale.js, v2 SKU/metafields | done |
| M2 | Image pipeline v2 | done |
| M3 | Unified pipeline, multi-store fan-out, copy, lanes | not started |
| M4 | Imports UI | not started |
| M5 | Doubts + learning loop | not started |
| M6 | Bot API + OpenAPI | not started |
| M7 | BRANDR dock + catalog + triage + AI Picks | not started |
| M8 | AI Picks, Finds, Spy, My Feeds UI | not started |
| M9 | Final screenshots, cleanup | not started |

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
