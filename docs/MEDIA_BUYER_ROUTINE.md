# Nightly media buyer (Google Ads)

Claude acts as the Google Ads media buyer for each store, working with the CFO routine (`docs/CFO_ROUTINE.md`). **The goal is true profit**, not revenue or Google ROAS. A scheduled task runs every night at **00:00 Vancouver** (the Google Ads accounts' time zone, so the day just ended is complete). Each run continues the same session, reads its memory, writes a short report per store, and saves what it learned.

It **suggests**. It changes nothing in Google Ads on its own. To apply a suggested Adler Bay or Urban Parker change, Tony replies **"do it"** in that night's session. Adler House is run by a hired media buyer (Guy Ads): Claude never edits it, and phrases its suggestions as "ask your media buyer to…".

| Store | Desk slug | Google Ads account | Composio account | Who runs ads |
| --- | --- | --- | --- | --- |
| Adler House | `adler-house` | 5957841942 (CAD) | `googleads_coft-refall` | Guy Ads (hired media buyer) |
| Adler Bay | `adler-bay` | 5563750550 (CAD) | `googleads_chest-damped` | Tony |
| Urban Parker | `urban-parker` | 4865513156 (CAD) | `googleads_eared-hull` | Tony |

## What it reads

| Source | Tool |
| --- | --- |
| **Start here.** Per product: image + title, status, price, cost, season fit, spend / revenue / ROAS by day, 3- and 7-day, flags and draft hints; per store day-by-day spend and sales | MOAR Desk `media_buyer_snapshot` (one call, all stores) |
| Anything else in the desk database (read-only SQL) | MOAR Desk `desk_schema` → `desk_query` |
| The report block (revenue, spend, real ROAS, CPC, true profit, MTD, break-even) | MOAR Desk `pnl_media_buyer_update` (kind daily) |
| True profit 3 / 7 days / MTD, break-even (variable and incl. fixed), refunds %, COGS %, checks | MOAR Desk `pnl_true_profit` |
| CFO alerts and ranked actions | MOAR Desk `pnl_cfo_brief` |
| Attribution: Google state (live/test), click match %, Merchant Center ID, fixes | MOAR Desk `tracking_summary` |
| Products losing money in ads (Mondays, or COGS over target) | MOAR Desk `pnl_products_cogs` |
| Per-day real ROAS for the 3- and 7-day windows | MOAR Desk `pnl_month` |
| Campaigns: budget, tROAS, spend, clicks, Google conv. value, last 14 days | Composio `GOOGLEADS_SEARCH_GAQL` on `campaign` |
| Who changed what, last 30 days | Composio `GOOGLEADS_SEARCH_GAQL` on `change_event` |
| Memory: past changes, watches, learnings | Desk change log (`pnl_month` ACTION column) + earlier reports in the session |

## Profit rules

**Real ROAS** = store revenue from our Shopify orders ÷ Google spend. **BE** = `break_even_roas` from `pnl_true_profit` (COGS, fees, refunds, media buyer fee). Daily budget calls use BE, because fixed costs don't grow with spend. The month must also clear `break_even_roas_incl_fixed`.

1. Never decide on one day: 3-day window, confirmed by 7 days. Under 3 orders and under 2× AOV spend = too early, hold.
2. 3-day real ROAS under 0.8 × BE: cut 20–30% (or tROAS +20 pts). 0.8–1.0 × BE: cut 10–20%. 1.0–1.25 × BE: hold. 1.25–1.5 × BE with 7-day margin over 10%: +10–15%. Over 1.5 × BE, 7-day over 1.25 × BE, margin over 10%: +15–20%.
3. At most +20% / −30% per move. Budget or tROAS on a campaign, not both on one day.
4. 3-day watch after any change by anyone; each watch is judged on profit at day 3. Emergency cut: 2 days in a row under 0.7 × BE.
5. Store losing money over 7 days: no scaling there. No scaling on Dec 24–26, Jan 1 or big sale days.
6. Profit leaks come before budget moves: refunds over 8%, COGS over target, missing supplier invoices. They all raise BE.
7. Tracking first: test mode, click match under 50%, no Merchant Center ID, or $0 Google value on a day with orders → ⚠️ CHECK and the one fix. Don't cut on bad data.
8. Move money toward the store with the most profit per extra dollar, within the step limits.

## Working with the CFO

The nightly run writes a "Media buyer:" note per store in the desk change log. The Monday CFO report (`CFO weekly report` task) reads the week's notes and budget changes, grades each change on the profit of the 3 days after, proposes next week's budget mix across stores (±20%), and writes a "CFO:" note per store. The media buyer reads those notes the next night and follows the guidance.

## Report format

Phone-first. Plain words. No jargon without a 5-word explanation.

```text
Adler House

<pnl_media_buyer_update daily block, unchanged>

🟢 HOLD — keep $55.95 CAD/day
Why: last 3 days ROAS 3.1 vs 1.76 break-even, but it's Christmas week.
Watching: Dec 23 budget $100.95 → $55.95 + tROAS 200% (your media buyer) — day 2 of 3, so far ✅ ROAS up.
Do: nothing tonight.
Ask your media buyer: …            (Adler House only, max 1)

Adler Bay
…
🔴 CUT — $20 → $16 CAD/day on PMAX WINTER DEC 18
Reply "do it" to apply.

Learned: …                          (1 line)
Want a deeper look? …               (optional, 1 line)
```

Wrong-season or no-sales products with spend (`hint: "draft?"` in `media_buyer_snapshot`): list them as "Draft?" with title, spend and why. Drafting is `ads_set_draft` (dry run first, then `confirm=true`) only after Tony says yes; Adler House products are suggestions to Tony only.

Verdicts: 🟢 HOLD, 🚀 SCALE, 🔴 CUT, ⏸ PAUSE, ⚠️ CHECK (tracking or data problem).

## Memory

Two places, both durable:

- **Desk change log.** Google budget, tROAS and status changes sync in automatically (`change_event`). Each night the run also adds one note per store with `pnl_log_change` (kind `note`, channel `google`, dated yesterday), starting "Media buyer:": verdict, budget, 3-day real ROAS vs BE, open watches with their day count, and the learning. They show in the P&L ACTION column. The run reads them back through `pnl_month`.
- **The session.** The scheduled task fires into the same Claude session every night, so every earlier report is in the conversation. Tony replies "do it" there.

People are named (Guy Ads, Tony). Email addresses are never written to memory or the report.

## Schedule

Scheduled task "Nightly media buyer", cron `2 8 * * *` UTC = 00:02 Vancouver in winter (PST). In summer (PDT) it runs at 01:02; move it to `2 7 * * *` in March if wanted. The full prompt is stored on the task: the scale rules and report format above, plus the hard rules: never touch Adler House ads, never change Adler Bay without "do it", never change prices, products or Shopify, never send email, never push to git.
