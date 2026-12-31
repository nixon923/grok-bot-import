# Grok Bot and Claude on the support desk

One writer at a time answers customers, and it always works **through the desk**, never straight in Gmail. The desk keeps the thread, the live Shopify order, the playbook, the checklist and the human Send click. Nothing goes to a customer without a person pressing Send.

## Why Grok "caught" emails the desk missed (fixed in v4)

- The desk only read the Gmail **Inbox** tab. Mail that a filter, a label or Grok archived never showed up. It now reads all mail (minus Spam, Trash, Chats, Drafts) and checks Spam separately.
- It checked every 3 hours by default. Now every 15 minutes.
- A thread that someone (Grok, a person) had already answered in Gmail was silently ignored. It's now listed with the reason under **Support → Settings → Inbox coverage**, with a **Bring in** button and a search box for any missing email (address, subject or Gmail link).

## Roles

| Who | Job |
| --- | --- |
| Desk (code) | Reads Gmail, finds the Shopify order (by order #, tracking # or email), decides the money (policy, never AI), builds the checklist, queues the draft |
| Writer (pick one in Settings → Who writes replies) | Writes the reply text: Claude (scheduled session on your plan), Grok Bot, Claude API key, Vertex/Gemini, or Auto |
| You / VA | Read, tick the checklist, Send (one click, money and risk say exactly what they promise above Send) |
| Grok Bot as COO / CS manager | Reads the numbers and coverage, adjusts the playbook and settings, flags problem products. No sending. |

## Hand-off from Grok to the desk

1. **Stop Grok replying or drafting in Gmail.** Turn off (or delete) Grok's Gmail-connector routine that writes replies or drafts. Two writers in one thread confuse customers and the desk.
2. Give Grok the **MOAR Desk** connector (same MCP server Claude uses: `https://moarbrands.com/mcp/<token>`, see `docs/MCP_SETUP.md`).
3. In the desk: **Settings → Who writes replies → Grok Bot**.
4. Grok's drafting loop (every 15–30 minutes):
   - `cs_list_pending_drafts` → tickets with the full thread (who said what), the live order summary, a `match_note` (e.g. "order found by their email: confirm it, don't ask for the number"), flags and the playbook.
   - write each reply, then `cs_submit_draft` with `ticket_id`, `body` and `agent: "grok"`. The desk labels it "Written by Grok Bot".
   - A 409 means a person already handled it: skip.
5. If no draft arrives within the wait you set (Settings → "If no draft after", default 30 min), the desk writes it instantly with the API so nothing waits.

### Grok as COO / customer service manager (read and tune, never send)

| Tool | Use |
| --- | --- |
| `cs_summary` | Tickets, categories, reasons, products with problems and refunds, watch list |
| `cs_metrics` | First reply time, refunds % of sales, money kept by partials, chargebacks stopped |
| `cs_inbox_coverage` | Emails the desk skipped and why |
| `cs_list_tickets`, `cs_get_ticket` | Read any ticket (thread, order, checklist) |
| `cs_get_playbook`, `cs_update_playbook_rule` | Read and tune the rules every draft follows (logged, undoable) |
| `cs_get_settings`, `cs_update_settings` | Writer, wait time, poll interval |
| `cs_revise_draft` | Ask for a rewrite of a draft ("warmer", "offer 30%") |

Suggested weekly Grok prompt: *"Use the MOAR Desk connector. Run cs_summary for 7 days and cs_metrics. Tell me the top 3 reasons people wrote, any product on the watch list and what to do about it (supplier, photos, size chart), refunds % vs 5% target, and anything in cs_inbox_coverage that looks like a real customer."*

## Claude writing on a schedule (your Claude plan)

1. Settings → Who writes replies → **Claude (my Claude plan)**.
2. Create a scheduled task (routine) in Claude, every 15–30 minutes, **with the MOAR Desk connector turned on** in the routine's connectors. Prompt:

   > Use the MOAR Desk connector. Call cs_list_pending_drafts. For each ticket read the whole thread, the order summary and the match note, follow the playbook and the instructions, write a warm reply, and submit it with cs_submit_draft. Never send, refund or close anything. Report how many you submitted and skipped.

3. Settings shows "Active · last seen …" when the routine is working. Without the connector the run finds no `cs_*` tools and every ticket falls back to the API after the wait.

## Switching writers later

Change one setting (Settings → Who writes replies). Every writer gets the same input: the whole thread (customer / us labelled, quotes stripped, attachments listed), the live Shopify order, the decision and the playbook, and every draft passes the same QA (amounts, codes, percentages must match the facts).

## R122: write first

`cs_find_case` (order number, email or name) → `cs_write_email` (saves a draft, returns the preview and the supplier WhatsApp message) → show the owner → `cs_send_reviewed` with `override: true` after their OK. See `docs/cs/WRITE_FIRST.md`.

Also new: a replacement is only for lost, damaged, wrong or missing items and is never called free. Size, fit and change of mind always get the three options: keep it with money back, exchange (return and reorder is fastest; or we ship the new size once the return arrives), return for a refund. The fact check stops a draft that breaks this.

## v7

Claude or Grok is now also the **QA manager**: `cs_qa_batch` → `cs_qa_submit` (exceptions only, see `MANAGER_CHECK.md`) → `cs_review_sheet` (one line per ticket for the owner) → `cs_send_reviewed` (only what the owner approved, only with `CS_MCP_SEND=1`). Drafting packets carry `customer_trust` when the customer is a repeat refunder or their story does not match the carrier: push back as it says, never mention it. See `docs/cs/CS_V7.md`.

## v6

Each ticket in `cs_list_pending_drafts` now carries `chargeback_risk` ("high: Threatened a chargeback Dec 16; In transit 27 days") and, when it applies, `how_to_handle` (the playbook tips for angry customers, threats, a declined offer, and so on). Follow `how_to_handle`. Message bodies arrive cleaned: no HTML, CSS or long tracking links. `cs_get_ticket` also returns `story` (a dated timeline). See `docs/cs/CS_V6.md`.

## v5

Order checks for medium-risk orders, Autopilot for safe replies, the light desk and the policy fixes are described in `docs/cs/CS_V5.md`. The scheduled Claude task also receives `style_guide` from `cs_list_pending_drafts`: follow it (7-part shape, 90–180 words).
