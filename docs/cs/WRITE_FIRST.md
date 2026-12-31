# Write first (R122)

For when **we** need to write: an item is missing, a delay, a question about an order. Claude or Grok does it over the MOAR Desk connector. Nothing is sent until you say so.

## Say it like this

> Order #AH1495: the belt is missing. Tell the customer we're sorry and ask if they want it sent or money back. Write the supplier message too.

> Find sam@example.com and tell them their order leaves on Monday.

## What happens

1. **`cs_find_case`** finds the live Shopify order by number, email or full name, plus the customer's tickets.
2. **`cs_write_email`** saves the email as a draft and returns the preview, the fact check and the supplier WhatsApp message (with a link when the store has a supplier number).
   - They have an open email about that order: the draft goes on it, one conversation.
   - They don't: a new case opens. It is in the desk like any other ticket.
3. You read it. "Send" → `cs_send_reviewed` with that exact version and `override: true` (needs `CS_MCP_SEND=1`). Or press Send in the desk.
4. A new case starts a new Gmail thread. Their answer comes back on the same ticket.

## Rules in the code

- Neither tool can send, refund or cancel.
- An order's email only goes to the address on that order. If they have several orders and no number was given, it asks which one.
- An order number that isn't found saves nothing. A name match is only a suggestion.
- Amounts, tracking numbers, codes and dates must match the order, or it can't be sent.
- A replacement is only for lost, damaged, wrong or missing items, and is never called free.
- Supplier message: English, order number, item, problem, tracking, photos. The customer's name, email, phone and address are taken out.
- Only stores set up in Support.

## Supplier message

`supplier: { problem, want?, details? }`. `problem`: `missing`, `wrong_item`, `wrong_size`, `damaged`, `quality`, `lost`, `urgent_cancel`, `urgent_address`, or `other` with your own text in `details`. After you sent it: `cs_mark_supplier_sent`.

Files: `server/cs/outreach.js`, `supplierMessageFor` in `server/cs/supplierText.js`, `startThread` in `server/cs/send.js`.
