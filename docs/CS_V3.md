# Support desk v3

Goal: one VA handles every store's email, fast, without giving away margin. Today every reply needs one click. As drafts prove themselves (Numbers → "Sent without edits" over 95% in a category), turn on auto-send for that category.

## What changed

**Intake (why real customers were missing)**
- Gmail drafts are ignored. A Grok (or anyone's) draft sitting last in a thread made the desk think the customer was already answered. Threads closed that way are repaired and reopened on the next check.
- Spam folder is scanned. Only senders with an order number or a Shopify order match come through; the rest stays in Spam.
- Noise filter: DMARC reports, tool digests (Track123 etc.), TestFlight/app notices, cold outreach ("closing this out", UGC, book a call…). Existing open junk is re-checked on every run and moved to Spam.
- Links in forwarded Shopify emails no longer produce fake order/tracking numbers.
- Backfill: top-right **⋯ → Import last 30 days** (or `POST /api/cs/run {"days":30}`).

**Free tracking**: Shopify already follows the carrier. The desk now reads status, ETA and the last scans from the fulfillment (no paid API). Track123/17TRACK only if Shopify's status ever proves thin.

**Six categories** (filter chips): Urgent (chargeback/legal/abuse) · Shipping · Returns · Problem (damaged/wrong/missing) · Changes (cancel/address) · Question.

**Desk UI** (`src/cs/SupportPage.jsx`, `src/cs/support.css`)
- Left: subject lines only, store dot, wait time. Category chips. To do / Manager / Snoozed / Done / Spam.
- Right: blocks that show only when relevant: what to do (one line, coloured by risk) · conversation (English by default, "Show original") · the reply as the customer sees it (double-click to edit, "Change it…" box, one-tap chips) · order · tracking · money ladder · supplier WhatsApp · same customer.
- Bottom bar always on screen: **Done, no reply** (closes and opens the next; this was the broken Skip) · ⋯ · **Send**. Keys: ⌘↵ send, d done, j/k move, e edit, r change.

**Numbers** (chart icon): per store and all stores: tickets in, open/late, first reply, refunds % of sales, money kept by partials, partial acceptance, chargebacks stopped, disputes, sent without edits.

**VA login**: Support → Settings → Support login sets one password that opens only the Support queue. See `docs/SUPPORT_LOGIN.md` for the `support.moarbrands.com` subdomain.

## Targets (what good looks like)
| KPI | Target |
| --- | --- |
| First reply | under 12h (under 4h once the VA is full time) |
| Refunds % of sales | under 5% (over 10% = product or shipping problem) |
| Partial offers accepted | over 50% |
| Disputes | under 0.5% of orders (card networks start warning at about 0.75–1%) |
| Sent without edits | over 95% per category before auto-send |

## Owner steps after merge + deploy
1. Click **⋯ → Import last 30 days** once. The 15 customers in Grok's drafts appear.
2. Pause Grok Bot's CS routine, then delete its stale Gmail drafts.
3. Set the VA password in Support → Settings → Support login (needs `ADMIN_PASSWORD` set in Railway).
