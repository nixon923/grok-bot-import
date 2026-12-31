# Support desk v5

What changed, and the few things Tony has to do.

## What you'll notice

- **Light, readable desk.** White cards on a soft grey background, system colours, bigger type. The moon button at the top switches to dark. The choice is saved per browser.
- **Order strip at the top of every ticket.** Product photos, order #, total, status pills (Paid, Refunded, Shipped, Delivered, Cancelled, Chargeback open), the tracking link and the **return window** ("Returns open · 12 days left" / "Returns closed · delivered Nov 9"). It shows at every screen width.
- **Order details on phones and narrow windows.** The right column (order, tracking, money, supplier) was an `<aside>`, and the app's sidebar CSS hid every `<aside>` off-screen below 860px. It's a plain block now, so it shows under the reply.
- **Product photos.** Shopify only gives a line item a photo when the *variant* has one. The desk now falls back to the product's featured image. The token needs `read_products` (the error message says so if it's missing).
- **Hide the inbox list.** The sidebar button at the top gives the ticket the full width. It's saved per browser.
- **Ready to send.** The green ✓ chip in the inbox shows replies that move no money, carry no risk and have no manager flag. "Send all N" sends them in one go, with a confirm step. The server checks each ticket again and skips anything that needs a look.
- **Summary.** Laid out like My Feeds: one line of totals, a tile per store (open now, hover the trend line for a day), **Products to check** with photos, and **Why they write**. The decorative charts are gone.

## Order checks (medium-risk orders)

New orders that Shopify marks **medium risk** get one email (R122 wording):

> "We've received your order #AH1234 … If you placed this order, there is nothing you need to do … If you did NOT place this order, please reply to this email as soon as you can and let us know, so we can stop it before it ships and refund you in full."

It lists the order number, date, items and total. It never mentions risk or a payment check, for any risk level: a dispute reviewer reads this email too.

- **On by default** for each store set up in Support. Turn it off in Settings → Medium-risk orders. "Also high risk" is a separate switch (off by default).
- Only orders placed **after the first run** are checked. Old orders are never emailed. Each order gets at most one email, and each store sends at most **40 a day**. A send that fails is tried again, 3 times in all.
- It needs the store's Gmail connected. Skipped: shipped or cancelled orders, and orders with no email.
- **Shipping never waits for an answer.** Silence is the normal case ("No objection after 48 hours").
- **Answers:**
  - **"Yes"**: a thank-you is written, and Autopilot can send it.
  - **"Not me", not shipped**: a manager cancels and fully refunds it in Shopify first. It is never treated as a chargeback.
  - **"Not me", already shipped**: a manager decides. The reply promises nothing but an answer within 24 hours.
  - **A question in the answer** ("yes, but please cancel it"): the question is answered.
  - **Unclear**: we ask once more, yes or no.
  - Only their own words count. The quoted copy of our email under their reply is ignored.
- The desk never cancels or refunds by itself. That stays a human click.

**Proof for a dispute.** Open any email about that order → More → **Copy proof for a dispute**: when the email went out, to which address, its full text, and their answer, or that no objection came. Over MCP: `order_check.evidence` in `cs_find_case`, `order_email` in `cs_get_ticket`. It helps an "I didn't order this" case; it does not guarantee a win.

## Autopilot (makes a VA optional)

Settings → Autopilot. **Off per store** until you switch it on.

1. Claude writes every reply (scheduled task, your plan).
2. Autopilot sends **only** these kinds, after a hold (10 minutes by default) and up to a daily cap (150 per store by default):
   - Where is my order: tracking found, or still processing
   - Order check: the customer confirmed
   - Already refunded or cancelled: confirm it
   - Simple questions: currency, size label, ships from
3. Everything else waits for you: money, refunds, cancels, chargebacks, photos, a newer customer message, QA warnings, a parcel stuck for 21+ days, an order unshipped too long, a high-value order, low confidence.

With Autopilot on, most tracking mail answers itself. The Inbox → Ready to send list clears the rest in one click, and you read only the money and risk tickets.

## Policy fixes (from live tickets)

- **Chargeback threat ≠ open chargeback.** The desk only says a dispute is open when Shopify shows one. A threat gets a fast, kind answer to the real problem and goes to a manager. (Ticket 45 had been told there was an open chargeback.)
- **Already refunded or cancelled.** No new offer. The reply confirms what happened, with the date and amount. (Ticket 50 had been offered 30% on an order that was fully refunded.)
- **30 days after delivery.** Returns close, and the reply declines kindly. When the carrier has no delivery date (YunExpress, 4PX…), the desk estimates delivery as ship date + 14 days and gives a week's grace before declining.
- Offers are worked out on what is left after earlier refunds.
- Order numbers like `#ABAY2572` in a subject are found.
- QA no longer flags "we're unable to send prepaid labels" as promising a label.

## Writing style (prompt v5)

Replies follow a 7-part shape: greeting, a warm opener naming how they feel, what we found (order + item + status), the answer (numbered options with amounts when there are 2+), the next step, a warm close, and the sign-off. 90–180 words. The scheduled Claude task now also receives the style guide (`style_guide` in `cs_list_pending_drafts`).

## Customer support skill v2

`docs/cs/skill/customer-support-agent.zip` (source in `docs/cs/skill/customer-support-agent/`). Upload it in Claude → Settings → Skills to replace the old one. Fixes:

- Adler Bay is in GBP, not USD.
- Agent names and stores are correct (Clara for Adler House, Sophie for Adler Bay).
- It does the fact checks first: refunded, cancelled, shipped, delivered + 30 days, chargeback open vs threatened.
- It has a decision table, the 7-part shape and full example replies.

## Tony: to do

1. Deploy (Railway stays with you).
2. Add the **MOAR Desk connector** to the scheduled task "Support drafts: Claude writes replies": https://claude.ai/code/routines/trig_018qXbHyyDpgz8uRNHAsvio8
3. Check the Shopify token has `read_products` (photos) and `read_orders` (risk).
4. Decide whether to turn on Autopilot per store, and which kinds.
5. Upload the skill zip.
6. **Return address:** the Adler House policy page lists a Seattle return centre (3839 2nd Ave S), but the desk's return address is Vancouver. Pick one so emails, the policy page and Google Merchant Center match.
