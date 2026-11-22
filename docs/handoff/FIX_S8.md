# FIX_S8 — Real-variant gen, missing photos, calm cost/variant UI, size-chart repick, feed-to-store

Repo: `grok-bot-import`. Base: `main` (`74d4519`, S7 live). This brief lives on branch `s8`.
Do **not** edit `Product-Import-Employee-v2` except as **read-only** reference for the cost panel.
Do **not** merge or deploy. Do not launch further agents from this branch.

Test command (keys unset, must pass 100%):
`env -u KIE_API_KEY -u VERTEX_SERVICE_ACCOUNT_JSON -u SHOPIFY_API_KEY_ADLER_HOUSE -u SHOPIFY_API_SECRET_ADLER_HOUSE -u GEMINI_API_KEY -u GOOGLE_API_KEY npm test`

Diagnosed read-only on prod job `ij_a34244910054` (1688 offer `838990749713`, Adler House, plugin, lane `ready`). Title: *Brenna Icon Faux Leather Bomber Jacket*. Same offer as the S7 jacket, re-imported after S7. No Shopify writes, no paid AI.

## Locked rules (do not break)
- `LISTING_ALL_IN_ONE` / `SEO_TITLE_SIMPLE` stay byte-identical.
- Pricing: `6.858` CNY/USD, 33–34% COGS, charm prices, `quoteFromCogsV2` + `landedFromSupplier`. DRAFT only. Vendor = store name. Fixed product types (`BOTTOMS` plural). GMC = Adler House only.
- Never print secrets. Never force-push.

## Design goal
500+ reviews/day, ~95% already done. Less is more. Apple-level calm. Pipeline prepares; the human confirms price, a photo, or a size chart.

**Part B is independent of Part A.** Claude branches **`s8-ui` from `origin/s8`** (this brief), **not** from `s8-fix` or `main`. Code against the API shapes in this file. If a field is missing on a current job, fall back to today's product-level numbers. Part A implements the same shapes on `s8-fix`.

---

## Root causes (verified on `ij_a34244910054`)

1. **Three generated images, only two colour variants; thumbs are supplier shots.**
   Supplier options are Color = Black, Coffee (cleaned to Brown) — 8 SKUs. Stage 1 invented a third variant `{ color: "Orange", size: "One Size" }` because a description photo shows an orange jacket that is not a SKU. `generateV2Images` → `uniqueColours(stage1.variants, …)` prefers Stage 1 over `shopifyOptions` / `_cleanedColours`, so Kie ran three times. `generated_images` is `[{url, type:'generated'}]` with **no colour**. `pipeline.variantImages` is mapped only from cropped supplier shots (`Black→img_20`, `Brown→img_16`) and never updated to the generated files, so colour thumbs stay on the supplier photo.

2. **Nine of 24 description images never appear in gallery or tray; candid shots still auto-keep.**
   Plugin extracted 24 description URLs and `collectCandidates` did collect them (31 unique candidates downloaded). Eight of those (`img_11`, `img_13`, `img_24`–`img_29`) then vanished: `runVisionTriage` keeps only results the model returns with a valid `i`, so omitted or invalid rows are not kept, not dropped, and never enter `supplier_tray`. A ninth (`img_8`) was correctly pulled as a size chart, but the pipeline report stores `sizeCharts: [{ id }]` with **no URL**, so it cannot be shown or re-picked. Vision is also capped at 30 thumbnails (`MAX_VISION_IMAGES`); leftovers are not added to the tray. Amateur filter only trips on explicit `mannequin` / `hanger_shot` / `phone_shot` (or messy/grey bg). The extra-colour Orange shot (`img_15`) was tagged `product_clean` quality 4 and stayed in the auto gallery.

Also confirmed: all SKUs on this job are ¥76 / 670 g (no split needed). `sizeChartCandidates` already has two URLs; Stage 1 picked one and `size_chart_missing` is still `true`. Settings: `generate: true`, `aspect: auto`.

---

## API shapes (Part A implements, Part B codes against)

