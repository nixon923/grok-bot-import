# Support queue: build spec

**For:** Claude Code, building on the `support` branch.
**Owner:** Tony (CTO). Tony reviews, runs it live, merges and deploys. You don't.
**Read first:** `CLAUDE.md` at the repo root. Everything there still applies. Where this spec is stricter, follow this spec.

This is a new **Support** group in the existing MOAR Brands desk (same Railway app, same SQLite). It drafts customer-support replies once or twice a day. A human VA reviews them. v1 never sends an email, never issues a refund, and never cancels an order unless a person clicks Approve or Bulk send.

---

## 0. Rules for this build (non-negotiable)

1. **Work only on the branch `support`.** Create it from `origin/main`. Never commit to `main`, never merge into `main`, never push `main`. For this task, this overrides the "Git / Origin" section of `CLAUDE.md`.
2. **Never force-push.** No `--force`, no `--force-with-lease`, no history rewrites of pushed commits.
3. **Additive only.**
   - New tables only, through a new `ensureCsSchema(db)`. Don't add, drop or rename columns on existing tables.
   - Don't change import, Spy, My Feeds, 1688 Finds, Ads, pricing, copy or image behaviour.
   - You may edit these existing files only, and only in the small ways listed in §3.1: `server/app.js`, `server/index.js`, `server/db.js`, `src/App.jsx`, `src/Shell.jsx`, `src/styles.css` (append at the end), `.env.example` (append) and `.gitignore` (append).
