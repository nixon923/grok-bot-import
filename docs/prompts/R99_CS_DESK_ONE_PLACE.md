# R99 — Customer Service desk: one place to rule it all (two-column open-ticket desk, revise-by-chat, refunds, supplier note, metrics, MCP for Claude and Grok Bot)

**Model:** Claude Opus. Skip Plan mode. Fresh session.
**Why Opus:** the work crosses the Gmail thread pipeline, drafting (Claude queue + Gemini fallback), the desk UI, Shopify refunds, metrics and MCP tools, and it must stay safe around sending and money. If Opus usage is gone, use Sonnet and follow this plan closely.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r99-cs-desk`.
- Push only that branch: `git push -u github r99-cs-desk`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens or passwords. Never touch deploy config, the Dockerfile, Railway or env settings.
- No real network calls in tests (no Gmail, no Shopify, no model calls, no WhatsApp). Inject fakes/mocks only.
- **Additive DB changes only** (`CREATE TABLE IF NOT EXISTS`, the existing `ensureColumn` helper). Never drop, rename or wipe CS tables.
- Surgical, clean code. Reuse what exists; do not rewrite the CS backend. Stop after pushing.

### Keep these existing behaviours (locked)
- **Nothing sends without a human click.** The only send paths stay Approve & Send, QA approve & send, Send approved, and send-later for already-approved replies. Optional per-store low-risk auto-send stays off by default.
- **No money moves without a human confirmation.** Refunds and cancellations are never automatic.
- One ticket per Gmail thread; a customer reply is added to the same ticket and reopens a closed/sent ticket within 14 days; our replies go out in the same Gmail thread; replies sent from Gmail itself close the ticket as "replied outside app".
- Claude drafting queue (`cs_list_pending_drafts`, `cs_submit_draft`) with the Vertex/Gemini fallback after 30 minutes; per-store "Claude drafts" setting.
- Playbook rules in `docs/cs/PLAYBOOK.md`: partial-refund ladder 30% then 50%, no prepaid return labels, 30-day return window, photo request for damaged/wrong/missing, chargeback handling, one consistent single-word female agent name per store, signature with the store line in italics, translations for non-English stores.
- R91 workflow: roles (manager / VA), assignment, snooze, send later, escalate, internal notes, macros, QA dashboard.
- Spam filtering, store routing by the address the email was sent to, and Shopify contact-form unwrapping.

---

## Owner request (Dec 21, 2026)
> Explain to me concisely simply how customer service is being run right now.
> - What usage is being used, can I switch between my claude's usage, api calls, grok by setting?
> - Are threads being tracked?
> - Why is it not showing up in the customer service desk in our MOAR dash?
>
> We have 2x claude usage right now so I want to build everything now. What I want:
> - UI UX wise
>   - Compact mobile responsive two column view simple, minimal, intuitive, enterprise level, maintenance free.
>   - all the open tickets as in not replied, until response comes in.
>   - Left is list view of all tickets + store; right is opening the ticket, the original message, translated if needed, our response + translated if needed, the shopify order info, tracking info, options to refund or something, ability to alter the message, ability to talk to like Grok bot where I say oh no say this instead and it will regenerate.
>   - Idk make it very simple and easy to use and all in one place so one VA can work on tickets like at least 500 a day with ease.
>   - Ready for future hire to manage + maybe an AI agent to oversee entire thing
>   - Ready for Claude and Grok Bot MCP to step in or improve
>   - Maybe somehow connect or have message ready to send to supplier if needed
>   - Ability to handle edge cases
> - I want to be able to talk to my customer manager and it will update the settings or commit to memory
> - Key metrics to track
>   - Response time, like how long has it been; average response time.
>   - How many refunds and how much, percentage per store based on revenue
>   - Partial refund acceptance rate
>   - or any great KPIs to track
>   - Keep it stupid simple
> - Idk, assume I don't know anything about customer service, and your job is to build the most reliable, scalable, perfect customer service automation backend ready for a VA to handle all of it for all stores + countries. And the goal is to reply to customers effectively, fast, simple, while protecting our company, our profits and limit chargebacks and returns. Say this to claude so it can figure it out too in the prompt
> - Best in class intuitive simple, compact, one view, less is more UI UX, enterprise level. basically one place to rule it all. don't clutter with UIUX, make it easy to use, a grandma can start answering emails.

**Owner's goal, in short:** assume the owner knows nothing about customer service. Build the most reliable, scalable customer service backend, with a desk so simple that one VA can handle 500+ tickets a day across all stores and countries. Every reply should be effective, fast and simple, while protecting the company and its profits and keeping chargebacks and returns down.

---

## Current state on `main` (verified Dec 21, 2026 at `734d159`; re-check after pulling)
- Code: `server/cs/` (gmail, inbox, run, schedule, spam, identify, policy, draft, claudeQueue, send, qa, workflow, autoSend, scheduledSend, macros, context, routes, schema) and `src/cs/` (`SupportPage.jsx`, `SupportSettings.jsx`, `QaDashboard.jsx`). Docs: `docs/cs/PLAYBOOK.md`, `docs/cs/CLAUDE_DRAFT_WORKER.md`.
- The desk exists at `#support` (sidebar Support group: Queue, Settings) and the Command Center links to it. Desktop is three columns (list, conversation, context); mobile stacks them. Default tab is "Needs review".
- **Production has 0 tickets because Gmail is not connected.** `GET /api/cs/stores` returns `gmail_client_set: false`, so the Gmail OAuth client keys are not set on the server and "Connect Gmail" is disabled. Every daily run fails with "Gmail is not connected for this store." The Support page shows "Last run …" but not why it failed, so the desk just looks empty.
- Only Adler House (`support@adlerhouse.co`, the shared mailbox) and Adler Bay (`support@adlerbay.com`, an alias on it) are set up for support. Urban Parker and Ava Greene (German) are not.
- Drafting: new tickets wait for Claude (`pending_claude`); Vertex/Gemini drafts any ticket still waiting after 30 minutes; Regenerate and moving a ticket always use Vertex/Gemini. Per-store "Claude drafts" checkbox. There is no Grok option, and Grok Bot usage is not used by CS.
- Already built and to be reused: full thread view, side-by-side original/English translations, editable draft with model/source badge and QA result, Regenerate with a one-line instruction, Queue for Claude with an instruction, macros, context panel with customer history, Shopify order + admin link, payment/fulfilment, dispute flag, items, totals, refunded amount, tracking link, shipped/delivered dates, copyable supplier WhatsApp note, QA dashboard (handled, median first reply, SLA hit, edit rate, escalation rate), per-store settings, MCP `cs_list_pending_drafts`, `cs_submit_draft`, `cs_daily_snapshot`.
- Gaps: no single "open until we reply" two-column view; no refund/cancel actions; no conversation to revise a draft; supplier note is copy-only; no way for the CS manager bot to change settings or playbook memory; no refund or partial-refund metrics; no live waiting time per ticket; few MCP tools; the empty desk gives no reason.