### Cost (already mostly exists)
- Read: `computeReviewEconomics` fields already on the Review payload path: `price`, `weightG`, `costCny`, `cogsUsd` (landed), `cogsPct`, `margin`, `beroas`, `breakdown` `{ productCny, domesticCny, freightCny, platformCny, totalRmb }`.
- Write (existing): `PATCH /api/v2/items/:id` with `{ price }`, `{ weight_g }`, `{ cost_cny }`. Editing weight or cost re-quotes via `landedFromSupplier` + `quoteFromCogsV2` (charm, 33–34% COGS). Editing sale price must recalc COGS% / margin / BEROAS without breaking the locked formula.
- Colour bands for Part B (compute client-side from those numbers):
  - **COGS%:** green `30–34`, amber `27–29.9` or `34.1–37`, red otherwise (or null).
  - **Margin $:** green if COGS% is green, amber if amber, red if red.
  - **BEROAS:** green `≤ 2.0`, amber `2.0–3.0`, red `> 3` or null.

### Variant pricing
Persist on the job as `payload.variant_pricing`:

```json
{
  "mode": "single",
  "currency": "USD",
  "groups": [
    {
      "id": "all",
      "label": null,
      "sku_ids": ["5768257086230"],
      "titles": ["Black / M", "Black / L"],
      "cost_cny": 76,
      "weight_g": 670,
      "price": 79.99,
      "compare_at": 90,
      "cogsPct": 32,
      "margin": 51.78,
      "beroas": 1.49
    }
  ]
}
```