4. **No new npm dependencies.** Express, React, `node:sqlite` and the existing `server/crypto.js` / Vertex client already cover this. Gmail OAuth is plain `fetch` to Google's token endpoints. Screenshots use Playwright, installed with `--no-save` (see §11).
5. **Tests.** `npm test` must stay green after every commit. All the existing tests must keep passing unchanged. Add new tests under `test/cs-*.test.js`.
6. **Commits.** Make them small and often, at least one per milestone, with clear messages that start with `Support:`. Push the branch after each milestone: `git push -u origin support`.
7. **Secrets.** Never print, log, commit or return secrets: Gmail refresh tokens, Shopify tokens, Vertex JSON, `.env`. The API may only say `gmail_connected: true/false`.
8. **Send safety.** In v1, `gmail.users.messages.send` (and any Shopify refund, cancel, or address write) runs only after an explicit approve or bulk-send of tickets whose status is `approved` or `qa_approved`. Prove this with a test (§12). Mock mode never calls Google or Shopify writes; it records `sent_mock`.
9. **No Grok Bot calls.** Drafts go through the existing Vertex/Gemini client only. When `SUPPORT_MOCK=1` (or Vertex is unset in tests), use fixture drafts and label them mock.
10. **The LLM never decides money.** A deterministic policy engine picks the offer, the amount, and the action. The model classifies (only when rules can't) and writes words. Every number, date, tracking number, address and code in a draft must already be in the fact bundle or store settings. A QA function rejects the draft otherwise.
11. **Track progress.** Keep `docs/CS_PROGRESS.md` up to date: the milestone you're on, what's done, what's next, and any decision you made. It lets a new session pick up where the last one stopped.
12. **Don't ask the user technical questions.** The user isn't technical. Make a sensible call, write it in `docs/CS_PROGRESS.md` under "Decisions for Tony", and keep going.

---

## 1. What we're building

A daily (or twice-daily) support desk:

1. Pull new mail from each connected Gmail inbox.
2. Drop or tag spam, bounces and auto-replies with rules (no model).
3. Look up the Shopify order from the sender email, an order number, or a tracking number in the body.
4. Decide the intent, the offer and the required action in code.
5. Draft a reply with Vertex Gemini, in that store's voice, signed with that store's agent name.
6. Show a review queue: approve, edit, reject, mark spam, bulk send. A QA view samples money and risk tickets before send.

It lives in the sidebar under a new **Support** group: **Queue** (`#support`) and **Settings** (`#support-settings`).

**Out of scope for v1:** auto-send, executing refunds or cancels in Shopify, live 15-minute first response, Telegram, Instagram, chat widgets, Pinecone, a new database, a new Railway service, and any Grok Bot involvement.

### 1.1 Shops (seed these two)

| Store slug | Shop | Market | Currency | Support email (Tony connects later) | Return address | Policy URL |
| --- | --- | --- | --- | --- | --- | --- |
| `adler-house` | `mijgiu-xs.myshopify.com` | US | USD | existing free Gmail, set in Settings | Adler House, 4144 St George St, Vancouver, BC, Canada, V5V 4A2 | https://adler.house/policies/refund-policy |
| `adler-bay` | (from Store Settings) | UK | GBP | set in Settings | Adler Bay Returns, 998-329 Howe St, Vancouver, BC V6C 3N2, Canada | https://adlerbay.com/policies/refund-policy |

Adler Bay is UK/GBP, not USD/US. That typo in an older doc is not to be copied.

### 1.2 Persona

Each store has one **agent first name**, a random female name picked once when the store's CS row is created, then stored. Never change it automatically. The Settings page can override it.

Use this exact list (pick uniformly):

> Amelia, Anna, Aria, Aurora, Avery, Bella, Camille, Chloe, Clara, Daisy, Elena, Eliana, Ella, Ellie, Emilia, Emma, Eva, Evelyn, Freya, Gia, Grace, Hannah, Hazel, Isla, Ivy, Josephine, Julia, Layla, Lily, Luna, Maya, Mia, Naomi, Nora, Olivia, Penelope, Piper, Quinn, Ruby, Sienna, Sofia, Sophia, Stella, Violet, Willow, Zoe

Signature default: `{name} | {Store Name} Customer Support`.

---

## 2. Policy (code, never the model)

### 2.1 Goals, in order

Protect margin (prefer a partial refund the customer keeps, avoid chargebacks, avoid prepaid return labels). Keep a warm, short, professional tone. Resolve in one reply when you can. Never invent a tracking status, a date, an amount or a reason.

### 2.2 Intents

| Code | Meaning | Default v1 route |
| --- | --- | --- |
| `WISMO` | Where is my order / tracking | Draft |
| `DELAY` | Late, no movement | Draft |
| `CUSTOMS` | Held by customs | Draft |
| `FAILDEL` | Failed delivery / at pickup | Draft |
| `CANCEL` | Cancel before ship | Draft + action |
| `MODIFY` | Address or variant change before ship | Draft + action |
| `RETURN_COM` | Change-of-mind return | Draft + action |
| `SIZE` | Wrong size / doesn't fit | Draft + action |
| `NAD` | Not as described / quality | Draft + action |
| `DEFECT` | Damaged / defective | Draft + action |
| `WRONG_ITEM` | Wrong item received | Draft + action |
| `MISSING_ITEM` | Item missing | Draft + action |
| `REFUND_STATUS` | Where is my refund | Draft |
| `DISPUTE` | Chargeback / PayPal dispute | Escalate, always |
| `BILLING` | Currency / double charge | Draft |
| `SIZE_LABEL` | Tag size ≠ ordered size | Draft |
| `ORIGIN` | Where does it ship from | Draft |
| `PRESALE` | Product / sizing / shipping question | Draft |
| `DISCOUNT` | Price-drop or missed code | Draft |
| `PRIVACY` | Delete data / unsubscribe | Escalate |
| `LEGAL` | Lawyer, regulator, injury | Escalate |
| `ABUSE` | Threats, harassment | Escalate |
| `NOISE` | Auto-reply, spam, vendor pitch, thank-you with no question | Auto-close (no draft) |
| `OTHER` | Unclear | Escalate, ask for the missing fact |

Rules should catch `NOISE` and many `WISMO` cases (order found + tracking present, or still processing) without a model. Call the model to classify only when rules are unsure.

### 2.3 Resolution ladder (returns, size, not as expected)

Used only when the return is eligible (see windows below).

1. **30% partial refund**, customer keeps the item. First offer.
2. **50% partial refund**, customer keeps the item. Only after they ask for a prepaid return label.
3. **Exchange:** return the item and place a new order (fastest). Give the store return address. No prepaid label for change-of-mind.
4. **Full refund after the return is received.** Original shipping is not refunded for change-of-mind (US). Refund 3–5 business days after inspection.

Never promise a prepaid label for change-of-mind. Request a photo of the item and the size label for `NAD`, `DEFECT`, `WRONG_ITEM` and `SIZE` before a refund is marked ready. Do not demand a photo for tracking or non-delivery.

### 2.4 Windows and shipping (defaults, overridable per store)

- Change-of-mind returns: within **30 days of delivery** (US). UK store: also honour the **14-day withdrawal** right; always include the full-return option in the draft for UK/EU.
- Faulty, damaged, wrong, or not-as-described: do **not** deny just because 30 days have passed. Route to the defect flow and flag for VA.
- Customer pays return shipping for change-of-mind. Store pays for confirmed faults (UK/EU/AU; US flagged for VA if unclear).
- Cancels and edits (address, variant): only if the order is **unfulfilled** and within `cancel_window_hours` (default **3**). If it has shipped, politely refuse and point at the return path. If the customer insists, escalate.
- Processing: **1–5 business days** before ship.
- Transit guidance: Standard 7–10 business days, Economy 10–14, as store settings (don't invent a delivery date).
- Duties: default **DDU** (customer may owe customs). Don't claim duties are prepaid unless the store setting says DDP.
- Prices: Adler House charges **USD**; bank conversion can explain a higher local-currency statement. Adler Bay charges **GBP**.
- Delay compensation: code **THANKS15OFF** (15% off a next order) when the shipment is actually late by `delay_comp_threshold_days` (default 7). Never blame "personnel changes". If the true cause is unknown, say the order is taking longer than usual.

### 2.5 Always escalate (no money draft that pretends to settle it)

Chargebacks and payment disputes (do not start a refund or return until the dispute is cleared; stay neutral). Manager requested. Threats or abuse. Legal / privacy. VIP or unusually large orders (default: order total ≥ store `vip_order_value`, $250 USD equivalent). Defects without photos. Anything the policy engine can't score with confidence.

### 2.6 Action types (stored as JSON on the ticket)

`none`, `ask_order_number`, `cancel_order`, `change_address`, `change_variant`, `offer_partial_refund_30`, `offer_partial_refund_50`, `offer_full_return`, `issue_refund`, `issue_discount_code`, `ask_photo`, `escalate_dispute`, `escalate_manager`, `escalate_abuse`, `escalate_other`, `mark_spam`.

v1 does not execute Shopify writes. The action is a checklist item for the VA. Amounts, if any, are computed in code (percentage of the paid line, in the store currency, rounded to 2 dp) and passed into the draft as facts.

### 2.7 Spam and noise rules (code, no model)

Mark `NOISE` / spam and do not draft when any of these hit:

- Header `Auto-Submitted` is not `no`, or `Precedence: bulk|junk|list`, or `X-Auto-Reply`, or `List-Unsubscribe`.
- From `mailer-daemon@`, `postmaster@`, `no-reply@`, `noreply@`, or a known Shopify/payment notification address.
- Content-type / subject looks like a DSN bounce (`Undelivered Mail Returned`, `Delivery Status Notification`).
- Sender is not a Shopify customer for that store, body has no order or tracking number, and the text looks like a vendor pitch (wholesale, SEO, link building, "I can get you more sales").
- Exact auto-ack loop (we just sent a message, they auto-replied).

Thank-you-only notes from a known customer, with no question, close as `NOISE` but keep them visible in a "Closed · no reply needed" filter so a VA can reopen.

---

## 3. Architecture

```
Gmail API ─┐
Shopify ───┼─> server/cs/run.js ──> SQLite ──> /api/cs/* ──> src/cs/*
Vertex ────┘     (daily cron + Run now)         (cs_* tables)
```

- The Queue page reads SQLite only. The only callers that hit Gmail, Shopify or Vertex are the run job and an approved send.
- **Scheduler:** `server/cs/schedule.js`, same pattern as `server/ads/schedule.js` / `server/spy/schedule.js`.
  - No-op when `NODE_ENV === 'test'`. Off when `SUPPORT_CRON=0`.
  - Default: once a day at 07:00 America/Vancouver. `SUPPORT_CRON_HOUR2` (optional, e.g. 16) adds a second run.
  - On boot, wait 5 s. Do not auto-run a full ingest in production unless a store is connected and `SUPPORT_RUN_ON_BOOT=1`.
- **One run per store at a time.** In-memory lock. A second "Run now" returns the running run.
- **Idempotent ingest:** key messages by Gmail `threadId` + `id`. Never create a second open ticket for the same thread. A customer reply reopens a closed ticket inside 14 days.
- **Vertex:** reuse the existing model client. Prefer `gemini-2.5-flash` for drafts and `gemini-2.5-flash-lite` only if you add a classify step. One draft call per ticket per run. If Vertex fails, keep the ticket in `needs_draft` with a template-only fallback (still reviewable) and do not crash the run.

### 3.1 Allowed edits to existing files

| File | Change |
| --- | --- |
| `server/db.js` | `import { ensureCsSchema } from './cs/schema.js'`, and one call `ensureCsSchema(db)` at the end of `migrate()`, after `ensureAdsSchema(db)` |
| `server/app.js` | `import { mountCs } from './cs/routes.js'`, and one line `mountCs(api, db)` inside `createApp`, on the same `api` router, before `app.use('/api', api)`, so `requireAdmin` applies. Add the Gmail OAuth callback route as specified in §6 (it may sit on `app`, not `api`, if it needs to be reachable without the admin header — if so, protect it with the signed `state` param only and document that in CS_PROGRESS.md) |
| `server/index.js` | Start `startCsScheduler(db)` and stop it in `shutdown()`, exactly like the ads and spy schedulers |
| `src/App.jsx` | Add `'support'` and `'support-settings'` to `SECTIONS`. Titles: `support: 'Support'`, `support-settings: 'Support Settings'`. Render the two pages from `src/cs/` |
| `src/Shell.jsx` | Add a **Support** group (§9.1) between Ads and Settings. Add `'support'` (and `'support-settings'` if needed) to any wide-class condition used for table pages. Keep `LINKS` including both so the ⌘K palette finds them. Keep `/api/queue/summary` polling untouched (`test/fix-shell-badge.test.js`). You may add a Support badge from `/api/cs/summary` in a second `api()` call; do not break the existing one |
| `src/styles.css` | Append one block at the end that starts with `/* Support queue */`. Don't edit any rule above it |
| `.env.example` | Append the `SUPPORT_*` and `GMAIL_*` names, with no values |
| `.gitignore` | Append `artifacts/` if you use it and it isn't already there |

Everything else is new files:

```
server/cs/schema.js        ensureCsSchema(db)
server/cs/names.js         female first-name list + pickAgentName()
server/cs/spam.js          header/body rules
server/cs/identify.js      parse order # / tracking # / sender
server/cs/shopify.js       order lookup (uses existing Shopify helper)
server/cs/policy.js        intent + ladder + action JSON
server/cs/prompts.js       system + user prompts, templates
server/cs/draft.js         Vertex call + template fallback
server/cs/qa.js            factual QA on the draft
server/cs/gmail.js         OAuth, list, get, send, modify labels (mockable fetch)
server/cs/run.js           runStore(db, slug), locking, run log
server/cs/routes.js        mountCs(api, db)
server/cs/schedule.js      startCsScheduler(db)
server/cs/mock.js          fixture-backed Gmail, Shopify, Vertex
src/cs/SupportPage.jsx     queue + detail
src/cs/SupportFilters.jsx
src/cs/SupportSettings.jsx per-store persona, inbox, policy
test/fixtures/cs/*.json
test/cs-*.test.js
scripts/cs-screenshots.mjs
docs/CS_PROGRESS.md
```

---

## 4. Database (new tables only)

`server/cs/schema.js`, all `CREATE TABLE IF NOT EXISTS`. Encrypt Gmail token fields with the existing app crypto helper.

```sql
CREATE TABLE IF NOT EXISTS cs_stores (
  store_slug TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  agent_name TEXT NOT NULL,
  signature TEXT NOT NULL,
  support_email TEXT,
  return_address TEXT,
  refund_policy_url TEXT,
  ships_from_statement TEXT,
  currency TEXT NOT NULL,
  jurisdiction TEXT NOT NULL,          -- US | UK | EU | CA | AU
  timezone TEXT NOT NULL DEFAULT 'America/Vancouver',
  delay_code TEXT NOT NULL DEFAULT 'THANKS15OFF',
  delay_code_pct INTEGER NOT NULL DEFAULT 15,
  ladder_first_pct INTEGER NOT NULL DEFAULT 30,
  ladder_label_pct INTEGER NOT NULL DEFAULT 50,
  cancel_window_hours INTEGER NOT NULL DEFAULT 3,
  processing_days_max INTEGER NOT NULL DEFAULT 5,
  return_window_days INTEGER NOT NULL DEFAULT 30,
  delay_comp_threshold_days INTEGER NOT NULL DEFAULT 7,
  vip_order_value REAL NOT NULL DEFAULT 250,
  duty_mode TEXT NOT NULL DEFAULT 'DDU',
  ai_disclosure_mode TEXT NOT NULL DEFAULT 'on_ask', -- none | footer | on_ask
  qa_sample_rate REAL NOT NULL DEFAULT 0.1,
  tone_profile TEXT NOT NULL DEFAULT 'warm, short, professional, no filler',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cs_gmail_accounts (
  store_slug TEXT PRIMARY KEY,
  email TEXT,
  refresh_token_enc TEXT,
  access_token_enc TEXT,
  access_token_exp INTEGER,
  history_id TEXT,
  connected_at TEXT,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS cs_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_slug TEXT NOT NULL,
  gmail_thread_id TEXT NOT NULL,
  gmail_history_id TEXT,
  customer_email TEXT,
  customer_name TEXT,
  subject TEXT,
  intent TEXT,
  intent_source TEXT,                  -- rules | model | va
  confidence REAL,
  status TEXT NOT NULL,                -- new | drafted | needs_info | approved | qa_hold | qa_approved | sent | closed | spam | escalated
  risk TEXT,                           -- none | dispute | abuse | legal | vip | low_confidence
  action_type TEXT,
  action_json TEXT,                    -- JSON
  order_id TEXT,
  order_number TEXT,
  order_facts_json TEXT,               -- JSON fact bundle
  spam_reason TEXT,
  last_inbound_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (store_slug, gmail_thread_id)
);

CREATE TABLE IF NOT EXISTS cs_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  direction TEXT NOT NULL,             -- in | out
  gmail_message_id TEXT,
  from_email TEXT,
  snippet TEXT,
  body_text TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cs_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  body TEXT NOT NULL,
  model TEXT,
  prompt_version TEXT NOT NULL DEFAULT 'v1',
  qa_ok INTEGER NOT NULL DEFAULT 0,
  qa_reasons TEXT,
  is_mock INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cs_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER NOT NULL,
  draft_id INTEGER,
  role TEXT NOT NULL,                  -- va | qa
  decision TEXT NOT NULL,              -- approve | edit | reject | spam | escalate
  edited_body TEXT,
  note TEXT,
  reviewer TEXT,                       -- optional display name
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cs_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  store_slug TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,                -- running | ok | error
  pulled INTEGER NOT NULL DEFAULT 0,
  drafted INTEGER NOT NULL DEFAULT 0,
  spam INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  vertex_calls INTEGER NOT NULL DEFAULT 0,
  error_text TEXT
);

CREATE TABLE IF NOT EXISTS cs_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id INTEGER,
  store_slug TEXT,
  kind TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL
);
```

Index `cs_tickets(store_slug, status, last_inbound_at)` and `cs_messages(ticket_id)`. Seed `cs_stores` for `adler-house` and `adler-bay` with the addresses in §1.1 and a picked agent name if the row does not exist yet. Do not overwrite an existing row on migrate.

Default `ships_from_statement`:

> {Store Name} is based in Vancouver, Canada. To keep products accessible and affordable, we ship most orders directly from our warehouse in China.

---

## 5. Data sources

### 5.1 Gmail API

- OAuth 2.0, scopes `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.send` (add `gmail.modify` only if you need to add a label; prefer send + readonly in v1).
- List unread or newer-than-run threads in the inbox (`in:inbox`, not spam). Fetch the full thread, take text/plain if present, else strip HTML to text.
- After a successful human send, reply in the same thread (`In-Reply-To` / `References`, same `Subject` with `Re:` if needed), from the connected address. Optionally mark the inbound message read.
- Refresh tokens live only in `cs_gmail_accounts`, encrypted. If Google returns `invalid_grant`, set `last_error` and show "Reconnect Gmail" in Settings. Never log the token.

### 5.2 Shopify (existing auth)

Look up, in order: order number in the subject or body (`#1234` or `AHxxxx` style — accept `#` + digits), tracking number, then the sender's email on customers/orders. Read order name, created_at, financial and fulfillment status, line items, shipping address, fulfillments (tracking number, URL, dates), transactions, refunds, and risk if available. Build a compact fact bundle. If nothing matches, the action is `ask_order_number`. Never invent a match.

Tracking links in drafts: use the Shopify tracking URL if present, else `https://t.17track.net/en#nums={tracking}`.

### 5.3 Mock mode (build and test without any keys)

`SUPPORT_MOCK=1` (always on in `npm test`). Fixture mail, orders and drafts live in `test/fixtures/cs/`. Include at least:

- Tracking, with a found order and a tracking number.
- Still processing, no tracking yet.
- Return request, eligible, so the 30% offer appears.
- Label request, so the 50% offer appears.
- Cancel inside the window, unfulfilled.
- Cancel after ship (must refuse).
- Chargeback (escalate, no refund language).
- Currency / "charged more" FAQ.
- Size-label explanation (international label vs US size).
- Spam bounce and a vendor pitch.
- A UK Adler Bay ticket that includes the full-return option.

Goldens for tests are in §12.

---

## 6. API (all under the existing admin-gated `api` router unless noted)

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/cs/summary` | Counts by status, for the badge and HUD |
| GET | `/api/cs/tickets` | Queue list. Query: `store`, `status`, `intent`, `action`, `q`, `from`, `to` |
| GET | `/api/cs/tickets/:id` | Ticket, messages, latest draft, facts, action, reviews |
| POST | `/api/cs/tickets/:id/approve` | VA approve latest draft (or `edited_body`). If action is money/risk, status becomes `qa_hold`, else `approved` |
| POST | `/api/cs/tickets/:id/reject` | Back to draft / escalated, with a note |
| POST | `/api/cs/tickets/:id/spam` | Mark spam, no send |
| POST | `/api/cs/tickets/bulk-approve` | `{ ids: number[] }` |
| POST | `/api/cs/tickets/bulk-send` | Sends `approved` and `qa_approved` ids only. In mock: `sent_mock` |
| POST | `/api/cs/tickets/:id/qa` | `{ decision: 'approve' \| 'reject', note? }` |
| POST | `/api/cs/run` | `{ store_slug? }` — pull + draft now |
| GET | `/api/cs/runs` | Recent runs |
| GET | `/api/cs/stores` | All CS store settings (no tokens) |
| PUT | `/api/cs/stores/:slug` | Update persona and policy fields. Ignore unknown keys |
| POST | `/api/cs/stores/:slug/pick-name` | Pick a new random name from the list and update the signature if it still contains the old name |
| GET | `/api/cs/gmail/start?store=` | Returns `{ url }` for OAuth. `state` must bind store + a signed nonce |
| GET | `/api/cs/gmail/callback` | Exchanges the code, stores tokens, redirects the desk to `#support-settings` |

All write routes no-op their side effects in mock mode and still record the review/send row.

---

## 7. Prompts and templates

Keep prompts in `server/cs/prompts.js`, versioned as `v1`. The model receives:

- The store persona (name, signature, tone, return address, policy URL, currency, jurisdiction, delay code, ships-from line).
- The fact bundle (or "no order found").
- The policy decision: intent, offer percent and amount, action type, template key, and a short reason. The model may not change the offer or invent facts.
- The inbound thread (trimmed; last 8,000 characters).
- A short list of style rules and one matching template as a wording guide, not as text to paste blindly when facts differ.

**Style rules:** Warm, professional, human. Short sentences. No filler ("I hope this message finds you well" is allowed once at most, prefer to skip it). No bullets unless the customer listed options. Do not promise dates you don't have. Do not say you have already refunded or cancelled unless the facts say so. Sign with the store signature only. If `ai_disclosure_mode` is `footer`, append a one-line "I'm part of the {store} support team, writing with the help of our support tools." If `on_ask` and the customer asked if they're talking to a bot, answer honestly in the draft. Reply in the customer's language when it isn't English.

**Outdated wording to never use:** the name Sahara (unless a store's saved agent_name literally is Sahara), "Alder House", "recent personnel changes", "THANKS15" (use `THANKS15OFF`), Pinecone, Telegram, GPT-4.

Template keys and the refined wording (placeholders in `{{braces}}`):

**track.no_order** — Ask for the order number, warmly, no policy lecture.

**track.in_transit** — Thank them, give `{{tracking_number}}` and the tracking URL, offer further help. Do not invent a delivery day.

**track.processing** — Still being processed, typically 1–5 business days before shipping, they will get a tracking email.

**track.delivered** — Records show delivered on `{{delivered_at}}`. Link tracking. If they can't find it, ask them to check with neighbours / the carrier, and to write back.

**track.extreme_delay** — Apologize. Neutral or true `{{delay_reason}}`. Give tracking if any. Offer `{{delay_code}}` for 15% off a next order when the policy engine said to.

**mod.cancel** — If allowed: we've flagged it to stop before it ships; ask why (for our records). If not allowed: it has already shipped, we can't cancel, here's the return path.

**mod.address** — If allowed and they didn't give a new address: we can fix it, please send the full corrected address and phone. If they did: confirm the new address in the draft (from facts) and state that the VA will apply it.

**return.standard** — Sorry it didn't meet expectations. Three options: 30% refund and keep it (`{{offer_amount}}`); exchange by returning to `{{return_address}}` and placing a new order; or full return to that address, refund after we receive it, original shipping not refunded. Link the policy URL.

**return.label_request** — We don't provide prepaid labels; customer pays return shipping. Offer 50% (`{{offer_amount}}`) to keep it. Link the policy.

**exchange.wrong_size** — Same three options as return.standard, plus: the fastest exchange is return + new order.

**general.currency** — Prices are in the store currency (`{{currency}}`) at checkout. The bank or wallet's conversion can change the local-currency amount.

**general.size_label** — The sewn-in label can show an international size. The size they ordered is the US (or store) size on our chart (e.g. a labelled M can be the XS they bought). If it still doesn't fit, offer the ladder.

**general.ships_from** — Use `{{ships_from_statement}}` only.

**chargeback.open** — Neutral. There is an open chargeback, so we can't start a return or a second refund until it's resolved. We're here once it's cleared.

**unique.customs_hold** — Delayed at customs. Ask them to contact local customs. Give tracking. We are not responsible for customs delays. Duties may be due if `duty_mode` is DDU.

**unique.failed_delivery** — Carrier couldn't deliver; package is at the local depot. They need to contact the carrier and pick it up so it isn't returned. Give tracking and carrier name if known.

---

## 8. Gmail OAuth setup (Tony does this after the branch is on Railway; you still build the routes and a Settings button)

Document this in `docs/CS_PROGRESS.md` as well, so Tony has one place to look.

1. In Google Cloud, open the same project used for Vertex (or a small new one). Enable the **Gmail API**.
2. Configure the OAuth consent screen. For the Adler House pilot a free Gmail inbox is fine: leave the app in **Testing** and add that Gmail as a test user. Tokens may expire after 7 days until the app is verified or moved to a Workspace **Internal** app — that is expected for the pilot.
3. Create an OAuth **Web application** client. Redirect URI: `https://moarbrands.com/api/cs/gmail/callback` and `http://127.0.0.1:4317/api/cs/gmail/callback` for local.
4. Put `GMAIL_OAUTH_CLIENT_ID` and `GMAIL_OAUTH_CLIENT_SECRET` in Railway (and local `.env`). Never commit them.
5. In Support Settings, click **Connect Gmail** for Adler House, sign in as the support inbox, approve access.
6. Run now on mock first, then a real pull. Send stays blocked until someone approves a ticket.

---

## 9. UI: match the existing desk exactly

### 9.1 Placement

In `src/Shell.jsx`, add a **Support** group between Ads and Settings:

- Queue → `#support`
- Settings → `#support-settings`

Same sidebar on mobile (drawer behind the menu button). No bottom tab bar. Badge on Queue: count of tickets in `drafted`, `needs_info`, `approved` (waiting to send), `qa_hold`, and `escalated`.

### 9.2 Look and feel rules

Compact dark macOS. Less is more. Minimal text. Mobile-friendly. Minimal cards: no hover link, no blue border, no horizontal scroll at 390px. Bulk, quick, obvious controls. Reuse existing typography, spacing, buttons, and table density from Ads / Imports. New CSS only in the appended block.

### 9.3 Page layout (Queue)

Top to bottom:

- Title **Support** and a one-line HUD: store filter, last run time, pulled / drafted / spam counts, a **Run now** button, a **Send approved** button (disabled when none are ready).
- Preset chips: Needs review, Approved · ready to send, QA hold, Escalated, Spam, Closed, All.
- Filters: store, intent, action, date, search (email, subject, order #).
- Desktop: a dense table. Mobile: cards.

**Columns:** checkbox, store (when All), customer (name, email), order #, intent, action (short label + amount if any), age, status, preview of the draft's first line. Click a row to open a detail pane or page: full thread, fact bundle (order status, tracking, dates, totals), decision + reason, draft editor, Approve / Edit & approve / Reject / Spam / Escalate. Keyboard: `J`/`K` move, `A` approve, `E` focus editor, `S` spam, `Esc` close.

Settings page: per-store persona (name, pick-new-name button, signature), return address, policy URL, ships-from, codes, windows, jurisdiction, currency, Connect Gmail status, kill switch (`enabled`).

---

## 10. Send rules

- **Send approved** (and per-ticket send) only includes `approved` or `qa_approved`.
- Money actions (`offer_partial_refund_*`, `issue_refund`, `cancel_order`) and `risk` other than `none` go to `qa_hold` on VA approve. QA approve moves them to `qa_approved`. A QA sample of other tickets (rate = `qa_sample_rate`, default 10%) also goes to `qa_hold`.
- After send, status `sent`, append an outbound `cs_messages` row, write a `cs_events` row. Failures stay `approved` and record the error; do not silently drop them.
- No send in `SUPPORT_MOCK=1` except the recorded mock.

---

## 11. Screenshots (required per milestone)

Use Playwright, `npx playwright install --with-deps chromium` if needed, package installed with `--no-save`. Save under `docs/screenshots/support/`. Look at them yourself and fix style issues.

| File | Viewport | What |
| --- | --- | --- |
| `queue-desktop.png` | 1280×800 | Queue with mixed mock tickets, HUD, presets |
| `queue-mobile.png` | 390×844 | Same, no horizontal scroll |
| `detail-return-desktop.png` | 1280×800 | Return ticket with 30% offer and return address visible |
| `detail-wismo-mobile.png` | 390×844 | Tracking ticket with tracking link |
| `spam-filter-desktop.png` | 1280×800 | Spam / noise preset |
| `settings-desktop.png` | 1280×800 | Adler House settings, Connect Gmail, random-name button |
| `after-approve-desktop.png` | 1280×800 | A ticket approved, Send approved enabled, still not actually sent in mock |

---

## 12. Tests (`node --test`, new files only)

- Schema: `ensureCsSchema` is idempotent and does not touch Ads or import tables.
- Names: `pickAgentName` only returns a name from the list.
- Spam: bounce, noreply auto-reply, and vendor pitch are `NOISE`; a real customer WISMO is not.
- Identify: extracts `#1042` and a 17track-looking tracking number from sample bodies.
- Policy goldens:
  - Eligible return → `offer_partial_refund_30` at 30% of the paid total (example: $89.99 → $27.00).
  - Label request → `offer_partial_refund_50`.
  - Unfulfilled, age 1 hour → cancel allowed; fulfilled/shipped → cancel denied.
  - Open chargeback → `escalate_dispute`, never a refund action.
  - UK change-of-mind decision includes the full-return option flag.
- QA: a draft that mentions "$40 refund" when the fact bundle says $27.00 fails QA; a draft that only uses fact-bundle values passes.
- Routes: approve + bulk-send in mock records `sent_mock` and never calls a real HTTP send. A ticket in `drafted` is rejected by bulk-send.
- Existing Ads and import tests still pass.

---

## 13. Milestones and acceptance criteria

- **M0.** Branch `support` from `origin/main`. `docs/CS_PROGRESS.md` started. Schema + seed stores + name picker. Hook into `db.js`. Tests for schema and names. Commit and push.
- **M1.** Spam, identify, policy engine, fixtures, policy/spam tests.
- **M2.** Draft + QA + mock Vertex. Prompt module. Tests for QA and template fallback.
- **M3.** Gmail and Shopify adapters with mock fetch. `runStore`. Run log. Tests for idempotent ingest.
- **M4.** Routes + "never send unless approved" tests.
- **M5.** UI: Shell group, Queue, detail, filters, Settings, keyboard, CSS. `npm test` still green.
- **M6.** Screenshots in §11, inspected and fixed. Progress doc updated.
- **M7.** `npm test` and `npm run build` green, git clean, pushed. End with `DONE: support branch pushed`.

### Tony's live checklist (after Claude Code)

- Connect Adler House Gmail. Pull real mail. Confirm spam drop and order match on a known thread.
- Compare a day's drafts to what a VA would have written. Tweak prompts or settings, not architecture, if the tone is off.
- Approve one ticket in a safe test (reply to ourselves) before any customer send.
- Leave Google Ads and Shopify money writes untouched.

---

## 14. Environment (append to `.env.example`, names only)

```
# Support queue
# GMAIL_OAUTH_CLIENT_ID=
# GMAIL_OAUTH_CLIENT_SECRET=
# SUPPORT_CRON=0 turns the daily support run off
# SUPPORT_CRON_HOUR=7
# SUPPORT_CRON_HOUR2=
# SUPPORT_RUN_ON_BOOT=0
# SUPPORT_MOCK=1 uses sample mail (never in production)
```

Use the existing Vertex variables. Do not add a Grok key.

## V2 changes

Built on top of the sections above; the daily run, policy engine, QA and "never auto-send" rules are unchanged. See `docs/CS_V2_PROGRESS.md` for the checklist and owner setup.

### Shared mailbox and routing
One Google Workspace mailbox (`support@adlerhouse.co`) serves several stores. `cs_stores.mailbox_slug` is NULL for the store that owns the Gmail connection and the owner's slug for an alias store. A run is per mailbox: one `listThreads`, then each thread is routed by `routeStore`.

Routing priority: an existing ticket for the thread (`reply_thread`, a customer reply never hops stores) → the store whose `support_email` or `aliases` match the address in **To → X-Original-To → Cc → Delivered-To** (`to_header` / `alias`) → the mailbox owner (`default`). Default-routed mail with no order in the routed store is re-filed (`order_match`) only if exactly one other store in the mailbox finds the order. A human can re-route with `POST /cs/tickets/:id/move` (`manual`, same mailbox only, new draft for the new store/locale).

### Own-reply guard and contact form
The customer is the latest message not sent from one of our addresses (any store address/alias, the connected mailbox email, or a `SENT` label). If the latest message is ours there is no draft; an open ticket is closed (`replied_outside_app`) and no ticket is created for an own-only thread. Shopify contact-form mail (From `mailer@shopify.com` / `*@shopifyemail.com`, subject `new customer message|contact form|customer message`, non-Shopify `Reply-To`) becomes a normal ticket for the Reply-To customer; every other Shopify/PayPal/Stripe notification stays noise.

### From, threading and one-click send
Replies go out From the ticket's store `support_email` as `"<agent> | <Store>" <address>` through the mailbox's Gmail connection, with In-Reply-To/References from the last inbound message, `threadId`, RFC 2047 subject and UTF-8 base64 body. After sending, the real From is read back; if Gmail rewrote an unverified alias the ticket is still `sent` but a `send_from_mismatch` event and a warning are recorded. `POST /cs/tickets/:id/approve-send` approves and sends in one click for non-money tickets; money actions and risk ≠ none stop at `qa_hold` and need a second click with `qa_confirm:true`. Only `approve-send` and `bulk-send` ever send.

### Polling, SLA, macros
`SUPPORT_POLL_MINUTES` (default 15, 0 off, min 5) pulls the newest 2 days (max 200 threads) for connected mailboxes and drafts; never sends. `sla_due_at = last inbound + store.sla_hours`; list rows carry `sla` (`ok|due_soon|overdue|done`), the summary adds `overdue`. Macros (`cs_macros`, seeded once) render `{{vars}}` from the ticket; unknown vars stay literal and block Approve & Send until fixed; en-GB tickets are localised.

### Drafts
`PROMPT_VERSION = 'v2'`. The system prompt carries a locale rule (en-US American, en-GB British) and forbids mentioning another store; QA flags clear US-isms in UK drafts (and British spellings in US drafts) and any mention of another store's name or return address.

