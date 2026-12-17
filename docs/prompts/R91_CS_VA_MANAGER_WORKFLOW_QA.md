# R91 — Customer Support #2: VA & manager workflow, assignment, snooze & send-later, side-by-side translations, QA dashboard, optional low-risk auto-send

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r91-cs-va-manager-workflow-qa`.
- Push only that branch: `git push -u github r91-cs-va-manager-workflow-qa`. Never push or merge to `main`.
- Never open `.env`. Never print secrets, tokens, OAuth tokens or passwords. Never touch deploy config, Dockerfile, Railway or env settings.
- No real Gmail, Shopify, Vertex or Gemini calls. Tests use mocks only (`SUPPORT_MOCK`). Never send an email or run the support run against production.
- Send safety (do not break): `sendTicket` (`server/cs/send.js`) stays the only send path. Today it is reached only from `POST /cs/tickets/:id/approve-send` and `POST /cs/tickets/bulk-send` (`server/cs/routes.js`), both human clicks, both only for `approved` / `qa_approved` tickets. Money actions (`offer_partial_refund_30`, `offer_partial_refund_50`, `issue_refund`, `cancel_order`) and risk ≠ none still go to `qa_hold` and need the second click with `qa_confirm: true`. A stale `edited_body` only counts for the draft it was made on. The only new callers allowed are the send-later tick and low-risk auto-send defined below, and both must call `sendTicket` unchanged. No Shopify writes. `admin@moarbrands.com` is never used, read or connected; support mail is `support@adlerhouse.co` (with the `support@adlerbay.com` alias).
- R90 stays intact: Claude drafting queue, `pending_claude`, 30-min Gemini fallback, playbook, MCP tools `cs_list_pending_drafts` / `cs_submit_draft`, translations, locales `en-US, en-GB, de-DE, fr-FR, es-ES, nl-NL, it-IT`.
- Surgical changes. Additive DB changes only (`addColumnIfMissing`, new tables). Stop after pushing.

## Goal
The desk drafts well (R90) but has no team workflow: one shared admin login, no assignment, no snooze, no scheduled send, translations stacked in collapsible panels, and no view of how well drafting and replies perform. Build a compact, enterprise-level VA + manager workflow for many stores:
1. Team members (VA / manager), ticket assignment, and a "Needs manager" queue.
2. Snooze and send-later.
3. Side-by-side translations on non-English tickets.
4. A per-store manager QA dashboard.
5. Claude spam signals as a "Likely spam" bucket, and an off-by-default per-store low-risk auto-send.

## Current code on main 1a18927 (verify line numbers, then build)

### Backend (`server/cs/`)
- `schema.js`: `ensureCsSchema`, `migrateV2`, `migrateR90` (~171-193), `addColumnIfMissing` (~163). R90 added on `cs_tickets`: `draft_status`, `claude_queued_at`, `customer_language`, `customer_translation_en`, `claude_is_spam`, `needs_manager`, `manager_reason`, `claude_supplier_note`; on `cs_drafts`: `draft_source` (`claude | gemini | template | mock`), `draft_translation_en`; on `cs_stores`: `claude_drafting`, `sla_hours`, `timezone` (default `America/Vancouver`), `locale`. `cs_reviews` has `ticket_id, draft_id, role, decision, edited_body, note, reviewer, created_at`. `cs_events` has `ticket_id, store_slug, kind, detail, created_at`.
- `routes.js`: all CS routes are on the admin-gated `/api` router. One shared admin password (`requireAdmin` in `server/app.js`); there are no per-user logins. Routes: `GET /cs/summary` (~126), `GET /cs/tickets` (~143; filters `store, status, intent, action, q, from, to`; rows include `draft_source`), `GET /cs/tickets/:id` (~181), notes (~200-207), `POST /cs/tickets/:id/approve-send` (~219), `/redraft` (~246), `/queue-claude` (~260), `GET /cs/claude-queue/status` (~270), `GET /cs/claude-queue` (~272), `POST /cs/claude-queue/:ticketId/draft` (~276), `/move` (~285), `/approve` (~307), `/reject` (~318), `/spam` (~330), `bulk-approve` (~339), `bulk-send` (~354), `/qa` (~361), `POST /cs/run` (~371), `GET /cs/runs` (~381), stores `GET/POST /cs/stores`, `PUT /cs/stores/:slug` (~410-471). `EDITABLE_STORE_FIELDS` (~20). Helpers `needsQa` (~75), `approveTicket` (~81), `qaDecide` (~94), `holdReason` (~102).
- `send.js`: `SENDABLE = {'approved','qa_approved'}`; `sendTicket(db, ticketId, { adapterFor, mock })`; `sendBody` picks the approved edit made on the latest draft.
- `run.js`: a customer reply on a `closed | sent | spam` ticket within 14 days reopens it (`status = 'new'`, ~223-228). `writeDraft` sets `escalated` when the policy decision says escalate.
- `schedule.js`: 5-minute timers for the Claude fallback (~21) and the daily tick; polling every `SUPPORT_POLL_MINUTES`. No-op when `NODE_ENV === 'test'`.
- `claudeQueue.js`: `submitClaudeDraft` stores `claude_is_spam`, `needs_manager`, `manager_reason`; Claude's `intent` is saved only when the policy intent is `OTHER`.
- `inbox.js`: `computeSla` (~100).

### Frontend (`src/cs/`)
- `SupportPage.jsx`: `PRESETS` (~5-13): Needs review, Ready to send, QA hold, Escalated, Spam, Closed, All. `DraftBadges` (~84-91) shows Waiting for Claude…, Drafted by Claude / Gemini, Needs manager, Claude: looks like spam. `Conversation` (~481); non-English check `isNonEnglish(ticket, store.locale)` (~501); collapsible `<details className="cs3-translation">` for "Customer (English)" (~577-583) and "Draft (English)" (~620-625). `ContextPane` (~689).
- `SupportSettings.jsx`: mailbox cards (~106), per-store cards with locale and `claude_drafting` (~136-147), Add store (~238), Macros (~327).

## Build

### 1. Team members, roles, assignment
- New table `cs_agents`: `id INTEGER PRIMARY KEY, name TEXT NOT NULL, handle TEXT, role TEXT NOT NULL` (`va | manager`), `active INTEGER NOT NULL DEFAULT 1`, `created_at, updated_at`.
- `cs_tickets`: `assigned_to INTEGER` (cs_agents.id), `assigned_at TEXT`.
- Routes: `GET /api/cs/agents` (active first), `POST /api/cs/agents` `{ name, handle?, role }`, `PUT /api/cs/agents/:id` `{ name?, handle?, role?, active? }`. Deactivate instead of delete. Validate role.
- **Working as:** the desk header gets a compact "Working as" picker listing active agents plus "Admin". The choice is stored in `localStorage` (`cs.agent`) and sent as header `X-CS-Agent: <id>` (or omitted for Admin). The server resolves it to a role; Admin and unknown/inactive ids act as admin. This is a workflow role, not a security boundary (everyone shares the admin password); say so in a small hint in Settings.
- `POST /api/cs/tickets/:id/assign` `{ agent_id | null }`. Anyone can assign; log `cs_events` `assigned`.
- `GET /cs/tickets` gains filters: `assigned=unassigned | me | <agent_id>` (me = `X-CS-Agent`), `view=needs_manager | snoozed | likely_spam | scheduled`. Rows include `assigned_to`, assignee name, snooze and schedule fields.
- Settings: a "Team" card listing agents with role and active toggle, add/edit inline.

### 2. Needs manager queue and manager-only actions
- A ticket is "needs manager" when any of: `needs_manager = 1` (Claude, R90), `status = 'escalated'`, `action_type` in (`escalate_dispute`, `escalate_abuse`, `escalate_other`), intent `DISPUTE`, or `manager_escalated = 1` (manual). Add `cs_tickets.manager_escalated INTEGER NOT NULL DEFAULT 0`, `manager_escalated_by INTEGER`, `manager_resolved_at TEXT`.
- `POST /api/cs/tickets/:id/escalate-manager` `{ reason }` (required, ≤ 300 chars): sets `manager_escalated = 1`, `manager_reason`, status `escalated`; log `escalated_manager`. The existing Escalate button becomes "Escalate to manager" with a reason box.
- `POST /api/cs/tickets/:id/resolve-manager` (manager/admin only): clears `needs_manager` and `manager_escalated`, sets `manager_resolved_at`, returns status to `drafted` if it was `escalated`; log `manager_resolved`.
- Manager-only actions (server returns 403 `{ error: 'Manager approval required.' }` for a VA): approving or sending a ticket whose action is a money action, any `qa_hold` approval (`qa_confirm`), resolving manager escalations, the auto-send toggle, and team management. VAs can draft, edit, snooze, assign, escalate, mark spam, and approve/send standard non-money, non-risk replies (these still follow the existing QA-sample hold).
- Desk: a "Needs manager" filter chip with count; manager-only buttons are disabled for VAs with tooltip "Manager approval required".

### 3. Snooze
- `cs_tickets`: `snoozed_until TEXT`, `snoozed_by INTEGER`.
- `POST /api/cs/tickets/:id/snooze` `{ until }` (ISO, must be in the future, ≤ 30 days) and `POST /api/cs/tickets/:id/unsnooze`. Log `snoozed` / `unsnoozed`.
- Presets in the desk: 4 hours, Tomorrow 9:00 (store `timezone`), 3 days, Custom date/time.
- Snoozed tickets (`snoozed_until > now`) are hidden from the active presets and shown under a "Snoozed" chip with the wake time. No background job needed: the list query treats `snoozed_until <= now` as awake.
- Auto-unsnooze: when a new customer message is recorded on a snoozed ticket (in `run.js`, where messages are recorded / reopened), clear `snoozed_until` and log `unsnoozed_reply`.

### 4. Send-later
- `cs_tickets`: `scheduled_send_at TEXT`, `scheduled_by INTEGER`, `scheduled_draft_id INTEGER`.
- `POST /api/cs/tickets/:id/schedule-send` `{ at, edited_body? }`: runs the same approval logic as approve-send **without sending**. If that lands on `qa_hold`, return `qa_hold` and do not schedule (a manager must confirm QA first; after `qa_approved`, scheduling is allowed). Otherwise the ticket is `approved` / `qa_approved`; store `scheduled_send_at`, `scheduled_draft_id` = latest draft id. `at` must be in the future and ≤ 14 days. Manager-only rules from section 2 apply to money actions.
- `POST /api/cs/tickets/:id/cancel-schedule`: clears the schedule, keeps the approved status; log `schedule_cancelled`.
- Background tick every 5 minutes in `schedule.js` (not in tests): for due schedules, if the ticket is still `approved` / `qa_approved` and the latest draft id still equals `scheduled_draft_id` (a redraft or new customer reply cancels it), call `sendTicket` and log `scheduled_sent`; otherwise clear the schedule and log `schedule_dropped` with the reason. Clear schedule fields after any send.
- A new customer reply on a scheduled ticket cancels the schedule.
- Desk: "Send later" next to Approve & Send with presets (In 1 hour, Tomorrow 9:00 store time, Custom); scheduled tickets show "Scheduled · <time>" with Cancel, and a "Scheduled" chip lists them.

### 5. Side-by-side translations
- Non-English tickets only. Thread: each inbound customer message shows the original on the left and its English translation on the right (desktop ≥ 1100 px); narrower screens get a toggle Original | English | Both.
- Store per-message translations: add `cs_messages.translation_en TEXT`. When Claude submits `customer_translation_en`, also save it on the latest inbound message. Keep the ticket-level field for backward compatibility.
- Composer: the draft editor on the left and "Draft (English)" on the right, updating when a new draft version arrives. If the VA edits the draft, show "Translation is for the original draft" when the body differs from the drafted text.
- Replace R90's collapsible panels with this split view; keep the same data fields.

### 6. Manager QA dashboard
- `GET /api/cs/qa-metrics?days=7&store=` (read-only; `days` 1–90). Per store and overall:
  - `tickets_handled`: tickets with a send in the window.
  - `median_first_response_minutes`: from the first inbound message to the first outbound reply on that ticket.
  - `sla_hit_rate`: replies sent at or before `sla_due_at`.
  - `draft_edit_rate`: share of sent replies whose sent body differs from the draft, split by `draft_source` (`claude`, `gemini`, `template`, `mock`). Compare the recorded outbound body with the draft body.
  - `escalation_rate`: tickets escalated (status escalated or manager escalation events) / tickets received.
  - `qa_warnings`: drafts with `qa_ok = 0`, and count by reason where cheap.
  - `auto_sent` and `scheduled_sent` counts.
- Desk: a compact "QA" view (tab or toggle in the Support header) with a small table: one row per store plus Total, columns as above, a 7 / 30 day switch. Numbers only, no charts needed. Mobile: stacked rows.

### 7. Likely spam and optional low-risk auto-send
- "Likely spam" chip: open tickets with `claude_is_spam = 1` that are not already `spam`. Each row gets "Mark spam" (existing spam route) and "Not spam" (`POST /api/cs/tickets/:id/not-spam` clears `claude_is_spam`, logs `not_spam`).
- `cs_stores.auto_send_low_risk INTEGER NOT NULL DEFAULT 0`. `PUT /cs/stores/:slug` accepts it only from manager/admin. Settings shows the toggle with the label "Auto-send low-risk tracking replies — Off by default".
- Auto-send runs after a draft is saved (Claude submit or Gemini fallback/draft), only when the store toggle is on, and only if **all** are true:
  - intent is `WISMO` and `action_type` is `none` (simple tracking/order-status reply);
  - the order is found and has a tracking number;
  - latest draft `qa_ok = 1` with no QA reasons, no unresolved placeholders;
  - `risk = 'none'`, `needs_manager = 0`, `manager_escalated = 0`, `claude_is_spam` not 1, status `drafted`;
  - confidence ≥ 0.85 when confidence is set;
  - ticket not snoozed, not scheduled, store enabled, not mock mode unless tests enable it.
- Never auto-send refunds, partial-refund offers, cancellations, address changes, damaged/wrong/missing items, returns, chargebacks/disputes, escalations, or anything flagged needs manager.
- When eligible: set status `approved` with a review row `role = 'auto'`, call `sendTicket`, log `cs_events` `auto_sent` (audit). If the send fails, leave it approved and log `send_error` as today.
- Add an "Auto-sent" marker on those tickets in Closed.

### 8. UI quality
- Keep the 3-pane desk. Add the new chips as one compact row; assignment dropdown in the conversation header; snooze / send later / escalate-to-manager as small buttons in the action row. Keep keyboard shortcuts working. Mobile drill-in unchanged.

## Tests (add `test/r91-cs-va-manager-workflow.test.js`)
- Migration additive and idempotent; `auto_send_low_risk` defaults to 0.
- Agents CRUD and validation; assignment and unassignment; filters `assigned=unassigned|me|<id>`.
- VA gets 403 on money-action approve/send, QA confirm, resolve-manager, auto-send toggle, team edits; manager and admin succeed. VA can approve/send a standard reply.
- Needs manager view includes Claude-flagged, escalated, dispute and manually escalated tickets; resolve clears them.
- Snooze hides the ticket from active presets, shows under Snoozed, wakes after `snoozed_until`, and a new customer reply unsnoozes; invalid `until` → 400.
- Send-later: schedules an approved ticket without sending; money action stops at `qa_hold` and is not scheduled; tick sends due items through `sendTicket` once; cancel works; redraft or customer reply drops the schedule.
- QA metrics: seeded fixture gives expected handled count, median first response, SLA hit rate, edit rate by `draft_source`, escalation rate, QA warnings; read-only.
- Likely spam bucket and Not spam.
- Auto-send: off → never sends; on + eligible WISMO with tracking and clean QA → sends once and logs `auto_sent`; blocked for refund offers, cancellations, damaged items, disputes, needs_manager, QA warnings, missing tracking, spam flag, snoozed.
- Existing CS send-safety tests (`cs-routes`, `cs-v2`, `r90-cs-claude-queue`) still pass.
- Run `TZ=UTC npm test` and `npm run build`. If `META_ACCESS_TOKEN` is set in the shell, rerun with `env -u META_ACCESS_TOKEN`. Ignore only the known pre-existing failures: "candidate to job fails clearly when Shopify is not connected", "go live blocked without token even with test", and the R85 setup test that fails when META_ACCESS_TOKEN is set. Restore any `tmp/*.png` changed by tests; do not commit them or `dist`.

## Done when
- [ ] Team members with VA/manager roles managed in Settings; "Working as" picker; assignment dropdown and filters.
- [ ] Needs manager queue; Escalate to manager with reason; manager-only actions blocked for VAs on the server.
- [ ] Snooze with presets, hidden until due, auto-unsnooze on customer reply.
- [ ] Send-later schedules approved replies, sends through `sendTicket`, cancel works, QA hold respected.
- [ ] Side-by-side translations for customer messages and drafts on non-English tickets.
- [ ] QA dashboard per store and overall from read-only `GET /api/cs/qa-metrics`.
- [ ] Likely spam bucket with Mark spam / Not spam.
- [ ] Auto-send off by default, manager-only toggle, strict low-risk WISMO guardrails, audit log.
- [ ] Existing send approvals, refund double-confirm and R90 queue unchanged; `admin@moarbrands.com` untouched.
- [ ] Tests (minus known failures) and build pass.
- [ ] Committed, pushed to `github r91-cs-va-manager-workflow-qa`. STOP and reply "pushed". Do not merge or deploy.