- `mode: "single"` — one group, same price for every variant (default; fleece +¥4 stays here).
- `mode: "grouped"` — two or more groups only when a split is **material**: the charm sale prices would differ by **≥ $3**, or forcing one price would push a group's COGS% **outside 30–37%**.
- Read: if `payload.variant_pricing` is missing, Part B shows only the product-level calculator (today's behaviour).
- Write: `PATCH /api/v2/items/:id` with `{ variant_group: { id, price?, weight_g?, cost_cny?, compare_at? } }`. Server requotes that group, writes back `variant_pricing`, and if `mode === "single"` also updates `copy.price` / `payload.weight_g`. Product-level `{ price, weight_g, cost_cny }` still updates the default/`all` group.

### Size chart
- Read: `payload.size_chart_image_url` (or `sizeChartImageUrl`), `payload.ai_size_chart_html`, and `payload.sizeChartCandidates` as an array of `{ id?, url }` (Part A must include pipeline size-chart images **with URLs**, plus existing candidates). Part B may also offer tray/gallery thumbs as pick sources.
- Write: `POST /api/v2/jobs/:id/size-chart`
  - `{ "action": "select", "imageUrl": "https://..." }` — set the chart image and regenerate HTML.
  - `{ "action": "paste", "imageDataUrl": "data:image/..." }` — store the pasted image, set it, regenerate.
  - `{ "action": "paste", "html": "<table>..." }` — set `ai_size_chart_html` directly (no model call if HTML is provided).
  - `{ "action": "upload" }` — `multipart/form-data` field `file` (image); same as paste image.
  - `{ "action": "regenerate" }` — regenerate HTML from the current `size_chart_image_url`.
- Response: `{ ok: true, size_chart_image_url, ai_size_chart_html, sizeChartCandidates }`. On error: `{ error: "..." }` with 4xx.

---

## PART A — cheap Cloud Agent (composer-2.5)

Branch: **`s8-fix` from `origin/s8`**. Commit and push `s8-fix`. **Do not merge or deploy.** Do not restyle Review (Part B). You may add APIs, payload fields, and tests that match the shapes above. Do not change locked prompts or the 6.858 / 33–34% formula.

### A1. Generate only real variant colours; auto-set thumbs
- `uniqueColours` / `generateV2Images` must use supplier colour options (`_cleanedColours` or Color values from `shopifyOptions` / `variantCombinations`), **not** Stage 1 invented colours. This job → exactly **2** generations (Black, Brown), never Orange.
- Persist `{ url, type: 'generated', colour }` on each `generated_images` entry (cleaned English name).
- After generation, set `pipeline.variantImages[colour]` (and any Review/push thumb map) to that generated image. If generation fails for a colour, keep the supplier thumb.
- Tests: Stage 1 with an extra Orange + two supplier colours → two gen tasks; thumbs map to generated URLs when present.

### A2. Every collected photo stays visible; tighten amateur default
- Any candidate that was downloaded must end in **gallery, tray, or size-chart list with a URL**. Vision omissions, failed `validateVisionResult`, and images past `MAX_VISION_IMAGES` go to the tray (`dropped:vision_omitted` / `dropped:vision_uncalled`), never disappear. Prefer a second vision batch over dropping; if you keep the 30 cap, leftovers still go to the tray.
- Write `url` (and `id`) on `image_pipeline.sizeCharts` and merge those URLs into `payload.sizeChartCandidates`.
- Tighten `isAmateurSupplierShot`: treat realistic / store / phone / messy-room / low-end lifestyle and hanger/mannequin shots as amateur (tray, not auto gallery). Photos whose detected colour is not a supplier variant also default to the tray. Tony can add them back.
- Tests: a fixture of 31+ candidates never silently loses ids; a size-chart result has a url; an Orange-only product_clean is not auto-kept when options are Black/Brown; a mannequin/realistic fixture goes to the tray.

### A3. Variant price groups
- Build `payload.variant_pricing` from `variantCombinations` (price CNY + weight g per SKU) using the material-split rule above. This jacket stays `mode: "single"`.
- Implement `PATCH` `variant_group` as specified. Requote with locked landed/charm math. Tests: single mode for ±¥4; grouped mode when prices would differ by ≥ $3; PATCH updates one group.

### A4. Size-chart API
- Implement `POST /api/v2/jobs/:id/size-chart` exactly as specified. Reuse the existing size-chart-from-image path. Do not call paid AI in tests (mock the generator). Tests: select / paste html / regenerate shapes.

### A5. Own-feed → other store (no Part B UI required)
- Add a way to copy an existing **own-store** Spy/feed product into another store as a new v2 job: fresh title + description via the existing Spy fresh-copy prompts, convert currency and sizing to the destination, **DRAFT only**, never Active. Keep it a small API (e.g. `POST /api/v2/feed/clone` with `{ source_store, source_product_id, dest_store }`). Do not build a new app section unless a tiny hook already exists. Tests: currency/sizing conversion + spy prompt path is used; status stays draft.

---

## PART B — Claude (Review UI only)

**Branch from `origin/s8`, not from `main` or `s8-fix`.** After fetch: `git fetch && git checkout -b s8-ui origin/s8`. Read this file. Complete **only Part B**. Commit and push `s8-ui`. **Do not merge or deploy.** Do not change locked prompts, pricing math, image pipeline, or Shopify push.

Goal: a calmer Review cost + variant + size-chart surface. Less is more. Keep the product-page layout and keyboard shortcuts.

### B1. Cost panel
Replace the current breakdown-heavy calculator with a tight block in the spirit of the old Product-Import app (read-only): **editable Selling Price** and **editable Weight (g)**. Show **Margin**, **COGS%**, and **BEROAS** clearly, colour-coded with the bands above. Hide product / domestic / freight / platform / landed / supplier CNY behind a small **info** icon (tooltip or a one-line popover). Use existing PATCH fields. Do not add a spreadsheet.

### B2. Variant pricing table
When `payload.variant_pricing.mode === "grouped"` (or more than one group), show a compact Shopify-style table: group label, price, compare-at, weight, cost (CNY), COGS%, with inline edit and a simple bulk-apply (e.g. set price/weight on selected rows). Hook `PATCH variant_group`. When `mode === "single"` or the field is missing, do **not** add a busy table — the B1 panel is enough (optional: a quiet “All variants” hint).

### B3. Size-chart repick
On the size-chart block: let Tony pick a different supplier image (from `sizeChartCandidates`, and tray thumbs if useful), paste an image or a table, or upload a file, then regenerate via `POST /api/v2/jobs/:id/size-chart`. Show the current preview. Keep it one quiet control, not a new page.

Do not add tours, settings, or a feed-clone UI (that is Part A).

---

## Out of scope
Spy live FX, Spy bulk tag chips, image-first keywords, `railway.toml` migration (due 1 Dec 2026), Adler House Shopify keys, any Shopify write, any paid AI call, listing/SEO prompt rewrites.
