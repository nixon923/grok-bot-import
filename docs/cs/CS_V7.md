# Support desk v7: the QA manager

Claude (or Grok) checks every drafted reply, and you answer one sheet: one line per ticket. You type "send all" or a few changes, and everything goes out at once.

## Your workflow

1. Open Claude (or Grok) with the **MOAR Desk** connector and type:

   > **Support review.**

2. Claude does the QA pass (step 3 below) and shows you the sheet:

   ```
   Support review · 23 open · 2026-12-27

   READY: send as written (12)
    1. #AH1452 · Where is it → delivered Dec 22, check neighbours
    2. #AH1460 · Where is it → in transit 9d, last scan Dec 24 Chicago
    ...
   MONEY: the reply offers money (4)
   13. #ABAY2210 · Too small → keep it with 30% (£12.60) or return [trust watch]
   ASK YOU: answer with the letter or your words (2)
   17. #AH1490 · Wants refund + keep it [trust high]
        ? 2nd refund this year. A) 30% keep it  B) return only
   HOLD: needs a rewrite (say what to change) (1)
   IN THE DESK: needs a Shopify click or is not ready (2)
   21. #AH1501 · Says not me → cancel + refund in Shopify — not their order: cancel + refund in Shopify first

   SUPPLIER (2): tap the link, WhatsApp opens with the message, press send
     #AH1470, #AH1488 → https://wa.me/86…?text=…

   Reply like: "send all" · "send 1-9, 12" · "7: offer 50%" · "4: A" · "skip 3" · "5: shorter, more sorry"
   ```

3. You answer in one message, for example:

   > send all except 13 · 17: A, and make that a rule · 19: say we'll replace it

   Claude rewrites 17 and 19, shows you their new lines, and sends the rest. You get back "Sent 15 · skipped 2 (why)".

4. Tap the supplier WhatsApp link. WhatsApp opens with every claim in one message, photos as links. Press send, then tell Claude "supplier sent".

For a teammate, the flow is the same. Nothing goes out unless a person says "send".

## What Claude checks (the QA rules)

- **Answers the latest message.** It doesn't re-ask for anything the customer already gave, repeat our last reply, or re-offer something they refused.
- **Facts.** The order #, item, dates and tracking match Shopify.
- **Money.** The offer is exactly what the code decided. A rewrite that invents an amount, a code or a percentage fails the fact check and keeps the old draft.
- **Order number.** If no order was found, or the email has several orders and the message doesn't say which, the reply asks. It never guesses.
- **Push back first.** The first reply to a return or size ask offers no money: it asks what's wrong and for photos (item, size label, tags). The ladder starts on their answer: 30% keep it, then 50%, then a return. A full refund only comes with the item back, unless the order never shipped. Per store: Settings → **Push back first on returns** (on by default).
- **Proof.** A fault claim needs a photo before any offer. A photo the customer already sent now counts (before v7 the desk asked for a photo they had already attached).
- **Customer trust** (internal, never mentioned to the customer):
  - **watch:** 1 refund before, a partial refund taken before, 4+ tickets this year, no photo after 2 asks, or asking for more after a refund on this order.
  - **high:** 2+ refunds before, or "never arrived" while the carrier shows delivered.
  - The reply asks for proof first and never goes above the decided step.
- **Tracking.** The reply gives the latest scan and when the next update comes. If a parcel shows delivered but they say it never came, the reply gives the delivery date, asks them to check neighbours and the mailbox, and opens a carrier claim after 48 hours. No refund without a manager.
- **Asks you only when it must.** Exceptions, goodwill amounts and stories that don't add up come to you as one question with options. If a past answer of yours covers the case, Claude applies it. "Make that a rule" saves the answer to the playbook (logged and undoable), so the next drafts and reviews follow it.

## Safety

- **Sending from chat is off until you turn it on.** On Railway, set `CS_MCP_SEND=1`. Optional: `CS_MCP_SEND_CAP` (default 150 a day).
- **It sends exactly the draft version you saw.** A ticket is skipped if:
  - the draft changed since the sheet
  - the customer wrote again
  - the draft fails the fact check
  - it still has a QA hold or an open question you didn't name
- **Some tickets never send from chat:**
  - an open chargeback
  - "not their order" (cancel and refund it in Shopify first)
  - a cancel or address change still waiting for its Shopify click