---

## Part A — Show why the desk is empty (small, do first)
- On `#support`, when the mailbox is not connected or the last run failed, show one clear line at the top, e.g. "Gmail isn't connected, so no emails are coming in." with the reason and a link to Support → Settings. If the OAuth client keys are missing, say "Gmail connection isn't set up on the server yet."
- Show the connected mailbox, last successful check time, and a "Check now" button (runs the existing inbox sync; safe, read-only toward customers).
- Do not add or change any secret. Connecting Gmail stays a setup step done by the owner.

## Part B — Two-column desk, open tickets first
- Replace the three-column desktop layout with **two columns**: left = ticket list, right = the open ticket. Keep it compact.
- **Default view: Open** = every ticket waiting for our reply (customer wrote last, or a new email, and we have not replied since), across all stores, oldest first. A ticket leaves Open when our reply is sent, when it is closed/spam, or while snoozed. A customer reply brings it back.
- Each list row: store name (small coloured tag or initials), customer name, subject or one-line preview, **waiting time** ("3h", "2d", red when past the store SLA), and a small status dot (draft ready / drafting / needs manager / escalated). Nothing else.
- Top of the list: search, a store filter, and a small menu for the other views (Snoozed, Scheduled, Escalated, Spam, Closed, All). Move the old tabs and filters behind that menu so the default screen is clean.
- Right column, top to bottom:
  1. Header: customer, store, order number, waiting time.
  2. Conversation: the full thread. For non-English mail show the English translation under each customer message (toggle to hide).
  3. Order card (compact): items, total, payment and fulfilment status, tracking number + latest status + link, delivered date, previous refunds, open dispute/chargeback flag, link to Shopify admin. If no order was found, say so and offer a search by order number or email.
  4. Our reply: editable draft, with its English back-translation under it for non-English stores. Buttons: **Send**, **Revise** (Part C), and a small "More" menu (Snooze, Send later, Escalate, Spam, Move store, Macros, Close).
  5. Actions row: Refund options (Part D) and Supplier note (Part E), only shown when relevant.
