# CS-V2 progress — shared mailbox, 3-pane desk, one-click send

Branch: `claude/lucid-darwin-dorytf` (the session's assigned branch; the prompt named `cs-enterprise-v2`).
Base: `21c9993` (R80). Nothing under `server/pnl|meta|metrics|tracking|ads`, `.env`, `extension*`, `Shell.jsx`, `App.jsx`, `app.js`, `index.js` was touched.

## Checklist

- [x] **A1 Schema** — additive `addColumnIfMissing`: `cs_stores.display_name, locale, mailbox_slug, sla_hours, aliases`; `cs_tickets.routed_by, sla_due_at`; tables `cs_macros`, `cs_notes`. One-time backfill (marker event `v2_backfill`), never overwrites edits. `mailboxSlugFor`, `storeDisplayName`.
- [x] **A2 Gmail adapter** — `To/Cc/Delivered-To/X-Original-To/Reply-To/In-Reply-To` headers, `message.to`, `labelIds`; `send()` with `From: "<agent> | <Store>" <addr>`, RFC 2047 subject/name, base64 UTF-8 body wrapped at 76, In-Reply-To/References; `checkSendAs` (warning only, no new scopes); `verifySentFrom`.
- [x] **A3 Shared mailbox** — `inbox.js` (`routeStore`, `isOwnAddress`, `unwrapContactForm`, `computeSla`), `runMailbox` (one lock + one list per mailbox, per-store routing, order-match refile), `runStore`/`runAllStores` keep their signatures, own-reply guard, Shopify contact form, poll caps (2 days / 200 threads).
- [x] **A4 Send pipeline** — `send.js` `sendTicket` (double-click guard, From per store, threading, post-send From check → `send_from_mismatch` + warning), `POST /cs/tickets/:id/approve-send`, `/move`, `/redraft`, `/notes`, `/context`, SLA on list/detail/summary, stores API (`mailboxes`, `available_stores`, `POST /cs/stores`, validation), `gmailFactory` seam, polling (`SUPPORT_POLL_MINUTES`).
- [x] **B UI** — 3-pane `SupportPage.jsx` (list / conversation + composer / live context), drill-in mobile, Settings (mailbox + send-as table, per-store cards with new fields, Add store, Macros editor).
- [x] **C Drafts + macros** — `PROMPT_VERSION = 'v2'`, locale rule (en-US / en-GB), `localize()` for fallback and macros, QA flags US-isms in UK drafts (and the reverse) and any mention of the other store's name / return address; 15 seeded macros with `{{vars}}`; `buildSupplierNote`.
- [x] **D Tests + docs** — `test/cs-v2.test.js` (16 tests), existing `cs-run`/`cs-draft` updated only for the intended shared-mailbox count and prompt version; screenshots in `docs/screenshots/support/`.

## Safety recap

Only two HTTP routes can send: `bulk-send` and `approve-send` (both through `sendTicket`). `approve-send` holds money actions and risk ≠ none at `qa_hold` and needs a second click with `qa_confirm:true`. Run, poll, redraft, move, macros, notes and context never create an outbound message (asserted with a fake Gmail that counts `/messages/send` calls). Mock / test env records `sent_mock` and never builds a real adapter. No Shopify writes anywhere.

A stale edit cannot be sent: an approve review's `edited_body` only counts for the draft it was made on, so a redraft or a move voids it.

## Decisions for Tony

1. **Branch name.** The prompt said `cs-enterprise-v2`; this session was pinned to `claude/lucid-darwin-dorytf`. Same content; rename on merge if you prefer.
2. **Adler House refund URL.** Seeded as `https://adler.house/policies/refund-policy` while the store's domain is `adlerhouse.co`. Not changed. Settings shows a yellow "Check this URL" hint (refund host vs the Shopify domain and the support-address domain). Edit it in Support → Settings if it is wrong.
3. **Contact-form parsing is untested against a real email.** The rule is: From `mailer@shopify.com` / `*@shopifyemail.com`, subject matches `new customer message|contact form|customer message`, and a non-Shopify `Reply-To`. **Verify against one real contact-form email** after connecting (send yourself one from the store's contact page).
4. **`display_name` on the QA/`sent` From line.** Replies go out as `"<agent> | <Store>" <support@…>`; the agent name is the stored persona. Change it in Settings if you want the plain store name.
5. **Alias stores and Gmail.** An alias store (`mailbox_slug` set) cannot connect its own Gmail; the Connect button lives on the mailbox owner. Removing the alias later: set Mailbox back to "Own Gmail account" and connect that store.
6. **Send-as check** uses the existing `gmail.readonly` scope. If Google refuses, the table shows "? unknown" and the composer shows no warning; the real safety net is the post-send From check.
7. **Polling default is 15 min** when Gmail is connected (`SUPPORT_POLL_MINUTES=0` turns it off; `SUPPORT_CRON=0` turns off everything). Polls only pull and draft.
8. **`reopen`**: a customer reply on a closed ticket within 14 days still reopens it, in the ticket's original store.
9. **Order-match refile** only applies to default-routed mail (no address matched) with no order in the routed store, and only when exactly one other store in the mailbox finds the order.

## Shared mailbox setup (owner steps — not performed)

1. **Google Cloud** (same project as Vertex is fine): enable the Gmail API. OAuth consent screen: if the project is inside the adlerhouse.co Workspace org choose **Internal** (no token expiry); otherwise **External → publish to "In production"** (click through the unverified-app warning once; avoids the 7-day token expiry of Testing mode). Create a Web-application OAuth client with redirect URIs `https://moarbrands.com/api/cs/gmail/callback` and `http://127.0.0.1:4317/api/cs/gmail/callback`.
2. **Railway env:** `GMAIL_OAUTH_CLIENT_ID`, `GMAIL_OAUTH_CLIENT_SECRET`, a **stable `ENCRYPTION_KEY`** (tokens are encrypted with it; if it is unset the key file lives in the data dir — make sure that dir is a persistent volume or tokens die on redeploy), optional `SUPPORT_POLL_MINUTES` (default 15, `0` = off), `SUPPORT_CRON` (leave unset). **`SUPPORT_MOCK` must be unset in production.**
3. **Support → Settings:** set Send From / receive at to `support@adlerhouse.co` (Adler House) and `support@adlerbay.com` (Adler Bay, Mailbox = Alias on Adler House). Click **Connect Gmail** on the Adler House mailbox card while signed in as `support@adlerhouse.co`. Confirm the Send-as table shows both addresses ✓ verified.
4. Click **Run now**. Send one test email to each address from an outside account; confirm each lands under the right store (store badge on the row). **Approve & Send** one reply per store and check the From line in the received mail.

Adding a store later (urban-parker.com, avagreene.com): add it under Store Settings, add its address in Gmail → Settings → Accounts → Send mail as, then Support → Settings → Add a store (Mailbox = Alias on Adler House). No code change.
