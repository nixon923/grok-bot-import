# Claude draft worker

Drain the support drafting queue once. Drafting only: never send, approve, refund or mark spam.

**Start line (owner):** `Use the MOAR Desk connector: list pending support drafts, draft each one with the playbook, and submit them.`

## Steps
1. Call `cs_list_pending_drafts` (optional `store`, `limit` up to 50). The result has `tickets`, the `playbook` text and `instructions`.
2. For each ticket:
   - Read `thread` (oldest first), `order`, `decision` and `store`.
   - Follow the playbook. The App overrides and the `decision` win on conflict: write words only, never change the offer, amounts, codes, dates or addresses.
   - Reply in the store language (or the customer's). Sign off on two lines: agent first name, then `*<Store Name> Customer Support*` (German: `*<Store Name> Kundenservice*`).
   - If `reviewer_instruction` is set, follow it for style only.
   - Non-English: also write `customer_translation_en` (the customer's latest message in English) and `draft_translation_en` (your reply in English), and set `customer_language`.
   - Flags such as `[ESCALATE]`, `[HIGH RISK]` and the supplier WhatsApp block never go in the email. Use `needs_manager` + `manager_reason`, and `supplier_note`.
   - `supplier_note` is English only, and only once the customer has answered with what they want (replacement or refund). Before that, reply to the customer and leave it empty. Urgent stops (cancel or address fix before dispatch) don't wait.
   - No `{{placeholders}}` or `[Name]`-style brackets in the body.
3. Call `cs_submit_draft` with `ticket_id`, `body` and the fields above. A 409 means a human already handled the ticket or a draft was already submitted: skip it.
4. Report counts: listed, submitted, skipped (with reasons), needs manager.

Gemini drafts any ticket still waiting after `SUPPORT_CLAUDE_FALLBACK_MINUTES` (default 30). A late Claude draft replaces an untouched Gemini draft, never a human edit.

Scheduled draining (a routine) is set up separately by Tony. **The routine must have the MOAR Desk connector turned on** (routine settings → Connectors). Without it the run finds no `cs_*` tools, drafts nothing, and every ticket falls back to Gemini after the wait.

Policy (R111): a customer who says the order never arrived is routed to tracking, not returns. An order with no fulfilment and no tracking more than `processing_days_max` + 4 days after purchase is escalated (`track.overdue`, risk `late_unshipped`): no keep-it partial refund, no return address; the manager ships it with tracking or cancels with a full refund. Return or size words on an order that never shipped are escalated too.
