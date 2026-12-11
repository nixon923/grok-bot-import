# Chrome Plugin Payload — POST /plugin/v1/import

Fields sent by the BRANDR Chrome extension and what reads them.

## Top-level

| Field | Type | Reader | Notes |
|-------|------|--------|-------|
| `url` | string | `createImportGroup`, `buildJobPayload` | Product page URL |
| `offer_id` | string | `createImportGroup`, `canonicalUrlKey` | 1688 offer ID; derived from URL if empty (A1) |
| `source` | string | `createImportGroup` | Always `'plugin'` from the extension |
| `stores` | string[] | `createImportGroup` | Store slugs to import to |
| `settings` | object | `createImportGroup`, `buildJobPayload` | See settings sub-fields |
| `tags` | string[] | `buildJobPayload` | Category + style tags chosen in dock |
| `note` | string | `buildJobPayload` | Free text note shown on the job |
| `scraped` | object | `buildJobPayload` | Full scraped product blob; see scraped sub-fields |

## settings

| Field | Type | Reader |
|-------|------|--------|
| `generate` | boolean | `processV2Job` → Kie image pipeline |
| `backgrounds` | string[] | `processV2Job` → Kie |
| `unique_images_per_store` | boolean | Hidden in UI (not wired to `oncePerGroup` yet) |
| `aspect` | string | `processV2Job` → `agentOptions.imageAspectRatio` |
| `shape` | string\|null | `processV2Job` → `resolveShape` |

## scraped

| Field | Type | Reader | Notes |
|-------|------|--------|-------|
| `url` | string | `buildJobPayload` | Canonical product URL |
| `title` | string | `processV2Job` → copy | Raw supplier title |
| `platform` | string | `processV2Job` | `'1688'`, `'aliexpress'`, `'temu'` |
| `images` | string[] | `buildJobPayload` → image pipeline | Up to 50 gallery images |
| `descriptionImages` | string[] | `processV2Job` | Up to 80 description images |
| `shopifyOptions` | object[] | `processV2Job` → `applyVariantEdits` | Options with values; renames applied before send |
| `variantPricesStock` | object\|null | `processV2Job` → pricing | Per-combo price/stock map |
| `variantCombinations` | object[]\|null | `processV2Job` | Full combo list |
| `spuCode` | string\|null | `createImportGroup` via `offer_id` fallback | 1688 SPU code |
| `offerMeta` | object\|null | `processV2Job` | Trimmed: `isFreeShipping`, `domesticShippingRMB`, `unitPriceRMB`, `spuCode` only |
| `unitPriceRMB` | number\|null | `processV2Job` → `buildVariantPricing` | Supplier price in CNY |
| `domesticShippingRMB` | number\|null | `processV2Job` | Domestic shipping in CNY |
| `isFreeShipping` | boolean | `processV2Job` | Supplier free-shipping flag |
| `sizeChartImageUrl` | string\|null | `buildJobPayload` | Selected size chart image |
| `sizeChartCandidates` | array | `processV2Job` | Candidate images for size chart |
| `sizeChartHtmlDetected` | boolean | `processV2Job` | HTML size chart detected flag |
| `partial` | boolean | `processV2Job` | Partial extraction flag |
| `partialReason` | string\|null | `processV2Job` | Reason for partial |
| `materialAttrs` | object\|null | `processV2Job` | Material attributes |
| `titleKeywords` | string[] | `processV2Job` → copy | Extracted title keywords |
| `unitWeight` | number\|null | `processV2Job` → `v2Metafields` | Weight in grams |
| `unitLength/Width/Height` | number\|null | `processV2Job` → `v2Metafields` | Packaging dimensions in cm |
| `sizeShiftDown1/2/3` | boolean | `processV2Job` → `applyMarketShoeSizes` | Size ladder shift toggles |
| `customShoeSizes` | number[] | `_injectCustomShoeSizes` | EU shoe sizes entered by hand |
| `excluded_colours` | string[] | `processV2Job` → `generateV2Images` | Colour names excluded from generation |

## Removed fields (F)

The following fields were sent by older versions but are **not read** by any server code
and have been stopped or deprecated:

| Field | Reason |
|-------|--------|
| `shoeEuMin` / `shoeEuMax` | Replaced by `customShoeSizes`; no server reader |
| `variantImageMap` | Never consumed by pipeline; variant images come through `shopifyOptions[].values[].imageUrl` |
| `detailUrl` | Not used post-intake |
| `chosenProductName` | Copy model ignores this |
| `brandsForPrompt` | Replaced by `note` field |
| `offerMeta.*` (except trimmed subset) | Full offerMeta fields beyond the four listed are stripped in `buildV2DockPayload` |

## Token (never in payload)

The plugin Bearer token is sent in the `Authorization: Bearer <token>` HTTP header,
never in the JSON body. It is validated by `intakeAuth` middleware.
