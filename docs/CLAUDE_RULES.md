# MOAR Desk — Claude Chat Rules

This is the reference doc the `get_rules` MCP tool returns. It describes how the desk works, what Claude can and cannot do, and the recommended import workflow.

---

## Stores

| Slug | Name | Market | Language | Currency |
|------|------|--------|----------|----------|
| `adler-house` | Adler House | US | English (en) | USD |
| `adler-bay` | Adler Bay | UK | British English (en-GB) | GBP |

Each store gets its own title, SEO title, and description — copy is never shared. Photos and weight **are** shared across a multi-store group via `group_id`.

---

## Pricing rules (code only — never change via chat)

- **Default pricing:** charm round-up to `x4.99` or `x9.99`. Prices only move up.
- **Target COGS:** nearest charm to 33.5% of `(sale + $7.99)`, never below ~32%.
- **Floor (US, USD):** $29.99 when landed cost is under $12. No floor for other currencies.
- **Competitor-only products:** use the exact competitor price — no charm snap. Shows "Needs cost".
- **Shop or launch COGS override:** overrides the 33.5% target.
- **BEROAS:** `net / (net − COGS)` with 2.9% + $0.30 processing.
- **Compare-at tiers** (assigned in batches of 50, proportional 40/20/20/20):
  - `deep` — ~49% off (compare = price / 0.51, rounded to next $5)
  - `mid` — 30% off (/ 0.7)
  - `light` — 10% off (/ 0.9)
  - `none` — no compare-at
  - Google Merchant Center rule: compare-at may never exceed 2× price.
- **Never** change price, compare-at, or COGS via any MCP tool or chat action.

---

## Title rules

- **Max 70 characters** (enforced by auto-finish; `title_length` in ready_check).
- No promo words (sale, discount, hot, new arrival, etc.).
- No emojis.
- No CJK characters.
- Title Case.

## SEO title rules

- **90–120 characters** (`seo_length` in ready_check).
- Product type noun must appear in the first 70 chars.
- No colour or size tokens.
- No repeated words (by stem).
- No keyword stuffing (> 3 product-type nouns, > 1 season word, etc.).
- No brand names (own or competitor).
- Other lint failures (unsupported claims, promo words, variant leakage) are **warnings** only.

## Variant rules

- Size option: no blank values (`variant_size_missing`).
- Colour option: every colour must have an image (`variant_image_missing`).
- Size order: XS → S → M → L → XL → 2XL → 3XL → 4XL → 5XL → 6XL → 7XL → 8XL.
- Shoe sizes:
  - US store → US sizes shown; EU originals kept in a metafield.
  - UK store → UK sizes shown; EU originals kept in a metafield.
- Never put WOMEN/MEN CLOTHING (not BOTTOMS) under the Pants taxonomy (aa-1-12-*) unless the title contains pants/trousers/jeans/leggings/joggers.

## Category rules

- `deriveProductType` must resolve to something other than MISC for WOMEN/MEN tagged products.
- Taxonomy GID recommended but not required; unresolved → `no_taxonomy` warning.
- Collections can only be assigned **after** a push (token-based matching).

---

## Size chart rules — never invent measurements

- If the supplier page has no size chart table or HTML, **leave it missing** (a `no_size_chart` warning appears; this is acceptable).
- Size chart OCR (from a supplier image) only runs when a real size-chart image exists.
  - If the image contains no table, the model must respond `NO_CHART`. That response (or any response with no `<table>`, < 2 body rows, or no digits) means: store nothing, raise `no_size_chart_apparel` warning.
  - Extracted sizes must overlap with the product's variant sizes; no overlap → chart is dropped with `size_chart_mismatch` warning.
- The AI copy model (Stage 1) may suggest `size_chart_cm`. That field is **ignored** — only supplier-scraped `payload.size_chart` or `payload.scraped.size_table` counts as a valid source.
- Shoes keep the static EU/US/UK conversion table (a conversion, not measurements — this is intentional).
- Descriptions must not contain a measurement table when no size chart exists.

---

## ready_check: what each result means

`readyCheck(db, jobId)` returns `{ ok, errors, warnings, checks }`.

**ok = true** when there are **zero errors**. Warnings are informational only.

### Errors (block Active push)