- **Chat never moves money.** Refunds and cancellations stay desk clicks. "7: offer 50%" only allows the store's other ladder step, and code works out the amount. Any other amount is a desk decision.
- **Logged.** Every send from chat is recorded as `mcp_sent` with the draft version.
- **In the desk, without chat:** Support → **Review all** shows the same lanes as tick boxes, with the whole story per email and one Send button. See `REVIEW_ALL.md`.
- **The desk's own Send all** also skips QA holds and open questions. The inbox row shows Claude's one-line summary, with "Question for you" or "QA hold".

## Supplier photos

Customer photos now travel to the supplier as signed links: `https://moarbrands.com/cs/photo/…`.

- one image per link, no login needed
- they expire after 60 days and can't be edited into another photo
- no customer name or email goes to the supplier

They appear in the ticket's supplier message and in the sheet's combined WhatsApp message. Set `PUBLIC_BASE_URL` if the desk lives somewhere other than moarbrands.com.

## How tracking is handled

| Case | What happens |
| --- | --- |
| Has tracking, moving | Tracking link and last scan. Autopilot can send it on its own (Settings → Autopilot → tracking). |
| Not shipped, within processing time | "Being prepared, 1–5 business days." |
| Not shipped, past processing + 4 days | Manager: ship now with tracking, or cancel with a full refund. No partial offer, because an unshipped order is a chargeback we'd lose. |
| In transit 17+ days | Apology plus the delay code. At 21+ days the supplier message "check with the carrier, resend if lost" is queued. |
| Delivered, "not received" | Delivery date, neighbours and mailbox, carrier claim after 48 h. Trust goes to high. |
| Chinese carriers (YunExpress, 4PX…) | Shopify can't follow them live, so the desk shows a 17TRACK link. Live scans inside the desk need a 17TRACK or Track123 API key (not built yet). |

## Prompts

**Claude or Grok, on demand.** "Support review" is enough; the tools describe the steps. The full version:

> Use the MOAR Desk connector. Run cs_qa_batch (limit 50) and review every draft with its rules. Call cs_qa_submit once with all verdicts, then cs_review_sheet, and show me its text exactly. When I answer: rewrite what I changed (cs_qa_submit, verdict fixed, owner_offer_pct for another ladder step), save answers with cs_answer_owner (a rule if I say so), show me the new lines, then cs_send_reviewed with the exact ticket_id and draft_version pairs. Report sent and skipped, with reasons.

**Scheduled QA, so the sheet is ready when you open it.** Every 30–60 minutes, with the MOAR Desk connector on:

> Use the MOAR Desk connector. Run cs_qa_batch and cs_qa_submit for every draft. Never send. Report the counts by verdict.

Token use: a ticket packet is about 350 tokens, and the rules plus playbook (about 5k tokens) are sent once per batch. Pass `include_playbook: false` on later calls in the same chat. A 30-ticket review costs about 15k tokens in and 3k out.

## MCP tools (v7)

| Tool | What it does |
| --- | --- |
| `cs_qa_batch` | Drafts not reviewed yet, as compact packets: order line, decision, last 4 messages, draft, chargeback risk, trust. Also the QA rules, your past answers and the playbook. |
| `cs_qa_submit` | One verdict per ticket: ok, fixed (new body), hold or ask (question). Plus `line`, which feeds the sheet and the inbox row. |
| `cs_review_sheet` | The numbered sheet, `items` (number to ticket_id and draft_version) and the supplier WhatsApp messages. |
| `cs_send_reviewed` | Sends the approved pairs. `override: true` only for a line you named outside READY and MONEY. Needs `CS_MCP_SEND=1`. |
| `cs_answer_owner` | Records your answer. With `rule`, it also saves a playbook rule. |
| `cs_mark_supplier_sent` | Marks the supplier message as sent. |

## Tony: to do

1. Deploy (Railway stays with you).
2. If you want "send" from chat: set `CS_MCP_SEND=1` on Railway.
3. Set the supplier WhatsApp number per store (Support → Settings → store card).
4. Optional: add a scheduled QA task with the MOAR Desk connector (prompt above).
5. Decide whether push back first stays on for both stores (it's on by default).

## Files

- `server/cs/review.js`: QA batch, verdicts, sheet, send, owner answers
- `server/cs/trust.js`: customer trust
- `server/cs/photoLinks.js`: signed supplier photo links (`GET /cs/photo/:token`)
- `server/cs/policy.js`:
  - `threadFacts`: photos and our earlier replies
  - push back first
  - `ambiguousOrder`: several orders on one email
- `server/cs/shopify.js`: `email_orders` when one email has several recent orders
- `server/cs/mcpDesk.js`: the six tools
- `test/r115-cs-v7-qa.test.js`
