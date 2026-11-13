# MOAR BRANDS Customer Support plan

**Date:** 13 Nov 2026 (America/Vancouver)  
**Owner:** Tony. Grok Bot is the planner only. The app + Claude Code do the build. Daily runs must not use Grok Bot.

This is the lean plan. The build spec is `docs/CS_SPEC.md`. The Claude Code kickoff is `docs/CS_CLAUDE_CODE_KICKOFF.md`.

---

## Recommendation

**Build it in our app. Do not buy a helpdesk for v1.**

At 200 emails/day, Solvias Scale is about €1,424/month (~$1,570) and Gorgias with AI is several thousand. At 20 stores (4,000/day) those per-ticket bills become five figures. We already have the desk, Shopify auth, Vertex/Gemini, a review-queue UI, and a once-a-day batch habit. The costly part of support is not the software. It is human review, and a bought tool does not remove that.

Borrow the good ideas: Shopify-grounded drafts, per-store signature, draft-then-approve, spam and bounces are free/ignored, and auto-send only after an intent has earned it. Leave auto-send off until a store’s unedited-approval rate is high.

**Grok Bot is not the brain.** Weekly usage is shared and limited. 4,000 emails/day would burn it. The app reads Gmail and Shopify, a cheap Gemini call on Vertex drafts the reply, and a human clicks approve. Grok Bot’s daily-run usage should be zero.

---

## Architecture (v1)

Once or twice a day, not a live 15-minute inbox. v1 never sends mail, never refunds, and never cancels an order unless a human clicks Approve (or Bulk send) in the desk.

```
Gmail API (one inbox per store)
  → rules-first triage (spam, bounces, auto-replies, thank-you-only)
  → Shopify order lookup (email, order #, tracking #)
  → policy engine (code: intent + facts → offer and action JSON; no LLM money)
  → Vertex Gemini draft (persona, templates, facts only)
  → draft QA (every number, date, code, address must already be in the facts)
  → Support queue in our app
  → VA approve / edit / reject  →  QA samples money and risk
  → Gmail API send, in the same thread
```

- **Grok Bot:** not in this loop. A “Run now” button and a daily cron on Railway are enough.
- **Persona:** one random female first name per store, picked at setup and saved (never shuffled per email). Signature, return address, policy URL, delay code, and currency are per-store settings.
- **Actions in v1:** the queue shows what to do (cancel, address change, 30% / 50% partial refund, full return, code, escalate). The VA still does money moves in Shopify. The app may execute them later, behind the same confirm click.
- **Stack:** same repo and Railway service. New `server/cs/` and `src/cs/` files. Additive SQLite only. No new npm packages. Tokens encrypted with the existing key.

---

## Gmail: free accounts vs Workspace

