# Store Kit

Sidebar group **Store Kit** with three apps for new stores. Code lives in `server/kit/` and `src/kit/`.

## Approval (GMC)

1. **Facts.** Fill in the business facts once (entity, addresses, email, phone, shipping, returns, payments, up to 5 hero products). Code turns them into fixed sentences ("How every page will say it"). Every page reuses these sentences word for word.
2. **Pages.** About, Contact, Shipping, Returns, Privacy, Terms, Payments, FAQ, Home and Product copy. Each page has its own prompt (pencil icon); House rules apply to all pages.
3. **Check.** A code-only consistency audit. It flags contradicting day ranges, return windows, emails, phones and payment methods, plus risky claims (handmade, own warehouse, waterproof, urgency, ratings…) and missing identity blocks.
4. **Appeal.** Summary (≤ 1000 characters), appeal email and follow-up, filled in from the facts and the audit.

Countries are a multi-select. They set spelling, currencies, the statutory notes (UK/EU 14-day cancellation) and the photo setting.

### Who writes

- **Claude plan (default).** Pages park as tasks. In Claude, with the MOAR Desk connector, say: *"Write my pending Store Kit pages."* It uses the MCP tools `kit_list_pending` → `kit_get_task` → `kit_submit`, and the audit runs on submit.
- **API.** Direct Anthropic call, only when an Anthropic key is set (Settings → Copy).

Text only. No pricing, no images.

## Studio (Kie)

Hero banners, seasonal banners, scenes, collection thumbnails and UGC-style photos. Each style card has a reference preview (`public/kit/refs/`) and an editable prompt. Pick products from the connected store (lookup index; Sync refreshes it). Kie `nano-banana-2-1` with the product photo as reference. Needs `KIE_API_KEY`. `MOAR_MODEL_MOCK=1` makes labelled mock images.

There is no review-text generator: invented customer reviews break the FTC fake-review rule and the UK DMCC Act, and get GMC accounts suspended. UGC photos are for galleries and ads, not as fake reviews.

## Snippets

Library of pasteable Shopify sections and blocks. `[[brand]]`, `[[email]]` and the other tokens fill in from the selected brand when you copy, download or drag a snippet. Drop `.liquid` / `.html` files on the page to add more. Seven starter snippets are seeded once.

## API

`/api/kit/*`: `config`, `brands`, `brands/:id/write`, `brands/:id/docs/:key`, `tasks/:id/cancel`, `writer`, `prompts`, `brands/:id/images`, `images/:id`, `products`, `snippets`. Tests: `test/kit.test.js`.