- Keyboard for speed: `j`/`k` or arrows move through tickets, `e` edits the reply, `Cmd/Ctrl+Enter` sends, `r` focuses Revise, `Esc` back to list. After Send, jump to the next open ticket automatically.
- **Mobile:** one column. List first; tapping a ticket opens it full screen with a back button. The reply box and Send stay reachable (sticky bottom bar). Order info collapses into a tap-to-expand card.
- Keep the existing Support settings and QA pages reachable; don't delete features, just hide rarely used ones behind menus.

## Part C — Revise the reply by chatting
- Under the draft, a small chat box: "Tell me what to change…" The VA types e.g. "oh no, say this instead" or "offer 40% and mention customs". The draft is rewritten in place, keeping the store language, tone and signature. Show the previous version with one-click **Undo**.
- Keep the chat history per ticket so follow-up instructions build on the last version.
- **Drafting source setting** (Support → Settings, global with per-store override): **Claude (my Claude usage)** = default, puts the revision in the Claude queue and shows "Waiting for Claude…" with the existing 30-minute Gemini fallback; **API (Gemini)** = rewrites immediately through the existing Vertex/Gemini client; **Auto** = Claude, falling back to the API after the fallback time. Add a third option **Grok Bot** only if the server already has a Grok/xAI model client; otherwise leave it out and note it in the summary. Show which source wrote each draft.
- For Claude revisions, extend `cs_list_pending_drafts` to include the revise instruction and the current draft, and `cs_submit_draft` to replace the draft as a new version.
- Translation: when the draft changes, refresh its English back-translation.

## Part D — Refund and order actions (human-confirmed)
- In the ticket, show the refund options the playbook suggests for this case (e.g. 30% partial refund, 50% partial refund, full refund, cancel unfulfilled order), with the amount in the store currency.
- Clicking one opens a confirmation with the exact amount; only after **Confirm** does it call Shopify (refund create, or order cancel). Record who did it, when, amount, type (partial / full / cancel) on the ticket, and add an internal note.
- Manager-only for full refunds and cancellations if roles exist; VA can do partial refunds up to the store's ladder unless settings say otherwise. Make the limit a setting.
- If Shopify is not connected or the call fails, show the error and change nothing. Never refund twice: block if the same ticket already has that refund.
- Track partial-refund offers and outcomes: when a reply offers 30% or 50%, record the offer; mark accepted when the customer agrees or the partial refund is issued, declined when the customer refuses or asks to return. Allow the VA to mark the outcome by hand.

## Part E — Supplier message
- When the case needs the supplier (urgent cancel before shipping, stuck parcel over 21 days, damaged/wrong/missing item claim), show a ready **Supplier message** in the existing format (store, order, tracking, item/variant, action needed, details), generated in English, with **Copy**.
- Add an optional per-store supplier WhatsApp number/contact in settings. If set, show **Open in WhatsApp** using a `https://wa.me/<number>?text=<encoded message>` link. Do not build a WhatsApp API integration and never send automatically.
- Let the VA mark "Sent to supplier" and "Supplier replied" so escalations can be tracked.

## Part F — Edge cases
Make sure these are classified and drafted per the playbook, and flagged clearly in the list when a manager is needed: chargeback threat, open chargeback, damaged/wrong/missing item, lost parcel or stuck over 21 days, customs hold, failed delivery, delivered but not received, cancel/address change before and after shipping, return outside 30 days, prepaid label request, exchange, duplicate emails from the same customer (group into the same ticket when the thread matches; otherwise show "Other open tickets from this customer"), customer replies after we replied, emails with no order found, multiple orders, VIP/high-value orders, legal/BBB threats, angry customers, attachments/photos (show them), auto-replies and spam. Add tests for classification and flags.

## Part G — Settings and playbook memory through the CS manager
- Store the playbook as editable data (a `cs_playbook_rules` table or settings rows) seeded from `docs/cs/PLAYBOOK.md`, with global rules and optional per-store overrides. Drafting (Claude and Gemini) reads the stored rules, falling back to the file.
- Add a change log: who changed what, old value, new value, when. Every settings or playbook change is logged, and can be undone from the log.
- MCP tools (same connector, same auth) for the CS manager bot, Claude and Grok Bot:
  - `cs_get_settings`, `cs_update_settings` (per store: language, agent name, return address, SLA hours, drafting source, ladder percentages, refund limits, supplier contact)
  - `cs_get_playbook`, `cs_update_playbook_rule` (add/edit/disable a rule; logged)
  - `cs_list_changes` (the change log)
  - `cs_list_tickets` (compact: id, store, status, waiting time, intent, flags), `cs_get_ticket` (thread, translations, draft, order summary)
  - `cs_revise_draft` (queue or apply a revision instruction; never sends)
  - `cs_metrics` (Part H)
