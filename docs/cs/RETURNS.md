# Returns & claims (R116)

Sidebar → Support → **Returns** (`#returns`). Support logins (VA) can use it too.
From a ticket: the green **Claim from the supplier / Return options** card opens it already filled in (`#returns/t/<ticketId>`).

## Supplier policy (what it means for us)

| Who caused it | Cases | Supplier does | We do |
| --- | --- | --- | --- |
| **Supplier** | Damaged, wrong item, wrong size sent, missing item, faulty, lost parcel | Reship or refund, fast, **with proof** | Get the proof, send the WhatsApp claim, tell the customer a new one is coming |
| **Customer** | Doesn't fit, changed mind, not like the photos, wrong address | Refunds product cost **only** if it is posted back to China at the customer's cost (+ Chinese customs) | Never ask for a China return. Offer money back to keep it (30%, then 50%), return to us at their cost last |

Rules:

- Always ask for a **size label photo** on "doesn't fit". If the label does not match the order, it is a supplier mistake (wrong size sent) and they pay.
- "Not like the photos" is ours (our listing photos), not the supplier's. Fix the listing.
- Wrong address before shipping: message the supplier now, it is free.

## What not shipping to China costs

Per customer-choice return you give up the **item cost** (the supplier refund). A customer would pay about $35 / £28 to post it to China, usually more than the item cost, so they would dispute instead. The page shows this next to each case.

Live numbers from the P&L order ledger, all synced orders to 27 Dec 2026 (Adler House since 23 Jun 2026, Adler Bay since Nov 2025):

| Store | Orders | Full refunds after shipping | Refunded | Item cost at stake |
| --- | --- | --- | --- | --- |
| Adler House | 479 | 12 (2.5%) | $1,013 | $359 (about $60 a month) |
| Adler Bay | 114 | 3 (2.6%) | £208 | £57 |

If those had taken 30% back and kept the item, Adler House would have refunded about $304 instead of $1,013. Those 12 refunds mix returns and lost or damaged parcels: every supplier-mistake case in there could have been claimed back in full.

## Proof the supplier gets

Order number always, then per case (see `EVIDENCE` in `server/cs/returnCases.js`): close-up of the fault, whole item, size label, parcel and shipping label, everything that came laid out, tape-measure photo, unboxing video, tracking and last scan. **Ask your supplier once** (on the page) sends them six questions to confirm exactly what they need, the claim window and whether weekly batched claims are OK.

## Code

- `server/cs/returnCases.js`: cases, evidence, supplier WhatsApp text (English + one Chinese line), customer photo request, money options. Pure, shared with the UI.
- `server/cs/returnsRoutes.js`: `GET /cs/returns/order`, `/cs/returns/ticket/:id`, `/cs/returns/summary` (owner only). Read-only.
- `src/cs/ReturnsPage.jsx`, `src/cs/returns.css`.
- `server/cs/desk.js` `buildSupplierMessage`: the desk's automatic claim message now asks for reship or refund and carries the Chinese line.

Nothing on the page sends, refunds or edits an order. Copy, or Open WhatsApp and press send.
