# Import v2: keywords and listing copy

**For:** Claude Code, on the `import-v2` branch. Additive to `docs/IMPORT_V2_SPEC.md` — where they differ, this file wins.
**Do not** change Product-Import-Employee-v2. Legacy `generateCopy` / listing+SEO prompts may stay for old jobs.

---

## 1. What the app does today (main, live)

Two paths, both in `server/copy.js`:

**A. Desk jobs (`generateCopy`, called from `server/jobs.js`).** Default model `gemini-2.5-flash` (`server/settings.js`). Prompts are `COPY_PROMPT_DEFAULTS` in `server/pipelinePrompts.js` (Listing + SEO title), filled by `buildCopyPrompt`. **No image is attached** (`callModel` is invoked without `image`), even though the prompts say images are attached. `MATERIAL` is always `''`; the model gets `candidate.keyword_title` (owner-written phrase) plus `variant_map`, not a 1688 attribute list. The listing call asks for **6** product titles, **6** labelled descriptions (Witty, Luxury, Persuasive, Emotional, Craftsmanship, Comfort), and **6** SEO titles plus `seo_best_index`. Code (`listingToCopy`) keeps the first title and that SEO pick; `seo_description` is a 155-character clip of the body, not a written meta. Then a **second** SEO call returns **3** candidates; `seoSimpleTitle` keeps `recommended_candidate_id`. `jobs.js` repeats this up to `store.copy_candidates` times (default **3**, max 5) and `pickBestCopy` (`server/copyRank.js`) scores them. The owner can pin a runner-up in `src/ImagePanel.jsx`. Language: prompt says `Write {{LANGUAGE}}`; stubs also run `applyMarketLanguage` (`server/markets.js` — US/UK vocab, a few DE strings).

**B. Intake (`generateIntakeCopy`, `server/intake/run.js`).** **One** Flash call, **one** result, **one** image (first scraped photo, shrunk, via `intakeImage`). Returns title, hook, bullets, `seo_title`, invented `brand_name`, tags, `keywords[]`, internal `category_path`, `confidence`. Few-shot examples from `intakeExamples`. No keyword phrase, no written SEO meta, no house rules.

**Shopify push today (`server/shopify.js`, REST Admin `2024-10`).** Title / body / `product_type` (plain `"Apparel"` or `"Home"`, not the standard taxonomy) go on `POST /products.json`. SEO title and meta are written as metafields `global.title_tag` and `global.description_tag`. A 422 retries **without metafields**, so SEO is often dropped. No `category` GID is set. Intake `category_path` is our path (`WOMEN>CLOTHING`), never Shopify's taxonomy. `moar.supplier_url` / `moar.candidate_id` metafields stay.

---

## 2. Decided v2 copy call (one Flash call, one image, one result)

One `gemini-2.5-flash` call per import group for the **English master**. `thinkingBudget` ≤ 512. No second "is it Quilted?" call — evidence is in this call.

**Input**

- **One** image only: the prepared hero / main image (shrunk, ~768px is enough). Do not send the gallery. (The separate image-select vision call in `IMPORT_V2_SPEC.md` §4 still sees all thumbnails; this copy call does not.)
- Translated supplier title and attribute/feature list from the 1688 (or spy) payload (`materialAttrs` in `extension-brandr/agentPayload.js`, plus specs). Translate attributes in code before the call. If attributes are missing, say so explicitly.
- Store market, language, gender/department, internal category, variant summary (and whether colour is a single variant or an option).
- House rules + optional priority-words list for that store-group (§3).
- Last 3 approved listings for this store + category, as examples (§5).
- Dock keyword phrase only if the owner typed one; otherwise the model writes it.

**Output (JSON, one object — no options, no `seo_best_index`, no candidate lists)**

```
keyword_phrase, title, description, seo_title, seo_description,
verified_features[], confidence, brand_name
```

