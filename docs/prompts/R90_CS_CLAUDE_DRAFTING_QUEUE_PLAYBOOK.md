# R90 — Customer Support: Claude drafting queue, playbook integration, translations

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r90-cs-claude-drafting-queue`.
- Push only that branch: `git push -u github r90-cs-claude-drafting-queue`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens, `MCP_TOKEN`, OAuth tokens or passwords. Never touch deploy config, Dockerfile, Railway or env settings.
- No real Gmail, Shopify, Vertex or Gemini calls. Tests use mocks only (`SUPPORT_MOCK`). Never send an email, never run the support run against production.
- Send safety (do not break): only `POST /cs/tickets/:id/approve-send` and `POST /cs/tickets/bulk-send` send mail, both human clicks, both through `send.js` `sendTicket`, both only for `approved` / `qa_approved` tickets. Money actions (`offer_partial_refund_30`, `offer_partial_refund_50`, `issue_refund`, `cancel_order`) and risk ≠ none still go to `qa_hold` and need the second click with `qa_confirm: true`. A stale `edited_body` only counts for the draft it was made on. No Shopify writes. `admin@moarbrands.com` is never used, read or connected; support mail is `support@adlerhouse.co` (with the `support@adlerbay.com` alias).
- Drafting only: nothing in this build sends, approves, marks spam or changes a money decision. The policy engine (`server/cs/policy.js`) still decides intent, offer and action.
- Surgical changes. Additive DB changes only (`addColumnIfMissing`, new tables). Stop after pushing.

## Goal
The CS desk (CS-V2, merged Dec 13) drafts with Gemini 2.5 Flash using hardcoded templates. The owner's own customer-support playbook is not used, non-English stores (German) are not supported, and there are no English translations for the VA. Build:
1. `docs/cs/PLAYBOOK.md`: the owner's playbook, used by both Claude and the Gemini fallback.
2. A Claude drafting queue: new tickets wait for a Claude session, which pulls them with full context and posts drafts back through token-protected MCP tools (and admin REST endpoints).
3. A 30-minute Gemini fallback so no ticket sits without a draft.
4. Multi-language store locales (`de-DE`, `fr-FR`, `es-ES`, `nl-NL`, `it-IT`) and English translations of the customer's email and the draft, shown in the desk.
5. Desk badges: **Drafted by Claude**, **Drafted by Gemini**, **Waiting for Claude…**, plus a **Queue for Claude** button.

## Current code on main (verify line numbers after pulling, then build)

### Backend (`server/cs/`)
- `schema.js`: `ensureCsSchema` + `migrateV2`; `addColumnIfMissing(db, table, column, ddl)` (~157). Tables `cs_stores` (incl. `agent_name`, `signature`, `return_address`, `delay_code` default `THANKS15OFF`, `locale` default `en-US`, `display_name`, `mailbox_slug`), `cs_tickets` (status, intent, intent_source, confidence, risk, action_type, action_json, order_facts_json, reply_to…), `cs_messages`, `cs_drafts` (`version, body, model, prompt_version, qa_ok, qa_reasons, is_mock`), `cs_reviews`, `cs_notes`, `cs_events`.
- `run.js`: `runMailbox` triages, looks up the order, calls `decide`, then `writeDraft` (~311-346), which calls `draftReply` and inserts into `cs_drafts`, then sets ticket status `escalated | needs_info | drafted`. `redraftTicket` (~348) is used by redraft and move. Noise goes to `spam`/`closed` before drafting.
- `draft.js`: `draftReply` calls Vertex, then Gemini (`gemini-2.5-flash`), runs `qaDraft`, and falls back to `renderFallback` templates. Mock mode returns templates.
- `prompts.js`: `PROMPT_VERSION = 'v2'`; `buildSystemPrompt(store)` (~47), `buildUserPrompt` (~80), `STYLE_RULES` (~30-40) ends with `Never use: … "THANKS15" …`; `localeRule` (~45) returns UK or US only.
- `qa.js`: already blocks bare `THANKS15` with `/\bTHANKS15\b(?!OFF)/` and allows `THANKS15OFF`; bans `recent personnel changes`, `Alder House`, etc.; checks US/UK spelling only for `en-GB` / `en-US`.
- `routes.js`: `mountCs(api, db, …)` (~107) on the admin-gated `/api` router (`api.use(requireAdmin)` in `server/app.js`). `LOCALES = new Set(['en-US', 'en-GB'])` (~28), checked at ~432. `GET /cs/tickets/:id` (~178) returns `{ ticket, messages, draft, drafts, reviews, notes, store, sla }`. `POST /cs/tickets/:id/redraft` (~243). `GET /cs/summary` (~124).
- `context.js`: `GET /cs/tickets/:id/context` returns `supplier_note` from `buildSupplierNote` (`macros.js` ~63).
- `schedule.js`: daily run + polling every `SUPPORT_POLL_MINUTES` (default 15). No-op when `NODE_ENV === 'test'`.
- `send.js`: `sendBody` sends the latest draft, or the approved `edited_body` made on that draft. `gmail.js` ~210 sends `text/plain`.
- `names.js`: one random female first name per store, stored; `defaultSignature` = `"<agent> | <Store> Customer Support"`.

### Claude connector (`server/mcp/index.js`)
- Stateless Streamable HTTP MCP at `POST /mcp/<token>`; token = `MCP_TOKEN` in the URL path; off (404) when unset or < 32 chars; wrong token → 404. 18 tools registered in `registerTools(server, db, opts)` with `server.tool(name, description, zodShape, handler)`; results via `ok()` / `err()`. All current tools are for AI Picks / drafts; none are CS.

### Frontend (`src/cs/`)
- `SupportPage.jsx`: 3-pane desk. `Conversation` (~441) renders thread + notes, draft meta line `Draft v{n} · {model} · QA …` (~548), macros, editor, Regenerate (instruction), Approve & Send, Approve, Regenerate, Reject, Escalate, Spam. `ContextPane` (~608) shows order, history and supplier note.
- `SupportSettings.jsx`: locale `<select>` with only en-US / en-GB, in the store card (~193) and Add store (~267).

## Build

### 1. Playbook in the repo
- Create `docs/cs/PLAYBOOK.md` with the full playbook text in **Appendix A** below, verbatim (drop only the YAML front matter), then add one short section at the top titled **App overrides (read first)**:
  1. The store's saved settings win over the playbook defaults: agent name, signature, return address, refund policy URL, delay code, currency, locale. (Seeded return addresses differ per store, e.g. Adler House.)
  2. `THANKS15OFF` is the correct delay code. Never write bare `THANKS15`.
  3. Never write "recent personnel changes" (one playbook template contains it; the app QA rejects it). Apologise for the delay without giving a cause.
  4. Never invent dates or timeframes ("Expected arrival: [Timeframe]" only if the facts give one).
  5. Emails are sent as plain text, so write the italic store line with asterisks: `*Adler House Customer Support*`.
  6. Drafts are for human approval only. Never send, refund or promise an action a human has not approved.
  7. Flags like `[ESCALATE: …]`, `[HIGH RISK: …]` and the `[SUPPLIER WHATSAPP DRAFT]` block never go inside the customer email; return them as `needs_manager`, `manager_reason` and `supplier_note`.
- Create `server/cs/playbook.js`: `loadPlaybook()` reads `docs/cs/PLAYBOOK.md` once (cache by mtime), returns the text; if the file is missing, returns `''` and logs one line. The Dockerfile copies the whole repo, so `docs/` exists in production.
- Gemini fallback uses the playbook: in `buildSystemPrompt`, append the playbook text under a heading `PLAYBOOK (follow it; App overrides and DECISION win on conflict)`. Bump `PROMPT_VERSION` to `'v3'`. Change the STYLE_RULES line to `Never use bare "THANKS15" (the delay code is THANKS15OFF)`. Replace `Sign off with exactly the store signature line…` with the two-line playbook sign-off: agent first name, then `*<Store Name> Customer Support*` (German: `*<Store Name> Kundenservice*`).
- Keep the policy engine as the decision maker: the DECISION block (offer, amount, action) still overrides playbook wording.

### 2. Queue state (additive migration `migrateR90` in `schema.js`)
- `cs_tickets`: `draft_status TEXT` (`pending_claude | drafted | failed | NULL`), `claude_queued_at TEXT`, `claude_claimed_at TEXT`, `claude_request TEXT` (`new | manual | redraft`), `claude_instruction TEXT`, `customer_language TEXT`, `customer_translation_en TEXT`, `claude_is_spam INTEGER`, `needs_manager INTEGER NOT NULL DEFAULT 0`, `manager_reason TEXT`, `claude_supplier_note TEXT`.
- `cs_drafts`: `draft_source TEXT` (`claude | gemini | template | mock | human`), `draft_translation_en TEXT`.
- `cs_stores`: `claude_drafting INTEGER NOT NULL DEFAULT 1` (per-store switch, editable in Support → Settings).
- Backfill existing drafts: `draft_source` = `mock` when `is_mock = 1`, `template` when `model = 'template-fallback'`, else `gemini`. Existing tickets keep `draft_status = NULL` (treated as drafted).

### 3. Enqueue instead of drafting immediately
- Add `server/cs/claudeQueue.js` with `enqueueForClaude`, `listPendingForClaude`, `submitClaudeDraft`, `runClaudeFallback`, `queueForClaudeManually`.
- In `writeDraft` (`run.js`), when the ticket's store has `claude_drafting = 1` and Claude drafting is enabled globally (`SUPPORT_CLAUDE_DRAFTS` unset or `1`; `0` = old behaviour): do **not** call Gemini. Save the decision and facts on the ticket as today, set `draft_status = 'pending_claude'`, `claude_queued_at = now`, `claude_request`, and log a `cs_events` row `claude_queued`. Ticket status stays the decision status (`drafted | needs_info | escalated`).
- When a customer replies on an existing thread (reopen), queue again.
- Mock mode (`SUPPORT_MOCK`): keep today's mock drafts, mark `draft_source = 'mock'`, and do not queue (tests and sample mail stay deterministic). Add a test-only way to exercise the queue (e.g. pass `{ claudeQueue: true }` or set env in the test) so queue tests can run.
- Manual: `POST /api/cs/tickets/:id/queue-claude` with optional `{ instruction }` (≤ 300 chars, style only). Allowed only when the ticket is not `sent`, `closed` or `spam`. Sets `pending_claude`, `claude_queued_at = now`, `claude_request = 'manual'`, stores the instruction. Never sends anything. The existing Regenerate button keeps working as a Gemini redraft.

### 4. Pull and submit
- `listPendingForClaude({ store?, limit = 20 })` returns tickets with `draft_status = 'pending_claude'`, oldest first, each with:
  - `ticket_id`, `store_slug`, `status`, `subject`, `customer_name`, `customer_email`, `last_inbound_at`, `claude_queued_at`, `claude_request`, `reviewer_instruction`
  - `thread`: messages oldest first `{ direction: 'in'|'out', from, sent_at, body }` (cap each body at 6,000 chars, whole thread at 20,000)
  - `order`: the stored `order_facts_json` (found, order number, items, totals, currency, fulfillment, tracking, delivered_at, refunds, dispute flags) or `{ found: false }`
  - `decision`: intent, action_type, action (offer %, amount), risk, template_key, reason, allowed — Claude writes words only and must not change the offer
  - `store`: display name, locale/language, currency, agent name, signature, return address, refund policy URL, ships-from statement, delay code and %
  - `current_draft`: latest draft body and source, if any
  - plus top-level `playbook` (the `docs/cs/PLAYBOOK.md` text) and `instructions`: reply in the store/customer language; for non-English, fill `customer_translation_en` and `draft_translation_en`; two-line sign-off; never send.
  - Mark pulled rows `claude_claimed_at = now` (claim only; they stay pending until submitted or fallback).
- `submitClaudeDraft(ticketId, payload)` accepts `{ body, intent?, is_spam?, confidence?, customer_language?, customer_translation_en?, draft_translation_en?, needs_manager?, manager_reason?, supplier_note? }`.
  - `body` required, trimmed, 1–8,000 chars. Reject bodies containing unresolved `{{…}}` placeholders or leftover `[Name]` / `[Order Number]` style brackets.
  - Insert a new `cs_drafts` version with `draft_source = 'claude'`, `model = 'claude'`, `prompt_version = 'v3'`, `draft_translation_en`; run `qaDraft` and store `qa_ok` / `qa_reasons` (QA flags never block saving).
  - Store translations, `customer_language`, `claude_is_spam`, `needs_manager`, `manager_reason`, `claude_supplier_note` on the ticket. `intent` from Claude is stored only when the policy intent is `OTHER` (`intent_source = 'claude'`); otherwise keep the policy intent. `is_spam` only sets the flag for the VA; never change status to `spam`.
  - Set `draft_status = 'drafted'`, log `claude_drafted`. Do not change ticket status except: never move approved/sent tickets.
  - Guards: 404 unknown ticket. 409 if the ticket is `sent`, `closed` or `spam`. 409 if the ticket is `approved`, `qa_approved` or `qa_hold` (a human already approved). 409 if a human edited the current draft (an approve review with `edited_body` on the latest draft). 409 if the latest draft is already `claude` and was created after `claude_queued_at` (duplicate submit).
  - Late submit after Gemini fallback: allowed only if the latest draft is `gemini` or `template` and no human edited or approved it; then the Claude draft becomes the new latest version.

### 5. Token-protected access for Claude
- **MCP (primary, for claude.ai / Claude sessions with the MOAR Desk connector):** register two tools in `server/mcp/index.js`:
  - `cs_list_pending_drafts` — `{ store?: string, limit?: number (1–50) }` → `listPendingForClaude`.
  - `cs_submit_draft` — `{ ticket_id, body, intent?, is_spam?, confidence?, customer_language?, customer_translation_en?, draft_translation_en?, needs_manager?, manager_reason?, supplier_note? }` → `submitClaudeDraft`; return its result or a clear error.
  - No MCP tool may send, approve, mark spam or change settings. Existing 18 tools unchanged.
- **REST (admin-gated, same `/api` router):** `GET /api/cs/claude-queue?store=&limit=` and `POST /api/cs/claude-queue/:ticketId/draft`, same functions and status codes. Also `GET /api/cs/claude-queue/status` returning `{ enabled, fallback_minutes, pending, drafted_by_claude_24h, fallback_24h }` for the desk header.

### 6. 30-minute Gemini fallback
- `runClaudeFallback(db, { now })`: for each ticket with `draft_status = 'pending_claude'` and `claude_queued_at` older than `SUPPORT_CLAUDE_FALLBACK_MINUTES` (default 30, min 5), write the Gemini draft through the existing `draftReply` (now with the playbook) as a new draft version with `draft_source = 'gemini'` (or `'template'` when the template fallback was used), then set `draft_status = 'drafted'` and log `claude_fallback`.
- Never overwrite: if a Claude draft arrived after `claude_queued_at`, or a human edited/approved the ticket, or the ticket is `approved`, `qa_approved`, `qa_hold`, `sent`, `closed` or `spam`, skip it and just clear/keep `draft_status` sensibly.
- Run it every 5 minutes from `startCsScheduler` (not in tests), and also at the start of each poll/run. Idempotent.
- For non-English stores, the Gemini fallback should also return English translations when possible: ask for JSON `{ body, customer_translation_en, draft_translation_en }` for non-English locales only; if parsing fails, keep the text as the body and leave translations empty. English stores keep today's plain-text output.

### 7. Languages and translations
- `LOCALES` becomes `en-US`, `en-GB`, `de-DE`, `fr-FR`, `es-ES`, `nl-NL`, `it-IT`. Add the same options to both locale selects in `SupportSettings.jsx` (label the field "Language").
- `localeRule(store)`: UK and US rules as today; `de-DE` → "Write in natural German, polite Sie."; other languages → "Write in natural <language>."
- QA spelling checks apply only to `en-GB` / `en-US`; skip them for other locales.
- A ticket counts as non-English when the store locale is not `en-*`, or `customer_language` is set and not English.
- `GET /cs/tickets/:id` returns the new ticket fields and each draft's `draft_source` and `draft_translation_en`. `GET /cs/tickets` rows include `draft_status`, `draft_source` and `needs_manager` for list badges.

### 8. Desk UI (`src/cs/SupportPage.jsx`)
- Badge on the list row and in the draft meta line:
  - **Waiting for Claude…** when `draft_status = 'pending_claude'` (show minutes left until fallback).
  - **Drafted by Claude** when the latest draft's `draft_source = 'claude'`.
  - **Drafted by Gemini** when `gemini` or `template`.
  - **Needs manager** chip when `needs_manager = 1`, with `manager_reason` as tooltip; **Claude: looks like spam** chip when `claude_is_spam = 1`.
- **Queue for Claude** button next to Regenerate (and in the empty state while waiting). Optional instruction box reusing the Regenerate input. Disabled for sent/closed/spam tickets.
- While waiting and there is no earlier draft, show "Waiting for Claude… Gemini takes over after N min." instead of an empty editor; if an earlier draft exists, keep showing it.
- Non-English tickets: a collapsible **English translation** panel above the thread showing "Customer (English)" (`customer_translation_en`) and, under the editor, "Draft (English)" (`draft_translation_en`). Hide the panel for English tickets. Mobile: stacked, collapsed by default.
- If Claude returned a `claude_supplier_note`, show it in the context pane's Supplier note card (with Copy) instead of the generated one.
- Auto-refresh the open ticket every 30 s while it is waiting for Claude, so the draft appears without a reload.
- Keep all existing buttons, keyboard shortcuts and send confirmations exactly as they are.

### 9. Worker instructions
- Create `docs/cs/CLAUDE_DRAFT_WORKER.md`: short steps for a Claude session to drain the queue once: call `cs_list_pending_drafts`, for each item follow the playbook and the decision, then call `cs_submit_draft` with the body and translations; never send; report counts. Include the one-line start for the owner: `Use the MOAR Desk connector: list pending support drafts, draft each one with the playbook, and submit them.` Note that scheduled draining (a routine) is set up separately by Tony.

## Tests (add `test/r90-cs-claude-queue.test.js`)
- Migration is additive and idempotent; existing drafts get `draft_source` backfilled.
- New ticket on a Claude-enabled store → `pending_claude`, no Gemini call (spy on fetch), decision and facts saved.
- `SUPPORT_CLAUDE_DRAFTS=0` or store `claude_drafting = 0` → Gemini drafts immediately as before.
- `listPendingForClaude` returns thread, order facts, decision, store persona/language and the playbook text; marks `claude_claimed_at`.
- `submitClaudeDraft` saves a `claude` draft version, translations, flags; QA runs; ticket `draft_status = 'drafted'`; nothing is sent (fake Gmail counts 0 sends).
- Submit guards: 404, 409 for sent/closed/spam, approved/qa_hold, human-edited draft, duplicate submit; late submit replaces an untouched Gemini fallback but not a human edit.
- Fallback: pending ticket older than 30 min → Gemini draft with playbook in the system prompt; younger than 30 min → untouched; `SUPPORT_CLAUDE_FALLBACK_MINUTES` respected; never overwrites Claude or human-edited drafts; idempotent.
- `THANKS15OFF` passes QA; bare `THANKS15` is flagged; Gemini prompt no longer bans `THANKS15OFF`.
- `de-DE` accepted by store update and Add store; `xx-XX` rejected; translations stored and returned by ticket detail; non-English Gemini JSON parsing fallback.
- MCP: `cs_list_pending_drafts` and `cs_submit_draft` registered; wrong MCP token still 404; MCP tools cannot send.
- REST queue endpoints require admin.
- Existing send safety tests (`cs-routes`, `cs-v2`) still pass: money/risk still held for QA, approve-send still needs `qa_confirm`.
- Run `TZ=UTC npm test` and `npm run build`. If `META_ACCESS_TOKEN` is set in the shell, rerun with `env -u META_ACCESS_TOKEN`. Ignore only the known pre-existing failures: "candidate to job fails clearly when Shopify is not connected", "go live blocked without token even with test", and the R85 setup test that fails when META_ACCESS_TOKEN is set. Restore any `tmp/*.png` changed by tests; do not commit them or `dist`.

## Done when
- [ ] `docs/cs/PLAYBOOK.md` holds the full playbook plus App overrides; Gemini fallback prompt includes it; `PROMPT_VERSION = 'v3'`.
- [ ] New tickets on Claude-enabled stores wait as `pending_claude` with full context available to Claude.
- [ ] MCP tools `cs_list_pending_drafts` / `cs_submit_draft` and admin REST `/api/cs/claude-queue` work, token/admin protected, and can never send.
- [ ] After 30 minutes (configurable) without a Claude draft, Gemini drafts with the playbook; Claude and human drafts are never overwritten.
- [ ] `de-DE`, `fr-FR`, `es-ES`, `nl-NL`, `it-IT` selectable; English translations stored and shown on non-English tickets.
- [ ] Desk shows Waiting for Claude… / Drafted by Claude / Drafted by Gemini, Needs manager, and a Queue for Claude button.
- [ ] `THANKS15OFF` allowed, bare `THANKS15` blocked.
- [ ] All send safety unchanged; `admin@moarbrands.com` untouched.
- [ ] `docs/cs/CLAUDE_DRAFT_WORKER.md` written.
- [ ] Tests (minus known failures) and build pass.
- [ ] Committed, pushed to `github r90-cs-claude-drafting-queue`. STOP and reply "pushed". Do not merge or deploy.

## Appendix A — Playbook text for `docs/cs/PLAYBOOK.md` (verbatim)

````markdown
# Multi-Store Customer Support Playbook

Draft warm, concise, bottom-line-protective customer support replies across all stores (including multi-language stores like German). Always protect company margins (steer toward partial refunds over full refunds, prevent chargebacks, avoid prepaid return labels) while keeping customers genuinely cared for.

---

## 1. Store Directory & Personas

Detect the store from the incoming `To:` address, order prefix, or email text. Never mix store names, currencies, languages, or policy links.

| Store | Domain | Market & Language | Currency | Support Email | Refund Policy URL |
| --- | --- | --- | --- | --- | --- |
| **Adler House** | `adlerhouse.co` | US (American English) | USD | `support@adlerhouse.co` | `https://adlerhouse.co/policies/refund-policy` |
| **Adler Bay** | `adlerbay.com` | UK (British English) | GBP | `support@adlerbay.com` | `https://adlerbay.com/policies/refund-policy` |
| **Urban Parker** | `urban-parker.com` | US (American English) | USD | `support@urban-parker.com` | `https://urban-parker.com/policies/refund-policy` |
| **Ava Greene** | `avagreene.com` | DE (German — polite `Sie`) | EUR | `support@avagreene.com` | `https://avagreene.com/policies/refund-policy` |

- **Any new store:** Infer store name, domain, currency, and language from the `To:` address or Shopify store record.
- **Return address (default unless overridden per store):** `[Store Name] Returns, 998-329 Howe St, Vancouver, BC, V6C 3N2, Canada`
- **Origin & standard timelines:** Company based in Vancouver, Canada; ships from our warehouse in China. Processing takes **1–5 business days** before shipping. Return window is **30 days from delivery**. Customer pays return shipping (no prepaid labels).
- **Goodwill / delay code:** `THANKS15OFF` (15% off next order).
- **Agent persona & signature (locked rule):**
  - Pick **one nice, single-word female first name per store** (e.g., Sahara, Clara, Elena, Hannah, Sophie, Maya, Nora, Chloe) and keep that name consistent for that store (never shuffle names between emails on the same store).
  - Always sign off with the agent's first name on line 1 and the store support label **in italics** on line 2:
    ```
    [Agent Name]
    *[Store Name] Customer Support*
    ```
    (For German stores, use `*[Store Name] Kundenservice*` or `*[Store Name] Customer Support*`.)

---

## 2. Step-by-Step Workflow (Every Incoming Email)

1. **Skip noise first:** If the email is spam, a bounce, an auto-reply, a marketing pitch, or a pure "thank you" with no question, mark `[SKIP — NO REPLY NEEDED]` and stop.
2. **Look up real facts before drafting:**
   - Search Shopify by **order number**, **customer email**, or **tracking number** to get exact order status, items, fulfillment/tracking info, delivery date, order value, and any existing refund/dispute.
   - If a tracking API/tool is connected, pull the latest carrier scan before replying to any shipping/WISMO email.
   - **Never invent** order numbers, tracking numbers, dates, refund amounts, or delivery statuses. If the order cannot be found, ask warmly for the order number.
3. **Classify issue, temperature & tier:**
   - **Tier 1 (Routine — VA approves):** WISMO/tracking, still processing, delivered-not-received (<48h), currency/sizing FAQ, pre-shipment address fix, standard 30% partial-refund offer.
   - **Tier 2 (Manager Escalation — flag clearly):** Chargeback threat, open chargeback, >30% refund request, damaged/wrong/missing item, parcel stuck >21 days, legal/BBB threat, or anything requiring a supplier WhatsApp check.
4. **Apply the exact policy & template below** (do not invent new policies or unauthorized discounts).
5. **Never send automatically or issue refunds automatically** unless explicitly instructed by a human approval step. Always present the draft for approval first.

---

## 3. Translation Rules (German & Non-English Stores)

Whenever the incoming email or store is non-English (e.g., **Ava Greene — German**):
1. Show **Incoming (English Translation):** a concise, accurate English translation of what the customer wrote.
2. Write **Draft Reply (Native Language):** natural, warm, idiomatic native copy (polite `Sie` in German, British spelling for Adler Bay UK) matching the exact simplicity of the templates.
3. Show **Draft Back-Translation (English):** exact English translation of your draft so the owner or English-speaking VA knows word-for-word what will be sent.
4. If the owner or VA gives an edit note in English (e.g., "offer 40% and mention customs"), rewrite directly into natural native language keeping the exact store signature.

---

## 4. Response Strategy & Edge Cases

### Tracking & Shipping
- **No order number (and email lookup misses):** Ask warmly for the order number.
- **Has tracking:** Share tracking number + link and reassure.
- **Still processing:** Set expectation (1–5 business days), promise tracking email once shipped.
- **Marked delivered, not received:** Suggest checking with neighbors/family/building staff and around the delivery area, wait 24–48 hours before escalating.
- **Long delay (in transit):** Apologize sincerely, share tracking link, offer `THANKS15OFF`.
- **Stuck >21 days with no scan / lost parcel:** Reassure customer, flag `[ESCALATE: LOST PARCEL]`, and include a **Supplier WhatsApp Draft** (Section 6).
- **Customs hold / Failed delivery at pickup point:** Use the exact templates below with tracking number and carrier/customs link.

### Returns, Exchanges & Partial-Refund Ladder
Always protect margins in this exact priority order:
1. **30% partial refund (keep the item)** — lead with this first; saves return logistics and most customers accept for convenience.
2. **50% partial refund (keep the item)** — use when the customer pushes back, asks for a prepaid return label, or threatens a chargeback.
3. **Exchange** — fastest path is return + place new order for correct size/item.
4. **Full refund after return** — last resort only; ship to the Vancouver return address; remind that shipping fees are non-refundable and refunds process within 3–5 business days of receipt.

- **Photo friction rule:** For return, wrong-size, or quality complaints, ask for a clear photo of the item + size label (and packaging/shipping label if damaged or wrong item).
- **Outside 30 days from delivery:** Politely decline — no exceptions (unless a clear functionality defect warrants manager review).
- **Never provide prepaid return labels.**

### Damaged, Wrong, or Missing Item
- Apologize warmly, request clear photos of the item, size tag, and shipping label/packaging.
- Offer **30% partial refund** (or **50%** if clearly defective/wrong item) to keep it, or escalate to Manager for replacement.
- Flag `[ESCALATE: DAMAGED/WRONG ITEM]` and attach a **Supplier WhatsApp Draft** so the manager can claim reimbursement from the supplier.

### Chargebacks (Critical)
- **Chargeback THREAT (not filed yet):** Flag `[HIGH RISK: CHARGEBACK THREAT — MANAGER]`. Stay calm, warm, and non-defensive. Immediately offer a fast resolution (e.g., **50% partial refund to keep the item** or immediate return details) to prevent the dispute fee and processor hit.
- **Open Chargeback (already filed):** Neutral, kind, firm — explain we cannot process any return or refund until the open chargeback is resolved. Never sound accusatory.

### Order Modifications & Cancellations
- **Just placed (unfulfilled):** Tell them we've flagged logistics to stop/update it before dispatch; if canceling, warmly ask why (for internal data). Include a **Supplier WhatsApp Draft** if urgent stop is needed.
- **Already shipped:** Explain it's too late to modify; offer return after delivery (customer pays return shipping) or placing a new order.

### General Inquiries
- **Currency confusion:** Explain prices are listed in `[Store Currency]` at checkout and the difference comes from their bank/card provider's conversion rate.
- **Size label looks wrong (e.g., tag says M, ordered XS):** Explain international-to-local sizing conversion per our size chart; offer return/exchange if it doesn't fit.
- **Where does it ship from?** Honest and confident — company based in Vancouver, Canada; ships directly from our warehouse in China to keep quality accessible and affordable.

---

## 5. Tone & Style Rules

- Simple, direct, warm, human — never robotic, stiff, or defensive.
- Short sentences. Zero fluff.
- No bullet points unless the template uses them (like the 3 return options).
- Avoid "I hope this message finds you well" except where it naturally fits a friendly ask or delay apology.
- Mirror the exact vocabulary and rhythm of the templates below.
- If a situation genuinely has two meaningfully different paths (e.g., soft vs. firm), provide `Option A:` and `Option B:` back-to-back. Otherwise, give one clean draft.

---

## 6. Supplier WhatsApp Escalation Draft (Only When Needed)

When a ticket requires pinging a China/1688 supplier (urgent cancel before ship, wrong/damaged item claim, or parcel stuck >21 days), append a short copy-pasteable block below the email draft:

```
[SUPPLIER WHATSAPP DRAFT]
Store: [Store Name] | Order: #[Order Number]
Tracking: [Tracking Number or "Not shipped yet"]
SKU / Variant: [Item + Variant]
Action needed: [Stop shipment / Check stuck parcel / Claim refund for wrong or damaged item]
Details: [1-line summary + "Customer photo attached" if available]
```

---

## 7. Core Templates (Adapt `[Name]`, `[Store Name]`, `[Agent Name]`, `[Currency]`, `[Policy URL]`)

### Tracking — No order number
> Hi [Name], hope this message finds you well! To assist you further, could you please provide your order number? Once we have it, we'll look into your order status promptly. Looking forward to hearing from you!
>
> Kind regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Tracking — Tracking number available
> Hi [Name], thank you for reaching out! Your order with tracking number [Tracking Number] is currently in transit. You can track your order in real-time here: [Tracking Link]. If you have any questions, feel free to reach out!
>
> Kind regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Tracking — Still processing
> Hi [Name], your order is still being processed and will ship soon. Orders typically take 1–5 business days before shipping. Once shipped, you'll receive a tracking email. Let me know if you need anything else!
>
> Best regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Tracking — Marked delivered, not received
> Hi [Name], we checked your tracking and it shows your order was delivered. Sometimes packages are marked delivered a few hours early. Please check with neighbors, family, or building staff; look around your delivery location (mailbox, front door, back porch); and wait 24–48 hours as couriers sometimes update status before actual delivery. If still missing after 48 hours, let us know and we'll assist further.
>
> Warm regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Tracking — Extreme shipping delay
> Dear [Name], we sincerely apologize for the delay due to recent personnel changes causing a temporary backlog. Your order #[Order Number] has shipped with tracking number [Tracking Number]. Track here: [Tracking Link]. Expected arrival: [Timeframe]. As a token of gratitude, use code THANKS15OFF for 15% off your next order.
>
> Warm regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Tracking — Delay goodwill compensation
> Hi [Name], we sincerely apologize for the delay. To thank you for your patience, here's a 15% discount code: THANKS15OFF for your next purchase. Your order is in transit and expected within the next week. Track here: [Tracking Link]. Let us know if there's anything else we can do!
>
> Best,
> [Agent Name]
> *[Store Name] Customer Support*

### Tracking — Held by customs
> Hi [Name], your order has encountered a delay due to overseas import customs inspection — your parcel is currently held for inspection. Please contact your local customs office as soon as possible; they'll provide instructions for clearance. Tracking number: [Tracking Number]. Customs info: [Customs Website]. We apologize for the inconvenience and appreciate your cooperation.
>
> Warm regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Tracking — Failed delivery / pickup location
> Hi [Name], unfortunately the carrier was unable to deliver your order. Your parcel is now available for pickup at your local logistics center. Please contact [Logistics Provider] as soon as possible to arrange pickup and avoid it being returned. Details: Carrier: [Logistics Provider] | Tracking: [Tracking Number] | Instructions: [Website Link].
>
> Warm regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Modification — Can still cancel
> Hi [Name], I've put in a note to the logistics team to stop the order before it ships. May I ask why you'd like to cancel?
>
> Best regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Modification — Address fix
> Hi [Name], thank you for reaching out — I can fix that for you. Please provide your correct address (and phone number/name if needed) and I'll notify the logistics team!
>
> Best regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Modification — Already shipped
> Hi [Name], unfortunately your order has already been processed and shipped, so we're unable to make modifications. You can wait for delivery then return (return shipping costs apply), or place a new order with correct details. Let us know if we can help!
>
> Best regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Returns — Standard 3 options / Persuading toward 30%
> Hi [Name], I'm sorry to hear it didn't meet expectations. Could you send a photo of the items received (including the size label) so we can understand the issue? If you'd prefer not to return, we'd be happy to offer a 30% partial refund as a goodwill gesture — most customers choose this for convenience. However, if you'd still like to return, send to: [Store Name] Returns, 998-329 Howe St, Vancouver, BC, V6C 3N2, Canada. Refund processed within 3–5 business days of receipt (shipping fees non-refundable).
>
> Warmly,
> [Agent Name]
> *[Store Name] Customer Support*

### Returns — Product not as expected (30% offer)
> Hi [Name], we're sorry your order wasn't what you expected! We can offer a 30% partial refund for you to keep the item, so you don't have to deal with the hassle of returning it. If you'd still like to return it, ship to: [Store Name], 998-329 Howe St, Vancouver, BC, V6C 3N2, Canada. Let us know which option works!
>
> Best,
> [Agent Name]
> *[Store Name] Customer Support*

### Returns — Customer asks for prepaid return label (50% offer)
> Dear [Name], as per our policy, we're unable to provide prepaid return labels — customers are responsible for return shipping. Full policy: [Policy URL]. As an alternative, we'd be happy to offer a 50% partial refund if you'd prefer not to return the item. Let us know how you'd like to proceed!
>
> Best,
> [Agent Name]
> *[Store Name] Customer Support*

### Returns — Outside 30-day window
> Hi [Name], our return policy allows returns within 30 days of delivery. Unfortunately your request was made outside this timeframe. We hope you still enjoy your product — if there are functionality issues, let us know and we'll be happy to help!
>
> Best,
> [Agent Name]
> *[Store Name] Customer Support*

### Exchanges — Fastest way
> Hi [Name], the quickest way is to return the item to [Store Name] Returns, 998-329 Howe St, Vancouver, BC, V6C 3N2, Canada and place a new order for the correct size/product. This ensures fastest receipt. Alternatively, send it back and we'll ship the replacement once received. Let me know how you'd like to proceed!
>
> Best regards,
> [Agent Name]
> *[Store Name] Customer Support*

### General — Currency conversion confusion
> Hi [Name], our prices are listed in [Currency] as shown during checkout. The amount in your local currency varies based on the conversion rate used by your bank or payment provider — this likely accounts for the difference. Let us know if you need further clarification!
>
> Best regards,
> [Agent Name]
> *[Store Name] Customer Support*

### General — Size label conversion
> Hi [Name], the size label shows "[Tag Size]" because it's converted from international sizing to local sizing — the "[Tag Size]" tag corresponds to the "[Ordered Size]" you ordered, per our size chart. If you've tried it and it still doesn't fit as expected, we're happy to assist with a return or exchange. Let us know!
>
> Best regards,
> [Agent Name]
> *[Store Name] Customer Support*

### General — Where does it ship from?
> Hi [Name], [Store Name] is based in Vancouver, Canada. To keep products accessible and affordable, we ship most orders directly from our warehouse in China. We carefully select manufacturing partners to ensure quality, and we stand by everything we sell.
>
> Best regards,
> [Agent Name]
> *[Store Name] Customer Support*

### Chargebacks — Open chargeback
> Hi [Name], I'm sorry the item didn't meet expectations. However, there is currently an open chargeback on this order. We cannot begin the return process until it's resolved. Once cleared, I'll be happy to assist with the return.
>
> Best regards,
> [Agent Name]
> *[Store Name] Customer Support*

````
