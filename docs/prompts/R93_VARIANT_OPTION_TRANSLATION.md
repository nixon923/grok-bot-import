# R93 — Bidirectional Variant Label & Option Value Translation (Any Store Language ↔ Destination Store Language)

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r93-variant-option-translation`.
- Push only that branch: `git push -u github r93-variant-option-translation`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens, API keys, OAuth tokens, or passwords. Never touch deploy config, Dockerfile, Railway, or env settings.
- No real Shopify, Kie, Vertex, or Gemini network calls in tests — inject fakes/mocks only.
- Additive DB changes only (no DB schema changes should even be needed for this task).
- **Size chart rule (do not break):** Keep AI-generated size charts simple, exactly as generated; never drop or remove size rows or variants from them.
- **AI images & crop rule (do not break):** Never drop, replace, or break AI-generated images or colour-to-image variant linking when translating colour names.
- Surgical, clean code. Run `TZ=UTC npm test` and `npm run build`, verify green (ignoring only the known disconnected-Shopify / env-token tests if present), push, and stop with "pushed".

---

## Goal & verified gaps on `main`
Importing or cloning products from a store in one language (e.g. German `de`, French `fr`, Dutch `nl`, Spanish `es`, Italian `it`, Chinese 1688) into a destination store in another language (e.g. US `en`, UK `en-GB`, German `de`, French `fr`, etc.) — **in either direction** — must translate BOTH **variant option labels** (e.g. `Farbe` ↔ `Color`/`Colour` ↔ `Couleur`, `Größe` ↔ `Size`/`SIZE (US)`/`SIZE (UK)` ↔ `Taille`, `Länge` ↔ `Length`, `Stil` ↔ `Style`) AND **variant option values** (e.g. `Schwarz` ↔ `Black`, `Dunkelbraun` ↔ `Dark Brown`, `Einheitsgröße` ↔ `One Size`, `Kurz`/`Lang` ↔ `Short`/`Long`), while preserving universal size codes (`XS`, `S`, `M`, `L`, `XL`, `2XL`, `38`, `US 8`, `W32 L30`, etc.) and keeping colour-to-image linking and size-option detection 100% intact.

Verified bugs found in audit (verify exact line numbers after pulling `main`):
1. **`shopifyPush.js` never loads store `language` from `store_rules`:** Both `fixAndVerify` (`server/importv2/shopifyPush.js:1425`) and `pushJobToShopify` (`:1710`) run `SELECT color_option_label, size_option_label ... FROM store_rules` WITHOUT `language`, then set `_lang: storeRules.language || 'en'`. So `_lang` is ALWAYS `'en'`, even on German/non-English stores!
2. **Scattered English/CJK-only option-name regexes break non-English options everywhere:** ~15 files check `/color|colour|颜色/i` and `/size|尺码|尺寸/i`, missing `Farbe`, `Größe`, `Couleur`, `Taille`, `Kleur`, `Maat`, `Colore`, `Taglia`, `Talla`, etc. When a product has `Farbe`/`Größe`, `shopifyPush.js:446-447` gets `colorIdx = -1, sizeIdx = -1` and collapses all variants to `Default`, `colourMatch.js` drops all swatches, `imagePipeline2.js` finds 0 colours, `readyCheck.js` skips checks, and `src/importv2/ImportsPage.jsx:1932` renders no variant chips.
3. **`locale.js` `translateVariant` is one-way and incomplete:** `server/importv2/locale.js:294` only supports CN→EN, EN→EN, and a small EN→DE map (32 colours, 2 size labels, strict `lang === 'de'` check that fails on `'de-DE'`). No DE→EN, no FR/NL/ES/IT in either direction, no compound non-EN colours (`Dunkelbraun`, `Hellblau`, `Bleu Marine`), no non-Color/non-Size option label translation, and no AI fallback for uncommon values.
4. **`variantCleanup.js` only translates CJK and corrupts non-ASCII Title Case:** `server/importv2/variantCleanup.js:114` only calls `translateVariant` when `HAS_CJK_RE.test(name)`, skipping DE/FR/EN→target translation. Its `titleCase` (`:139`, and `locale.js:176`) uses `/\b\w/g`, which mangles Unicode words (`grün` → `GrüN`). Its `COLOUR_ALIASES` and `Fleece-Lined` suffix are English-only.
5. **Size values are never translated on push, and shoe `sizeLabel` overwrites non-EN stores:** `shopifyPush.js:478` leaves `rawSize` untranslated (`One Size` stays English on DE; `Einheitsgröße` stays German on US/UK). `shopifyPush.js:581` unconditionally overwrites `sizeLabel` to `'Size (UK)'` or `'Size (US)'` for shoe listings even on DE/non-EN stores.
6. **Hardcoded `'en'` in `listingText.js` and image pipeline:** `server/importv2/listingText.js:71,76` hardcodes `'en'`. `imagePipeline2.js` / `imageVision.js` tag gallery images in English, while `sharedGallery.js` and `colourMatch.js` do not bridge canonical English ↔ target-language colour names across stores.
7. **Extra/3rd options (e.g. `Style`/`Stil`, `Length`/`Länge`, `Material`/`Matière`) are dropped:** `server/intake/normalize.js:175-214`, `server/spy/v2Import.js:14-39`, and `server/importv2/shopifyPush.js:446-520,726-815` only handle Color and Size and drop any 3rd option.
8. **Cross-store cloning copies source-language options verbatim:** `server/importv2/feedClone.js` and `server/importv2/feedCloneBatch.js` copy `shopifyOptions` and `variantCombinations` from source store to destination store without translating option labels or values to the destination store's language.

---

## Implementation Plan

### 1. Shared language & option-axis helpers in `server/importv2/locale.js`
1. **`normalizeLang(code)`**:
   - Accepts `'en'`, `'en-US'`, `'en-GB'`, `'en_GB'`, `'de'`, `'de-DE'`, `'fr'`, `'fr-FR'`, `'nl'`, `'nl-NL'`, `'es'`, `'es-ES'`, `'it'`, `'it-IT'`, etc.
   - Returns `'en-GB'` for British English (`/^en[-_]gb$/i`), otherwise the 2-letter lowercase base (`'en'`, `'de'`, `'fr'`, `'nl'`, `'es'`, `'it'`, etc.), defaulting to `'en'`.
2. **`titleCaseUnicode(s)`**:
   - Unicode-safe title casing that never capitalizes after umlauts/accents (e.g. `grün` → `Grün`, `größe` → `Größe`, `dunkelbraun` → `Dunkelbraun`, `bleu marine` → `Bleu Marine`, `fleece-lined` → `Fleece-Lined`).
   - Use `String(s || '').replace(/(^|[\s\-/()])(\p{L})/gu, (m, sep, ch) => sep + ch.toUpperCase())` (lowercasing interior letters only when input is all-lower or all-upper, preserving mixed-case acronyms like `US`, `UK`, `EU`, `XL`).
   - Replace ASCII `/\b\w/g` in `locale.js` and `variantCleanup.js`.
3. **`isColorOptionName(name)` & `isSizeOptionName(name)`**:
   - `isColorOptionName(name)`: matches `color`, `colour`, `shade`, `tone`, `wash`, `farbe`, `farbton`, `couleur`, `coloris`, `kleur`, `colore`, `cor`, `färg`, `farve`, `kolor`, `颜色`, `色彩` (case-insensitive, safe against false positives).
   - `isSizeOptionName(name)`: matches `size`, `größe`, `groesse`, `grosse`, `taille`, `pointure`, `talla`, `taglia`, `maat`, `tamanho`, `storlek`, `størrelse`, `rozmiar`, `尺码`, `尺寸`, `码号` (case-insensitive).
4. **`isUniversalSizeToken(value)`**:
   - Returns `true` for universal size tokens that must NOT be translated:
     - Letter sizes: `XXS`, `XS`, `S`, `M`, `L`, `XL`, `XXL`, `XXXL`, `2XL`–`8XL`, `OS`, `S/M`, `M/L`, `XS/S`, `L/XL`, `XL/XXL`
     - Numeric & shoe/waist sizes: `35`, `38.5`, `40`, `EU 38`, `US 8.5`, `UK 6`, `CN 40`, `W32`, `W32 L30`, `32/30`, `36-38`, `120cm`, `2-3Y`
   - Returns `false` for localized size words like `One Size`, `Free Size`, `Einheitsgröße`, `Taille unique`, `Talla única`, `Taglia unica`, `Één maat`, `Short`, `Regular`, `Long`, `Kurz`, `Normal`, `Lang`, `Small`, `Medium`, `Large`, `Klein`, `Mittel`, `Groß`.
5. **`translateOptionLabel(label, targetLang = 'en', storeRules = null)`**:
   - If `isColorOptionName(label)`: return `storeRules?.color_option_label` if non-empty, else localized default (`en`: `'Color'`, `en-GB`: `'Colour'`, `de`: `'Farbe'`, `fr`: `'Couleur'`, `nl`: `'Kleur'`, `es`: `'Color'`, `it`: `'Colore'`).
   - If `isSizeOptionName(label)`: return `storeRules?.size_option_label` if non-empty, else localized default (`en`/`en-GB`: `'Size'`, `de`: `'Größe'`, `fr`: `'Taille'`, `nl`: `'Maat'`, `es`: `'Talla'`, `it`: `'Taglia'`).
   - Otherwise, bidirectional dictionary for common option labels (Style/Stil/Stijl/Estilo/Stile, Length/Länge/Longueur/Lengte/Longitud/Lunghezza, Material/Matière/Materiaal/Materiale, Pattern/Muster/Motif/Patroon/Estampado/Fantasia, Fit/Passform/Coupe/Pasvorm/Ajuste/Vestibilità, Width/Weite/Largeur/Breedte/Ancho/Larghezza, Model/Modell/Modèle/Modelo/Modello, Type/Typ/Tipo, Quantity/Menge/Quantité/Aantal/Cantidad/Quantità, Pack/Set).
   - If unknown, return trimmed original (to be picked up by optional AI fallback in Step 3).
6. **Bidirectional `translateVariant(name, lang = 'en', learnedAliases = [])` & `canonicalEnVariant(name)`**:
   - Build a clean canonical-English pivot dictionary covering **EN (`en` + `en-GB` Grey/Gray)**, **DE**, **FR**, **NL**, **ES**, **IT**, and **CN** (`CN_COLOUR`):
     - Full apparel/footwear/bag colour palette (~50+ colours including Dark/Light variants: Black/Schwarz/Noir/Zwart/Negro/Nero, White/Weiß/Weiss/Blanc/Wit/Blanco/Bianco, Brown/Braun/Marron/Bruin/Marrón/Marrone, Dark Brown/Dunkelbraun/Marron foncé/Donkerbruin/Marrón oscuro/Marrone scuro, Light Brown/Hellbraun/Marron clair, Red/Rot/Rouge/Rood/Rojo/Rosso, Blue/Blau/Bleu/Blauw/Azul/Blu, Navy/Marineblau/Bleu marine/Marineblauw/Azul marino/Blu navy, Sky Blue/Hellblau/Bleu ciel/Lichtblauw, Royal Blue/Königsblau/Bleu roi, Green/Grün/Vert/Groen/Verde, Dark Green/Dunkelgrün/Vert foncé/Donkergroen, Forest/Waldgrün/Vert sapin, Sage/Salbei/Vert sauge, Olive/Oliv, Grey/Gray/Grau/Gris/Grijs/Grigio, Charcoal/Anthrazit/Gris anthracite, Light Grey/Hellgrau/Gris clair/Lichtgrijs, Beige, Cream/Creme/Crème/Crème, Ivory/Elfenbein/Ivoire/Ivoor/Marfil/Avorio, Camel/Kamel, Khaki/Kaki, Caramel/Karamell, Coffee/Kaffee/Café, Espresso, Tan/Hellbraun, Pink/Rosa/Rose/Roze, Blush/Puderrosa/Rose poudré, Burgundy/Burgund/Bordeaux/Bourgogne, Wine/Weinrot, Purple/Lila/Violet/Paars/Morado/Viola, Yellow/Gelb/Jaune/Geel/Amarillo/Giallo, Orange/Oranje/Naranja/Arancione, Silver/Silber/Argent/Zilver/Plata/Argento, Gold/Or/Goud/Oro/Dorado, Champagne/Champagner, Teal/Petrol/Bleu pétrole, Coral/Koralle/Corail, Mint/Menthe, Mauve, Apricot/Aprikose/Abricot, Nude, Multicolor/Mehrfarbig/Multicolore/Meerkleurig, Clear/Transparent).
     - Localized size/fit/length values: One Size / Free Size ↔ Einheitsgröße ↔ Taille unique ↔ Één maat ↔ Talla única ↔ Taglia unica; Short/Regular/Long/Petite/Tall ↔ Kurz/Normal/Lang/Kurzgröße/Langgröße ↔ Court/Standard/Long ↔ Kort/Normaal/Lang ↔ Corto/Normal/Largo ↔ Corto/Normale/Lungo; Small/Medium/Large ↔ Klein/Mittel/Groß ↔ Petit/Moyen/Grand.
     - Modifiers: Light/Hell/Clair/Licht, Dark/Dunkel/Foncé/Donker, Matte/Matt/Mat, Glossy/Glänzend/Brillant, Fleece-Lined/Gefüttert/Doublé polaire, Lined/Gefüttert/Doublé, Padded/Wattiert/Matelassé, Quilted/Gesteppt/Matelassé, Washed/Verwaschen/Délavé, Heather/Meliert/Chiné, Striped/Gestreift/Rayé, Plaid/Kariert/À carreaux, Floral/Geblümt/Fleuri.
   - Preserve `learnedAliases` first (exact case-insensitive match wins).
   - Preserve `isUniversalSizeToken(trimmed)` untouched.
   - Handle parenthetical modifiers (e.g. `Schwarz (Gefüttert)` → `Black (Fleece-Lined)` on `en`, `Black (Fleece-Lined)` → `Schwarz (Gefüttert)` on `de`) and fused German compounds (`dunkel`/`hell` + colour root like `dunkelblau` → `Navy`/`Dark Blue`, `hellbraun` → `Light Brown`, `dunkelrot` → `Burgundy`/`Dark Red`, `dunkelgrau` → `Charcoal`/`Dark Grey`).
   - Respect `en-GB` vs `en` spelling (`Grey` vs `Gray` — keep existing `Grey`/`Light Grey` convention where existing tests expect it; check existing `locale` tests first and do not break existing golden assertions!).
   - Export `canonicalEnVariant(name)` (translates any source-language variant value to canonical lowercase English for cross-language colour-image matching).
   - Export `translatePayloadOptions(payload, { lang, storeRules, learnedAliases, aiTranslations })`:
     - Translates every `opt.name` in `payload.shopifyOptions` via `translateOptionLabel` (or `aiTranslations.labels[opt.name]`).
     - Translates every option value in `opt.values` AND the corresponding index in `payload.variantCombinations[].optionValues` (rebuilding `combo.label = optionValues.join(' / ')`).
     - For the colour option, records every `raw -> translated` rename in `payload._colourRenames` (preserving existing entries) and updates `payload._cleanedColours` so `colourMatch.js` and `shopifyPush.js` always resolve variant thumbnails!
     - Returns `{ changed, unresolvedLabels, unresolvedValues }` where `unresolvedLabels` / `unresolvedValues` list any non-universal strings that did not match the dictionary (for optional AI fallback).

### 2. Replace scattered option-name regexes with `isColorOptionName` / `isSizeOptionName`
Update all of these to import and use `isColorOptionName` / `isSizeOptionName` from `./locale.js` (or `../importv2/locale.js`):
- `server/importv2/pipeline.js` (`:78, 184, 200, 873, 1126`)
- `server/importv2/shopifyPush.js` (`:322, 446, 447`)
- `server/importv2/colourMatch.js` (`:90, 114, 139, 192`) — also update `colourAliases()` to include `canonicalEnVariant(name)` so an image tagged `"Black"` matches `"Schwarz"` and vice versa!
- `server/importv2/variantEdit.js` (`:17, 20`)
- `server/importv2/selectedVariants.js` (`:7`)
- `server/importv2/readyCheck.js` (`:63, 73, 164`)
- `server/importv2/sharedGallery.js` (`:135, 136, 218, 281`) — match source↔dest colours via `canonicalEnVariant()` + `_colourRenames` so cross-language gallery sharing links every colour swatch!
- `server/importv2/imageGen.js` (`:131`)
- `server/importv2/imagePipeline2.js` (`:124, 153`)
- `server/importv2/routes.js` (`:96`)
- `server/importv2/sizeChart.js` (`:175`)
- `server/importv2/shoeSizes.js` (`:65, 237`)
- `server/spy/shoeNormalize.js` (`:103`)
- `server/intake/normalize.js` (`:175, 176`) — use `isColorOptionName` / `isSizeOptionName`, AND preserve any 3rd/extra option in `v.options` (under its original option name) instead of discarding it!
- `server/spy/v2Import.js` (`shopifyOptionsFromScraped`, `:14-39`) — preserve any extra options from `scraped.variants[].options` beyond `Color` and `Size` (and use `isColorOptionName` / `isSizeOptionName`).
- `src/importv2/ImportsPage.jsx` (`:1931-1933`) — expand `optionNames()` regexes to match `Farbe`/`Couleur`/`Kleur`/`Colore`/`Cor`/`Färg` and `Größe`/`Taille`/`Maat`/`Talla`/`Taglia`/`Pointure`.

### 3. Optional lightweight AI fallback for non-dictionary option labels/values
In `server/importv2/copyV2.js` (export `translateUnresolvedOptions({ labels, values, targetLang, vertex, geminiPool })`):
- Called from `pipeline.js` ONLY when `hasRealKeys` is true AND `translatePayloadOptions` returned non-empty `unresolvedLabels` or `unresolvedValues` that look potentially foreign or untranslated (skip pure ASCII English words when `targetLang` is `'en'`/`'en-GB'` unless they contain non-English characters/tokens — or pass a tiny batch to Gemini Flash-Lite with a strict JSON prompt: *"Translate these Shopify product option labels and values into ${languageName(targetLang)}. Keep any text already natural in ${languageName(targetLang)} unchanged. Keep size codes (S, M, L, XL, 38, US 8) unchanged. Return ONLY JSON: { \"labels\": { ... }, \"values\": { ... } }."*).
- Single call per job max, wrapped in `try/catch` so any model error falls back cleanly to the deterministic translation without failing the job.
- Apply the returned map via `translatePayloadOptions(payload, { lang: targetLang, storeRules, learnedAliases, aiTranslations })`.

### 4. Fix `variantCleanup.js`, `listingText.js`, `pipeline.js`, `feedClone.js`, and `shopifyPush.js`
1. **`server/importv2/variantCleanup.js`**:
   - In `cleanColourName(raw, opts)`: translate to `lang` unconditionally via `translateVariant(name, lang)` (not only when `HAS_CJK_RE.test(name)`).
   - Apply `COLOUR_ALIASES` in canonical English before rendering to `lang`.
   - Localize the `hasFleece` modifier via `translateVariant('Fleece-Lined', lang)` instead of hardcoding `'Fleece-Lined'`.
   - Use `titleCaseUnicode`.
2. **`server/importv2/listingText.js`**:
   - Accept optional `lang = 'en'` in `englishizeListing(payload, lang = 'en')` and pass `lang` to `translateVariant`.
3. **`server/importv2/pipeline.js`**:
   - Resolve `const targetLang = normalizeLang(storeRules?.language || store?.language || 'en');`.
   - Pass `targetLang` to `englishizeListing(payload, targetLang)`.
   - Run `translatePayloadOptions(payload, { lang: targetLang, storeRules, learnedAliases })` before Stage 1 / image pipeline (and apply AI fallback if `hasRealKeys` and unresolved labels/values remain).
   - Ensure `_colourRenames` keeps every `rawSource -> targetLang` mapping so AI image generation (`imageGen.js`) and variant thumbnails (`colourMatch.js`, `shopifyPush.js`) stay 100% linked.
4. **`server/importv2/feedClone.js` & `server/importv2/feedCloneBatch.js`**:
   - Look up `store_rules` for `dest_store`, compute `destLang = normalizeLang(destRules?.language || destStore.language || 'en')`, and run `translatePayloadOptions(scraped, { lang: destLang, storeRules: destRules })` before `createImportGroup`.
   - Keep `_colourRenames` on `scraped` so `applySnapshotToPayload` / `applyGalleryToJob` immediately links every colour swatch across languages.
5. **`server/importv2/shopifyPush.js`**:
   - **Fix SQL queries** at `fixAndVerify` (`:1425`) and `pushJobToShopify` (`:1710`): include `language` in `SELECT language, color_option_label, size_option_label ... FROM store_rules WHERE store_slug=?` and set `_lang: normalizeLang(storeRules.language || storeRow.language || 'en')`.
   - **Fix shoe `sizeLabel`** (`:581`): only override `sizeLabel` to `'Size (UK)'` / `'Size (US)'` when `normalizeLang(lang)` is `'en'` or `'en-GB'`; for non-English stores keep `storeRules.size_option_label` (e.g. `'Größe'`).
   - **Translate size option values** in `parseVariants` (`:478, :513`): `const size = rawSize ? translateVariant(rawSize, lang) : '';` (universal size codes pass through unchanged; `One Size` ↔ `Einheitsgröße` ↔ `Taille unique` etc. translate cleanly).
   - **Support extra/3rd options** (e.g. `Style`/`Length`/`Material`): in `parseVariants` and `buildProductSetInput`, detect any additional option indices in `payload.shopifyOptions` besides `colorIdx` and `sizeIdx` (up to Shopify's 3-option limit), translate their option label via `translateOptionLabel(opt.name, lang, storeRules)` and each value via `translateVariant(rawVal, lang)`, include them in `productOptions` and `variantInputs[].optionValues`, and include them in the variant deduplication key so distinct `(color, size, extra)` variants are never collapsed.
   - **Keep `buildColourToMediaMap`** (`:322`) using `isColorOptionName(o.name)` and keying by raw, renamed, canonical-EN, and target-lang translated colour names so `linkVariantColourMedia` always links the right image to the translated Shopify option value.

---

## Tests to add (`server/importv2/r93-variant-translation.test.js`)
Write thorough unit/integration tests (all mocked, no real network calls):
1. **DE → EN (`en` & `en-GB`):** `Farbe` → `Color` (US) / `Colour` (UK), `Größe` → `SIZE (US)` / `SIZE (UK)`, `Länge` → `Length`; values `Schwarz` → `Black`, `Dunkelbraun` → `Dark Brown`, `Weiß` → `White`, `Grün` → `Green`, `Anthrazit` → `Charcoal`, `Einheitsgröße` → `One Size`, `Kurz`/`Lang` → `Short`/`Long`, while `S`, `M`, `L`, `XL`, `2XL`, `38` stay untouched.
2. **EN → DE (`de` & `de-DE`):** `Color` → `Farbe`, `Size` → `Größe`, `Length` → `Länge`, `Style` → `Stil`; values `Black` → `Schwarz`, `Dark Brown` → `Dunkelbraun`, `White` → `Weiß`, `Green` → `Grün`, `One Size` → `Einheitsgröße`, `Short`/`Long` → `Kurz`/`Lang`, while `XS`, `M`, `XL`, `40` stay untouched. Also verify `titleCaseUnicode('grün') === 'Grün'` (not `'GrüN'`).
3. **FR ↔ EN and NL ↔ EN:** `Couleur`/`Taille`/`Noir`/`Bleu marine`/`Taille unique` ↔ `Color`/`Size`/`Black`/`Navy`/`One Size`; `Kleur`/`Maat`/`Zwart`/`Donkerbruin`/`Één maat` ↔ `Color`/`Size`/`Black`/`Dark Brown`/`One Size`.
4. **3rd/extra option preserved & translated end-to-end in `buildProductSetInput`:** Product with `Farbe` + `Größe` + `Länge` (`Schwarz` / `M` / `Kurz`) pushed to a US store produces Shopify `productOptions` `Color`, `SIZE (US)`, `Length` with values `Black`, `M`, `Short`, and reverse to DE store produces `Farbe`, `Größe`, `Länge` with `Schwarz`, `M`, `Kurz`.
5. **`shopifyPush.js` loads `store_rules.language`:** Verify `pushJobToShopify` (and `fixAndVerify`) for a `de` store pushes `Farbe`/`Größe` and German colour/size values (and keeps `Größe` for DE shoe listings instead of overwriting with `Size (US)`).
6. **Colour-to-image linking preserved across languages:** `colourMatch.js` (`swatchUrlForColour`, `planVariantMedia`) and `shopifyPush.js` (`buildColourToMediaMap`) link an image tagged `"Black"` to a DE variant `"Schwarz"` and an image tagged `"Schwarz"` to a US variant `"Black"`.
7. **Cross-store `feedClone`:** Cloning a DE job (`Farbe`/`Größe`: `Schwarz`, `Braun`, `Einheitsgröße`) to a US store translates labels & values to `Color`/`SIZE (US)` (`Black`, `Brown`, `One Size`) and preserves gallery colour thumbnails; cloning US → DE does the reverse.
8. **AI fallback test (mocked `callV2Model`):** Non-dictionary option value (e.g. `Schieferblau` → `Slate Blue`) is translated via the mocked AI helper and falls back cleanly if the model throws.

---

## Done when
- All new tests in `server/importv2/r93-variant-translation.test.js` pass.
- Full test suite passes with `TZ=UTC npm test` (no new failures; restore any `tmp/*.png` dirtied by tests).
- `npm run build` succeeds cleanly.
- Branch `r93-variant-option-translation` pushed to `github`.
- Stop and reply: `pushed`.
