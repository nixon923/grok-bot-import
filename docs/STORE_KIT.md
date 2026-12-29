# Store Kit

Sidebar group **Store Kit** with three apps for new stores. Code lives in `server/kit/` and `src/kit/`.

## Approval (GMC)

1. **Facts.** Fill in the business facts once:
   - **Business identity**: legal business name (e.g. "Adler Bay LLC"), where it is registered, registration no., registered business address and returns address (returns only, or "same as registered"), each entered in parts (street, suite, city, state, postcode, country). There is also a virtual mailbox / registered agent switch.
   - **Customer service** (email, phone, hours), shipping, returns, payments and up to 5 hero products.

   Code turns the facts into fixed sentences ("How every page will say it"). Every page reuses these sentences word for word.
2. **Pages.** About, Contact, Shipping, Returns, Privacy, Terms, Payments, FAQ, Home and Product copy. Each page has its own prompt (pencil icon); House rules apply to all pages.
3. **Check.** A code-only consistency audit. It flags contradicting day ranges, return windows, emails, phones and payment methods, plus risky claims (handmade, own warehouse, waterproof, urgency, ratings…) and missing identity blocks.
4. **Appeal.** Summary (≤ 1000 characters), appeal email and follow-up, filled in from the facts and the audit.

Countries are a multi-select. They set spelling, currencies, the statutory notes (UK/EU 14-day cancellation) and the photo setting.

### Who writes

- **Claude plan (default).** Pages park as tasks. In Claude, with the MOAR Desk connector, say: *"Write my pending Store Kit pages."* It uses the MCP tools `kit_list_pending` → `kit_get_task` → `kit_submit`, and the audit runs on submit.
- **API.** Direct Anthropic call, only when an Anthropic key is set (Settings → Copy).

Text only. No pricing, no images.

## Studio (Kie)

For a store you already run. Pick a connected Shopify store at the top (stores that aren't connected are listed but greyed out), then pick its products. Photos belong to the store (`kit_images.store_slug`). Markets default to the store's market, or to the markets of the Approval brand linked to that store.

Hero banners, seasonal banners, scenes, collection thumbnails and UGC-style photos. Each style card has a reference preview (`public/kit/refs/`) and an editable prompt. Products come from the store's lookup index; Sync pulls the latest from Shopify. Seasonal sale words are written by Claude when the store is linked to an Approval brand. Kie `nano-banana-2-1` with the product photo as reference. Needs `KIE_API_KEY`. `MOAR_MODEL_MOCK=1` makes labelled mock images.

### Sample reviews (design placeholders)

In the UGC tab, under the photos. Pick a product, choose how many, then Write. Claude writes realistic review text for that product from the brand facts (store must be linked to an Approval brand). The product's UGC photos are attached to the first reviews. **Copy section** gives a Shopify section (`Sample reviews (placeholder)`) for designers' mockups.

They are placeholders, not reviews. The section carries a Liquid comment, `data-kit-placeholder="reviews"` and a "Sample reviews" label that is on by default. The Approval check flags any page that contains them, and the Appeal tab warns while any exist. Swap in your review app with real reviews before the store goes live or you request a GMC review.

## Snippets

Library of pasteable Shopify sections and blocks. `[[brand]]`, `[[email]]` and the other tokens fill in from the selected brand when you copy, download or drag a snippet. Drop `.liquid` / `.html` files on the page to add more. Seven starter snippets are seeded once.

## API

`/api/kit/*`: `config`, `brands`, `brands/:id/write`, `brands/:id/docs/:key`, `tasks/:id/cancel`, `writer`, `prompts`, `stores`, `stores/:slug/images`, `images/:id`, `products`, `snippets`. Tests: `test/kit.test.js`.