The Gmail API works on free `@gmail.com` inboxes, and 200 sends/day is under the usual free-Gmail cap of about 500 messages/day. API quota is also ample (80 million units/day before billing; a message send is 100 units). Sources: [Gmail API usage limits](https://developers.google.com/workspace/gmail/api/reference/quota), [Workspace sending limits](https://knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace) (Workspace = 2,000/day; trial = 500).

**Start the Adler House pilot on the existing free Gmail inbox** (one OAuth consent for that account). It is enough for volume.

**Move to Google Workspace before you scale past one or two stores.** Reasons that actually matter:

1. **OAuth.** Gmail send/modify scopes are restricted. An “external” app in testing mode drops refresh tokens every 7 days. Publishing it for consumer Gmail usually needs Google’s verification (and often a paid security assessment). A **Workspace internal app** used only by your own users avoids that. This is the real upgrade, not the send cap.
2. **Custom domains** (`support@adler.house`), aliases, admin control, and better deliverability.
3. **Shared inboxes.** The Gmail API cannot use UI delegation. Workspace can use one user per store, or later a service account with tightly scoped domain-wide delegation.

**Cost:** [Google Workspace Business Starter](https://workspace.google.com/pricing) is $7/user/month on the annual plan, or $8.40 on the flexible plan ([editions](https://knowledge.workspace.google.com/admin/getting-started/editions/business-editions)). One user per store: about $7 at one store, about $140 at 20. Cheap next to any helpdesk.

Do not buy Workspace for the pilot. Buy it when the second store goes live, or as soon as the 7-day token expiry becomes a chore.

---

## Cost analysis

Prices checked 13 Nov 2026. Token estimates assume one draft per non-spam email, ~2,500 input tokens (policy + email + order facts) and ~500 output tokens. A 20% spam/noise drop is already taken out of the high end of each range. Batch/Flex Vertex rates would be lower; we quote standard rates.

### Gemini on Vertex (the brain)

| Model | Input / 1M | Output / 1M | Source |
| --- | --- | --- | --- |
| Gemini 2.5 Flash-Lite | $0.10 | $0.40 | [Vertex / Model Garden](https://cloud.google.com/model-garden/pricing) |
| Gemini 2.5 Flash | $0.30 | $2.50 | same, and [Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing) (updated 30 Oct 2026) |

Approx. **per draft:** Flash-Lite **$0.00045**; Flash **$0.002**. Cached system prompts make this cheaper still.

| Volume | Flash-Lite / month | Flash / month |
| --- | --- | --- |
| 1 store · 200/day · ~6,000 emails | **~$2–4** | **~$10–15** |
| 20 stores · 4,000/day · ~120,000 emails | **~$40–70** | **~$200–300** |

Default in the spec: **Flash-Lite for classify-if-needed, Flash for the draft.** Even the expensive pair stays well under $20 at one store and a few hundred dollars at 20. Grok Bot as the brain is not costed in dollars because it is not viable: the weekly cap is shared with the rest of the business.

### Human VA (the real bill)

Offshore email-support VAs through a Philippines agency typically run about **$7–12/hour** in 2026 ([VA Masters](https://vamasters.com/cost-outsourcing-customer-service-philippines-vs-global/), [DDIY 2026 rates](https://ddiy.co/virtual-assistant-customer-support-cost/)). Some direct placements are lower. This plan uses **$8/hour** as a mid point, in the $5–8 band you asked about.

A person writing every reply from scratch at ~4 minutes each is about 13 hours/day per store, or **~$3,200/month/store**, and does not scale to 20 stores.

With our drafts and a keyboard queue (about 10 seconds to approve, ~1 minute to edit, longer for escalations), a realistic mix is **~2–3 hours of VA time/day at one store** (~$500–800/month). At 20 stores, reviewing every ticket still blows up (tens of hours/day). That is why Phase 3 promotes high-confidence, no-money intents (tracking, processing, currency FAQ) to auto-send after the numbers earn it. Target: one or two VAs plus a part-time QA manager, not a 20-person desk.

### Helpdesks vs build (software only)

| Tool | Price model | AI | Shopify | 1 store (~6,000 tickets/mo) | 20 stores (~120,000) |
| --- | --- | --- | --- | --- | --- |
| **Our app** | Vertex tokens + Railway | Draft + action JSON; human send | Already connected; v1 suggests, later executes | **~$15–40** (Gemini + Hobby) | **~$250–500** + Workspace ~$140 |
| **Solvias** | Ticket after a reply; seats and stores free | Drafts and auto-send included; **read-only** Shopify, no refunds | Shopify orders, tracking via ParcelPanel; email only | Scale €299 + €0.25 over 1,500 = **€1,424 ≈ $1,570** | Custom; at €0.25 would be **~€30k**. [Pricing](https://solvias.io/pricing), [facts](https://solvias.io/facts) |
| **Gorgias** | Ticket plans + AI Agent per automated interaction | Can refund/cancel in Shopify; AI billed extra (~$0.90 in-bundle, $1.50 overage) | Deep writes | Helpdesk alone ~$1,100+ (Advanced $750 / 5,000 + overage); with AI often **$3k–5k** | Custom, typically five figures + AI. [Gorgias pricing](https://www.gorgias.com/pricing) |
| **Richpanel** | ~$99/seat/mo + ~$0.20 per AI conversation, $200 AI minimum | AI-native, can act on orders | Strong | **~$1,300** AI + one seat | **~$24k** AI + seats. [Comparison write-up](https://fyncall.com/blog/ai-helpdesk-ecommerce/) |
| **eDesk** | Agent plans, or Shopify ticket tiers; AI **$0.99/outcome** | Agent can return/cancel | Strong, plus marketplaces | Shopify Growth/Pro tiers cover only 1–2k tickets; overage adds up fast | Better if you also sell on Amazon/eBay; not cheaper at our email volume. [eDesk Shopify round-up](https://www.edesk.com/blog/shopify-customer-service-apps/) |
| **Zendesk AI** | Per agent + $1.50–$2.00 per automated resolution | Broad, not Shopify-first | Via apps | Easily **$1k+** | High. Same Fyncall summary as above |
| **Siena AI** | $750 platform + $0.90 per automated ticket, **on top of a helpdesk** | Strong agent layer | Via helpdesk | **~$3k–4k** plus Gorgias/etc. | Very high. [Siena vs Gorgias vs Richpanel](https://www.richpanel.com/learn/gorgias-siena-vs-richpanel-cost) |

**What to borrow from Solvias (and skip buying it):** email + Shopify facts, AI in the ticket price, unlimited stores, draft-then-approve, no money writes by the AI, per-store signatures. Solvias is the closest product, and still ~50–80× our software cost at one store, and unworkable at 20 on list prices.

---

## Railway: free vs Hobby

**Free is not enough for the live app, now or later.** The [Free plan](https://docs.railway.com/pricing/plans) includes $1 of usage, caps a service at 0.5 GB RAM and 0.5 GB volume, and cannot cover an always-on desk. 0.5 GB RAM alone is $5/month at $10/GB.

**Hobby is the right long-term home for this app, including support.** Hobby is $5/month and includes $5 of usage. The current single Node/SQLite service plus a daily email batch should stay near 0.5 GB RAM and a small volume, so the bill stays **$5/month**. At 20 stores, if RAM or the SQLite volume grows, you pay only the overage (RAM $10/GB-month, volume $0.15/GB-month, CPU $20/vCPU-month). A realistic ceiling is **$10–20/month**. Hobby’s 5 GB volume cap is the thing to watch; prune old raw email after 90 days. You only need Pro if you want more collaborators or a bigger volume.

---

## Phases

**Phase 1 — Adler House pilot (this build).** `support` branch, mock mode, tests, screenshots. Then Tony connects the real Gmail and Shopify. Daily (or twice-daily) draft run. VA reviews and sends from the queue. No Google Ads or Shopify money writes. Success: a week of real mail, drafts that need only light edits, spam caught, spend on Gemini in the single-digit dollars.

**Phase 2 — up to 5 stores, including Adler Bay.** Per-store names, return addresses, GBP/UK policy pack, Workspace inboxes. QA sampling on money and risk. Optional: execute cancel / address / refund in Shopify from the same Approve click.

**Phase 3 — up to 20 stores.** Keyboard-first bulk review, auto-send for high-accuracy no-money intents, weekly QA audit, tighter retention. Labor stays a small VA + QA bench, not a desk per store.

Out of date in the attached process docs, and dropped from the build: the fixed name “Sahara”; Pinecone; GPT-4 Turbo; Telegram as the queue; the typo “Alder House”; the delay excuse about “personnel changes”; Adler Bay listed as USD/US; THANKS15 vs THANKS15OFF (we use **THANKS15OFF**); a new Postgres/Next.js app. Telegram and “escalate to a human” become the Support queue.