| Code | Meaning |
|------|---------|
| `job_missing_or_pushed` | Job not found, already pushed, or lane is not pushable. |
| `no_price` | Price is missing or ≤ 0. |
| `compare_at` | Compare-at missing (tier ≠ none), ≤ price, or > 2× price. |
| `margin_unknown` | No supplier cost — can't compute landed cost (competitor-only). |
| `margin_low` | Margin ≤ 0, or COGS % above the store's `ready_max_cogs_pct` (default 45%). |
| `variant_size_missing` | A Size option value is blank. |
| `variant_image_missing` | A colour variant has no image. |
| `chinese_text` | CJK characters in title, SEO, description, option names/values, or tags. |
| `no_category` | Product type is MISC for a WOMEN/MEN tagged product. |
| `pants_category` | Taxonomy is Pants subtree but title has no pants words, tagged CLOTHING not BOTTOMS. |
| `title_length` | Title > 70 chars or empty. |
| `seo_length` | SEO title < 90 or > 120 chars. |
| `weight_missing` | No weight (and not priced from a direct USD cost). |
| `too_few_images` | Fewer than 4 kept gallery photos (not counting size-chart images). |
| `open_doubts` | Open import doubts (including claude_flag questions). |
| `hard_flag` | A hard flag in flags_json (e.g. shoe_gender_unknown). |

### Warnings (don't block)

| Code | Meaning |
|------|---------|
| `no_1688_link` | No supplier/1688 link; cost cannot be verified. |
| `no_size_chart` | Apparel (non-shoe) with no size chart. |
| `no_taxonomy` | Taxonomy GID not resolved. |
| `soft_flags` | Soft pipeline flags (needs_cost, estimated_cogs, etc.). |
| `seo_length` | SEO title missing (empty). |
| `seo_lint` | SEO lint failures other than length. |
| `no_description` | No product description. |
| `description_length` | Description is N characters (GMC prefers 500-1000). |

---

## MCP guardrails

- **MCP_ALLOW_ACTIVE** (env, default **off**): Active pushes are disabled unless Tony sets this to `1`.
- **daily_active_cap** (per-store setting, default 20): Max Active pushes from MCP per Vancouver day. Set to 0 to disable Active pushes for a store.
- **daily_import_cap** (per-store setting, default 30): Shared across shelf imports, chat imports (`import_items`), and R48 clone imports.
- **ready_max_cogs_pct** (per-store setting, default 45%): COGS % above this blocks Active push.
- All MCP pushes and desk pushes are logged to `push_log` with `actor: 'mcp'` or `actor: 'user'`.
- Drafts only by default. Active only with explicit flags + clean ready_check.

---

## Filling the shelf with spy products (scheduled task)

Claude does the judging (gender, category, fit per store). The app only exposes data and enforces limits. Claude suggests; a person imports from the AI Picks page.

**Research flow (R98, cheap on tokens):** `list_stores_shelf_status` (all stores in one call) → per store `shelf_status` → `list_spy_candidates` (default `mode: mix`, compact) → judge fit for the store's categories → `add_to_shelf`.

**R107 — act like a buyer, not a scraper (seasonal, usage-aware):**

- Start with `list_stores_shelf_status`. Work only stores with `should_fill: true`. If none, **stop right away** — do not list candidates. `stop_reason`: `shelf_full`, `no_slots_today`, `not_reviewed_yet` (the person has not worked through the last batch), `refilled_recently` (filled under 3 days ago). A full or untouched shelf is never topped up; the person presses *Ask for more* or clears the shelf.
- Your adds count as a fill on the same 3-day clock as auto-fill, so one good batch per cycle is enough. Fill at most `spy_slots_available`; don't page past what you need.
- Seasonal first. `list_spy_candidates` already drops off-season products (`season: 'all'` turns that off) and ranks are the competitor's **current** best-seller / newest lists, not all-time. `sea` = `now` (in season), `ahead` (next season — list early), `all` (evergreen). Prefer `now` and `ahead`; a big summer seller is not a December pick.
- Best picks: on several competitor stores (`stores` ≥ 2), on a current best-seller list (`best`), or newly stocked by a competitor (`new`, `is_new`). Skip near-duplicates of what is already on the shelf or in the catalog.