- **No MCP tool may send an email, issue a refund, or cancel an order.** Those stay human clicks in the desk.
- Keep tool payloads compact to save usage.

## Part H — Simple metrics
One small metrics strip at the top of the desk (today / 7 days / 30 days, all stores or one store), plus the existing QA dashboard. Keep it to a few numbers:
- Open tickets now, and the oldest waiting time.
- Average and median first response time.
- Refunds: count and amount, and refund amount as a % of revenue per store (use existing order/revenue data from the metrics or P&L modules; if revenue is unavailable, show "—").
- Partial-refund acceptance rate (accepted ÷ offered).
- Returns started, chargebacks/disputes opened, escalations to manager, and share of drafts sent without edits.
- Per VA if agents exist.
Pull refunds from Shopify refund data for the stores where available, combined with refunds issued from the desk, without double counting.

## Part I — Scale and reliability
- Inbox sync must be safe to run repeatedly (no duplicate tickets or messages), recover from Gmail errors, and keep going if one store fails.
- Any store added later can be set up for support from settings (support email or alias on the shared mailbox, language, currency, agent name, return address), with no code change. Include Urban Parker and Ava Greene (German) as stores that can be enabled this way; do not enable them automatically.
- Keep list queries fast for thousands of tickets (indexes, pagination).
- Show drafting failures clearly on the ticket with a Retry.

## Tests (add `test/r99-cs-desk.test.js`, mocks only)
1. Open view returns only tickets waiting for our reply; sending, closing, spam and snooze remove them; a customer reply brings them back; oldest first; store filter.
2. Waiting time and SLA-late flag computed correctly.
3. Disconnected Gmail / failed last run produces the banner reason.
4. Revise chat: instruction rewrites the draft as a new version, keeps language and signature, undo restores, history kept; drafting source Claude queues it, API rewrites via mocked model, fallback works.
5. Non-English draft revision refreshes the English back-translation.
6. Refund confirm calls mocked Shopify once, records amount/type/user; failure changes nothing; duplicate blocked; VA limit enforced.
7. Partial-refund offer recorded; accepted/declined outcomes; acceptance rate.
8. Supplier message format; wa.me link only when a number is set; never auto-sent.
9. Edge-case classification and manager flags.
10. Playbook rules stored, seeded, read by drafting, changes logged and undoable.
11. MCP tools listed above exist, update settings/playbook, and none can send, refund or cancel.
12. Metrics: response times, refund count/amount/% of revenue, acceptance rate.
13. Repeated sync creates no duplicates.
14. Existing tests still pass.

## Done-when checklist
- [ ] The desk says clearly when Gmail isn't connected or a sync failed, and shows last successful check and Check now.
- [ ] Two-column desk: left Open tickets across stores with waiting time, right the ticket with conversation + translations, order + tracking, editable reply + translation, Send, Revise chat, refund options, supplier note.
- [ ] Mobile shows the list, then the ticket full screen with back and a sticky Send bar.
- [ ] After Send, the next open ticket opens.
- [ ] Revise by chat works, with undo, and respects the drafting source setting (Claude usage / API / Auto).
- [ ] Refunds and cancellations only happen after a human confirmation and are recorded.
- [ ] Supplier message ready to copy, with optional WhatsApp link.
- [ ] CS manager / Claude / Grok Bot can read and update settings and playbook through MCP, with a change log; no MCP tool sends or moves money.
- [ ] Metrics strip shows open count, oldest wait, average response time, refunds count/amount/% of revenue, partial-refund acceptance.
- [ ] `TZ=UTC npm test`: no new failures (known env-dependent tests: "candidate to job fails clearly when Shopify is not connected", go-live blocked without token, and the R85 setup test when `META_ACCESS_TOKEN` is set). `npm run build` succeeds. Restore any `tmp/*.png` dirtied by tests (`git checkout -- tmp/`).
- [ ] Commit on `r99-cs-desk`, `git push -u github r99-cs-desk`, stop and reply with a short summary ending in **"pushed"**. Never merge, never touch `main`, `.env` or deploy.
