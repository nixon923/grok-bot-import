# FIX_S9 — Settings credentials, variant thumbs, description photos

Repo: `grok-bot-import`. Base: `main` (`0a961a5`, S8 live). This brief lives on branch `s9`.
Do **not** merge or deploy. Do not launch further agents from this branch. Never print secrets, Shopify tokens, or `APP_SECRET`.

Test command (keys unset, must pass 100%):
`env -u KIE_API_KEY -u VERTEX_SERVICE_ACCOUNT_JSON -u SHOPIFY_API_KEY_ADLER_HOUSE -u SHOPIFY_API_SECRET_ADLER_HOUSE -u GEMINI_API_KEY -u GOOGLE_API_KEY npm test`

Also `npm run build`. No paid AI, no Kie spend, no Shopify product creates.

Diagnosed in code on `main` `0a961a5`, and against the S8 1688 offer `838990749713` (https://detail.1688.com/offer/838990749713.html). Locked importer rules stay: `LISTING_ALL_IN_ONE` / `SEO_TITLE_SIMPLE` byte-identical, 6.858 CNY/USD, 33–34% COGS, charm prices, DRAFT only, vendor = store name, `BOTTOMS` plural, GMC Adler House only.

---

## Root causes

### A1. Settings: Shopify client id/secret appear not to save
The store panel has **two saves**.

- The obvious button is **“Save Adler House”** (`SettingsPage.saveStore` → `PUT /api/stores/:slug`). That body is name, market, domain, pricing — **it never sends `shopify_client_id` or `shopify_client_secret`**. After a successful save the page shows “Adler House saved.” and reloads, wiping the password fields. The push path (`shopifyAuth.js` / `shopify.js`) reads only the decrypted DB fields, so the same “Shopify credentials missing for adler-house…” error comes back.
- The client id/secret inputs live in nested `StoreSheet`, which PATCHes `/api/stores/:slug/settings` only from the quieter **“Save sheet”** button. That store sheet is *inside* the outer `<form>` (invalid HTML). A user who pastes `SHOPIFY_API_KEY` / `SHOPIFY_API_SECRET` and clicks the main Save never persists them.
- The settings API *can* encrypt with `encryptAppSecret` (`APP_SECRET`) and return only `shopify_client_id_set` / `shopify_client_secret_set` flags (values must never be shown again). If “Save sheet” is used and `APP_SECRET` is unset, `encryptAppSecret` throws `Set APP_SECRET before saving Shopify app credentials.` — surface that clearly; do not log secrets.

Fix: one store Save (or have the main Save include the credential fields). Stop nesting forms. Persist encrypted, show “Set” / connected without displaying values, leave blank to keep the saved secret, and keep the push path on the decrypted store record (not env-only `SHOPIFY_API_KEY_ADLER_HOUSE`).

### A2. Only one variant thumbnail is the generated image
S8 already generates one image per **cleaned** supplier colour (`supplierColourOptions` uses `_cleanedColours`, e.g. Black + Brown). `applyGeneratedVariantThumbs` in `server/importv2/pipeline.js` then does a **strict string match** of `generated_images[].colour` to `shopifyOptions` Color `v.name || v.value`.

On offer `838990749713` the options are still **Black** and **Coffee**, while generated colour is **Brown** (`Coffee → Brown`). Black matches and gets the new thumb; Coffee does not, so it keeps the supplier SKU photo. `pipeline.variantImages` is keyed by cleaned names; `shopifyPush.js` `parseVariants` links media from `v.imageUrl` on the raw option. Media attach must stay **sequential per store**.

Fix: match via `_colourRenames` and case-insensitive compare (Coffee finds Brown). Set `imageUrl` on the option and `variantImages` under both the raw and cleaned keys. Every supplier colour variant gets its own generated thumb when that colour’s image exists. Tests for this jacket’s Black/Coffee + Brown rename.

### A3. Description images still missing; raw supplier shots still auto-kept (harder)
Two layers:

1. **Extract** (`extension-brandr/1688-extract.js`): already reads `#desc-lazyload-container`, `data-src` / `data-original`, and an offer detail URL, cap `MAX_DESC_URLS = 80`. But `TARGET_DESC_URLS = 10` is used as a “enough already” signal, scroll/lazy wait is short (`DESC_SCROLL_MAX_MS = 5000`), and `isDescriptionImage` / `isUrlBlocked` can drop valid desc URLs. Re-test on offer `838990749713`. Pull every description image into `payload.descriptionImages` (lazy, srcset, iframe/detail HTML, walk). Do not stop because 10 were found.
2. **Pipeline + tray** (S8 residual): on job `ij_a34244910054` the plugin did extract 24 description URLs, then eight vision-omitted ids vanished from gallery *and* tray, and size-chart `img_8` was stored without a URL. S8 A2 was meant to keep every downloaded candidate in gallery, tray, or a size-chart list with a URL — verify that landed, and close any remaining hole. The amateur filter is still too weak: the extra-colour Orange `product_clean` (quality 4) and other “realistic” / store / phone / hanger / mannequin shots auto-kept. Default them to the tray; Tony can add them back. Do not auto-keep a detected colour that is not a supplier variant.

If the offer HTML can be read without paid AI, list found vs missed description image URLs in the PR/commit message (not in logs with cookies).

---

## PART A1 + A2 — cheap Cloud Agent (composer-2.5)

Branch: **`s9-fix` from `origin/s9`**. Commit and push `s9-fix`. **Do not merge or deploy.** Do not restyle Review. Do not take A3. Do not print secrets.

- **A1.** Fix Settings so the main store Save persists Shopify Dev Dashboard client id and secret (encrypted). One form, no nested form trap. Blank field = keep existing. UI shows only “Set” / connected. Tests: PATCH/PUT saves encrypted and returns `*_set: true` without echoing values; a second save with blank fields keeps them; push/auth sees the saved pair (or a static Admin API token if that is what was saved). If `APP_SECRET` is missing, return a clear error, do not silently no-op.
- **A2.** Colour-aware thumb mapping + sequential per-store media link as above. Tests: Coffee/Brown rename assigns both variants; unmatched colour keeps the supplier thumb.

---

## PART A3 — stronger model (branch `s9-img` from `origin/s9`, not from `s9-fix`)

Independent of A1/A2. Commit and push `s9-img`. **Do not merge or deploy.** No Kie spend, no paid AI, no product creates.

- Widen 1688 description extract (plugin + any server collect) so every desc image on offer `838990749713` is in `descriptionImages`, then gallery or tray.
- Guarantee no downloaded candidate is silently dropped (tray or size-chart list must keep a URL).
- Tighten `isAmateurSupplierShot` (and vision types if needed) so raw/realistic/store/phone/hanger/mannequin and non-variant colours default to the tray.
- If you bump the plugin, manifest to **1.7.4** and update the version test.
- Tests: extract/collect fixtures for lazy `data-src` and detail-HTML images; a 31+ candidate fixture never loses ids; amateur/non-variant colour is not auto-kept; no live Kie/Vertex/Shopify calls.

---

## Out of scope
Prompt rewrites, Spy FX, `railway.toml` migration (due 1 Dec 2026), merging, deploy, paid AI.