1. `shelf_status { store }` — if `should_fill` is false or `spy_slots_available` is 0, stop. (`slots_available = min(limit - open, daily_new - added_today)`; `spy_slots_available` also holds back room for pending 1688 finds, which keep priority up to `finds_max`.) Also returns the store's suggestion `categories` (`womens_fashion`, `mens_fashion`, `home_kitchen`, `general` = all), `next_refill_at` and `candidates_by_category`.
2. `list_spy_candidates { store, mode?, limit?, offset?, since?, categories?, all_categories?, competitor_store_ids?, include_image?, compact?, include_junk? }` — competitor products not on the shelf, not dismissed, not imported, not hidden, not in the catalog. One per product family.
   - `mode: mix` (default) interleaves 2 best sellers : 1 newest : 1 feed item. A competitor without best-seller ranks shows up through its newest ranks; one with neither through feed order (first seen desc). `best` / `new` / `feed` list that source first. Each item has `src` = `best` | `new` | `feed`.
   - Compact items (default): `ref, title, price, cur, cat, dept, best, new, stores, src, sea, seen`. Add `include_image: true` only when you need to look at a photo (adds `img`, `url`).
   - Filtered to the store's categories (override with `categories`, or `all_categories: true`) and to real products — gift cards, shipping / shipping protection, insurance, warranties, tips, samples and test products are dropped (`include_junk: true` keeps them).
   - Default page 40, max 100. Page with `offset` and `total_remaining`.
3. Pick only refs that fit the store's profile and categories (e.g. no women's items on a men's store).
4. `add_to_shelf { store, refs[], dry_run?, allow_off_category? }` — max 50 refs per call. Partial success: `added[]`, `rejected[{ref, reason}]`, new `shelf_status`. Reasons: `shelf_full`, `daily_new_reached`, `reserved_for_finds`, `already_on_shelf`, `already_imported`, `dismissed`, `hidden`, `dismissed_or_in_catalog`, `category_mismatch` (outside the store's categories unless `allow_off_category: true`), `not_found`, `bad_ref`, `duplicate_in_call`. Safe to repeat. Rows are marked `source=spy`, `added_by=claude`. It never imports, publishes, or touches price / compare-at / COGS.
5. Off-profile picks already on a shelf: `hide_from_shelf { store, ids[] }` (reversible, frees the slot, not re-added by auto-fill) — `unhide_on_shelf` restores. Use `dismiss` only for "never show again".
6. `import_from_shelf` (only when a person asked) runs the same Import v2 path as Spy Competitors import: the job lands in Review with options, variant thumbnails and copy in the store language. It returns `results[{ id, job_id, error }]`. Draft only.

All of these calls are logged to `push_log` with `actor: 'mcp'` (modes `shelf_status`, `list_spy_candidates`, `add_to_shelf`, `hide_from_shelf`, `unhide_on_shelf`).

---

## Recommended chat workflow

1. **Discover** — `competitor_gap` (gaps vs competitors) or `get_shelf` (AI-picked candidates).
2. **Find more like a winner** — `find_similar` (seed from a best-seller ref: `spy:<id>`).
3. **Import** — `import_items` (spy: or find: refs, up to 25 at once). Products land in Review as drafts.
4. **Wait** — poll `list_drafts` until lane = review or ready (processing takes ~1–3 min).
5. **Inspect** — `get_draft` returns title, copy, images, and a ready check summary.
6. **Fix** — `edit_draft` to fix titles, variant names, photo order. Never prices.
7. **Flag** — `flag` to raise a question for Tony if something is unclear.
8. **Finish** — `finish_draft` to run auto-finish (clean variants, reorder photos, polish title).
9. **Check** — `ready_check` to see errors and warnings.
10. **Push as draft** — `push_to_shopify { job_id, active: false }`. Always safe.
11. **Push as Active** — `push_to_shopify { job_id, active: true }` only when `ready_check.ok === true` **and Tony has asked for it**. Requires `MCP_ALLOW_ACTIVE=1` and within `daily_active_cap`.

> `get_rules` is listed in the description of every new tool. Call it once at the start of a session for a full briefing.

---

## What you cannot do

- Change price, compare-at, COGS, or any pricing field — these are code-only.
- Publish to Shopify (Active push) without MCP_ALLOW_ACTIVE and a clean ready_check.
- Generate images (Kie) or copy (Vertex) via MCP — those run in the pipeline.
- Invent or estimate a size chart from variant names.
- Access secrets, tokens, or any `.env` values.
