# Support desk v4

Goal: anyone can open the desk and answer tickets within 5 minutes. Nothing sends or refunds without a click.

## What changed

**Inbox**
- Each row: customer, wait, subject, a category tag (Chargeback risk, Shipping, Return / refund, Damaged / wrong, Change / cancel, Question) and what they want in plain words ("Where is my order", "Wants to return").
- **Select** for bulk Done / Spam.
- **Summary** tab next to Inbox.
- A notice when emails were seen but not brought in, linking to Inbox coverage.

**Ticket** (top to bottom)
1. Wants / Do / Order: one line each, with the product photo and status.
2. **Checklist**: ticks itself from Shopify and the thread (order found, photo received, supplier messaged, refund done, reply sent). Tick the rest by hand.
3. **Conversation** as a chat: customer on the left, our replies on the right, internal notes in amber. Quoted history folds away. **Formatted** shows the email as they sent it (sandboxed: no scripts, no forms). Photos show as thumbnails; click for full size. PDFs and files open on click.
4. **Your reply** with **Send directly under it** (sticky while you scroll), plus Done, Snooze and ⋯. Shows who wrote it (Claude, Grok Bot, Claude API, Gemini, you). While Claude/Grok is writing you can **Write it myself** and send that.
5. Right column: order (product photos, variant, paid/fulfilled/refunded/cancelled, "Found by their email" when there was no order #, plain Shopify errors with the fix), tracking (carrier, status, scans, "Shopify can't follow this carrier live" hint), money ladder, supplier WhatsApp, their other orders.

**Chargeback / money replies**: the note above Send says exactly what the reply does ("offers 30% back = $27.00 on #1031", "Chargeback risk: …"). The button reads **Confirm & send** and one click sends for the owner or a manager. ⌘↵ needs pressing twice on these. VAs see "Manager sends this".

**Replies confirm the order**: when the desk finds the order by email or tracking number, the writer is told to confirm it, not ask for the number. If the order turns up after a draft already asked for it, the untouched draft is rewritten automatically. The plain template does the same.

**Warmer by default**: greet by name, acknowledge how they feel, read the whole thread, never re-ask, close warmly.

**Summary tab**: tickets, open/late, first reply, refunds % of sales, money kept by partials, chargebacks stopped; tickets per day; why they write; categories; **products customers write about** with photos, problems, refunds, refunded amount and a **Watch** flag (3+ problem reports or 2+ refunds).

**Settings**
- **Who writes replies**: Claude (your plan, scheduled), Grok Bot, Claude API key, Vertex / Gemini, Auto. Shows if each is set up. "If no draft after" wait (default 30 min) then the desk writes it instantly.
- Check email every 15 minutes (was 3 hours).
- **Inbox coverage**: emails the desk skipped and why, Bring in, and Find a missing email.

## What Tony needs to do

1. **Shopify app scopes** (Shopify admin → Settings → Apps → Develop apps → the desk app → Configuration):
   - `read_orders` and `read_all_orders` (orders older than 60 days),
   - **Protected customer data**: allow name, email, address (otherwise order lookups by email come back empty),
   - `read_shopify_payments_disputes` (open chargebacks show on the order).
   Then reinstall the app and paste the new token in Store Settings if it changed.
2. **Tracking for Chinese carriers** (YunExpress, Yanwen, 4PX…): Shopify can't follow them live, so the desk shows the number with a 17TRACK link. Live status inside the desk needs a tracking API key (17TRACK or Track123). Not built yet: say the word and send the key through the environment settings.
3. **Pick the writer**: Support → Settings → Who writes replies. For Claude on your plan or Grok Bot, follow `docs/cs/AGENT_HANDOFF.md` (turn off Grok's own Gmail replies first).
4. Deploy (Railway) as usual.

## API added

| Route | What |
| --- | --- |
| `GET /api/cs/messages/:id/attachments/:index` | Attachment bytes (images/PDF inline) |
| `GET /api/cs/messages/:id/html` | Sanitized formatted email, inline images embedded |
| `GET /api/cs/intake/skips?days=` | Emails seen but not turned into tickets, with reasons |
| `POST /api/cs/intake/import` | `{query}` or `{thread_id}`: bring emails in |
| `POST /api/cs/tickets/:id/steps/:key` | `{done}`: tick a checklist step |
| `POST /api/cs/tickets/:id/reopen` | Back to the inbox with its draft |
| `GET /api/cs/desk/summary?days=&store=` | Summary page data |

`approve-send` with `qa_confirm: true` from a manager now approves and sends in one call when the ticket needs a check.

Tests: `test/r112-cs-desk-v4.test.js`.