- `keyword_phrase` matches the owner's style, e.g. `Women's Elegant Winter Fleeced Line Water-Resistant Hooded Quilted Puffer Jacket`. This is the phrase; `title` is the branded storefront name (existing `names.js` uniqueness still applies).
- `description` is hook-first, then short body + bullets, same shape as today's intake (convert to `description_html` in code).
- `seo_title` / `seo_description` are written fields (meta is not a clip of the body). Keep current length instincts: SEO title roughly 70–110 characters, leave room if Simprosys will append colour/size; meta ≤ 155.
- `verified_features` is the only allowed feature list. A feature may appear in the phrase, title, description, or SEO **only if** it is visible in the hero image **or** stated in the supplier attributes. Never add Quilted, Waterproof, fleece lining, leather type, etc. without that support. If the image and the attributes disagree on product type, follow the image and lower confidence.
- `confidence` 0–1. Code may lower it further (weak phrase overlap, missing attributes, unverified tokens found in the copy). `< 0.6` or any unverified feature → **Doubts** lane.

Map into existing job fields: `chosen_title`, `description_html`, `seo_title`, `seo_description`, `brand_name`, plus new `keyword_phrase`, `verified_features`, `confidence`. **Tags** stay code (`tagsFrom`). **Internal category** stays ours for the taxonomy lookup (§6) — Gemini does not output a Shopify category.

**Removed from the v2 path only** (legacy endpoints may still return them): 6 title / 6 description / 6 SEO-title options, the second SEO call and its 3 candidates, `copy_candidates` alternative loops, `pickBestCopy` as the chooser, `brand_suggestions`, intake `category_path` as a model-written Shopify category, and `global.title_tag` / `global.description_tag` metafields as the SEO write.

---

## 3. House rules (not the 1,000-row keyword sheet)

One editable text block **per store-group** in Settings (several stores can share a group, e.g. Adler). Optional "priority words" list (100–200 terms the owner actually wants to rank for). Both are sent on every copy call. The full Google Sheet stays a research tool and is not imported.

Seed: `server/importv2/houseRules.seed.md` (create it with the text below; owner can edit in Settings after).

```
Writing style: Women's/Men's (or Kids'/Unisex) first, then a style word (Elegant, Casual, …),
then true features, then season/occasion when it fits, then the product type.
Add a colour word only when the product has a single colour (no colour option).
Materials: women's leather-look → "Vegan Leather"; men's leather-look → "Man-made Leather";
real leather → "Cowhide Leather". Use only materials shoppers know.
Never claim Quilted, Waterproof (vs Water-Resistant), fleece, hood, lining, or similar
unless it is in verified_features. Prefer priority words when they are true for this product.
If nothing on the priority list fits (unique product), describe what is visible / stated.
No promo words, no luxury filler, no other brand's trademarks.
```

Priority words start empty (or a short owner paste). Do not build a keyword-library UI now.

---

## 4. Translation (English is the master)

English copy is always produced first in the Flash+image call.

- **Single store, language is English:** that master is the listing. US vs UK vocabulary is applied in code (`server/markets.js`); if the group has both a US and a UK store, the extra English rewrite is unique per store (see below).
- **Single store, language is not English:** write the English master **and** that language in the **same** Flash call (image sent once, no second round-trip).
- **Multi-store add of the same product:** one English master (Flash+image). Then **one** `gemini-2.5-flash-lite` text-only call writes unique copy for every remaining store (translate + localize keyword phrase, title, description, SEO, priority-word equivalents — not a separate sheet, and not a word-for-word paste). UK/en-GB is a unique English rewrite with UK vocab, not a new language.

**Why this is cheaper:** Flash is $0.30 / $2.50 per 1M tokens; Flash-Lite is $0.10 / $0.40 (Google AI Studio paid tier, Nov 2026). Re-running Flash+image per store would re-pay for the image and the expensive model. A batched Lite text pass is several times cheaper and still unique per store. A lone non-English store stays on one Flash call so we don't add latency for a few tenths of a tenth of a cent.

This amends SPEC rule 6 ("one text call per product per store"): the master is one Flash call per group; extra stores share one Lite call.

---

## 5. Learning

Save a before/after `edit_events` row on every owner (or bot) edit of `keyword_phrase`, `title`, `seo_title`, `seo_description`, or description. Weekly (Sunday), one Flash-Lite call per store-group reads the week's edits and proposes ≤ 8 short house-rule additions. Settings shows them for one-tap Accept / Reject (same idea as SPEC §7 `learn_rules`). Inject the last 3 approved listings for that store + category as few-shot examples on the next copy call.

---

## 6. Shopify category and SEO (not Gemini, not metafields)

Gemini does **not** pick the standard product category. After the draft product exists, set it with Admin GraphQL (use API **2025-01 or later**, `ProductUpdateInput`, argument name `product` — today's code is still REST `2024-10`):

```
mutation ($id: ID!, $category: ID, $seo: SEOInput) {
  productUpdate(product: { id: $id, category: $category, seo: $seo }) {
    product { id category { id name } seo { title description } }
    userErrors { field message }
  }
}
```

`category` is a Taxonomy Category GID (`gid://shopify/TaxonomyCategory/…`). Map our internal department + category with a small table in `server/importv2/taxonomyMap.js` (jackets, dresses, bags, shoes, home, …). If there is no mapping, **omit** `category` and leave Shopify's auto-suggestion. Do not fail the push. `product_type` may stay a merchandising string (`Apparel`, `Home`).

`seo { title, description }` is the official field (`SEOInput`). **Do not** write `global.title_tag` / `global.description_tag` on v2 jobs. Keep `moar.*` metafields. Draft status only, as in the main spec.

Verified: `ProductUpdateInput.category` is `ID` and `ProductUpdateInput.seo` is `SEOInput` (`title`, `description`) in current Admin GraphQL. `productSet` also accepts both; prefer `productUpdate` when the product id is already known.

---

## 7. Cost (estimate, paid Gemini 2.5, Nov 2026)

Figures are approximate. One English master (≈4k input tokens including one image, ≈800 output) on Flash: **about $0.003–$0.005 per product**. Extra stores on one Lite call: **about $0.0004–$0.001 each**. Weekly learn and a 50-title triage batch are Lite pennies. 100 products × 2 stores is still well under $1 of Gemini, paid to Google, not Railway.

---

## 8. Acceptance tests (`test/iv2-copy-keywords.test.js` and a Shopify fixture)

- Prompt builder sends exactly one image part and includes translated attributes, house rules, and 0–3 examples; `MATERIAL` / attributes are not empty when the payload had them.
- Fixture: attributes say "hooded, water-resistant", image caption has no quilted stitch → output must not contain Quilted; unverified tokens in a stubbed model response are stripped or the item is laned Doubts.
- `confidence` 0.4 → Doubts; 0.9 with no flags → Ready (with the other SPEC checks).
- JSON parse yields one title / one description / one SEO title / one meta / one phrase — no arrays of options.
- One store `de`: English + German in the same Flash call (mock). Two stores `en` + `de`: one Flash master, one Lite unique-copy call; German keyword phrase is present and not the raw English string.
- `buildProductPayload` / v2 push: GraphQL variables include `seo.title` and `seo.description`; no `global.title_tag`. Mapped jacket → a `gid://shopify/TaxonomyCategory/…`; unknown category omits `category` and still creates a draft. Status is `draft`.
- Edit of a phrase writes `edit_events` before/after; weekly job posts proposed rules and Accept persists them into the store-group house rules.
