# Nightly media buyer (Google Ads)

Claude acts as the Google Ads media buyer for each store. A scheduled task runs every night at **00:00 Vancouver** (the Google Ads accounts' time zone, so the day just ended is complete). Each run continues the same session, reads its memory, writes a short report per store, and saves what it learned.

It **suggests**. It changes nothing in Google Ads on its own. To apply a suggested Adler Bay change, Tony replies **"do it"** in that night's session. Adler House is run by a hired media buyer (Guy Ads): Claude never edits it, and phrases its suggestions as "ask your media buyer to…".

| Store | Desk slug | Google Ads account | Composio account | Who runs ads |
| --- | --- | --- | --- | --- |
| Adler House | `adler-house` | 5957841942 (CAD) | `googleads_coft-refall` | Guy Ads (hired media buyer) |
| Adler Bay | `adler-bay` | 5563750550 (CAD) | `googleads_chest-damped` | Tony |

## What it reads

| Source | Tool |
| --- | --- |
| The report block (revenue, spend, real ROAS, CPC, true profit, MTD, break-even) | MOAR Desk `pnl_media_buyer_update` (kind daily) |
| Margin, break-even incl. fixed costs, alerts | MOAR Desk `pnl_cfo_brief` |
| Per-day real ROAS for the 3- and 7-day windows | MOAR Desk `pnl_month` |
| Campaigns: budget, tROAS, spend, clicks, Google conv. value, last 14 days | Composio `GOOGLEADS_SEARCH_GAQL` on `campaign` |
| Who changed what, last 30 days | Composio `GOOGLEADS_SEARCH_GAQL` on `change_event` |
| Memory: past changes, watches, learnings | Desk change log (`pnl_month` ACTION column) + earlier reports in the session |

## Scale rules

Judge on **real ROAS** = store revenue from our Shopify orders ÷ Google spend (what the desk shows). Google's own ROAS is a second opinion only: it under-counts Adler Bay badly and drops to zero on tracking outages.

**BE** = the desk's break-even ROAS for the month (`Break-even ROAS` line).

1. **Never decide on one day.** Use the last 3 days, and check the last 7. One great or awful day is noise at 2–5 orders a day.
2. **Enough data.** A 3-day window with under 3 orders and under 2× the average order value in spend is "too early": hold.
3. **The ladder** (3-day real ROAS):

   | 3-day real ROAS | Action |
   | --- | --- |
   | under 0.8 × BE | **Cut 20–30%** (or raise tROAS 20 points). Two days in a row under 0.7 × BE: cut now even inside a watch. |
   | 0.8–1.0 × BE | **Cut 10–20%** |
   | 1.0–1.25 × BE | **Hold** |
   | 1.25–1.5 × BE and MTD margin over 10% | **Scale +10–15%** |
   | over 1.5 × BE, 7-day over 1.25 × BE, MTD margin over 10% | **Scale +15–20%** |

4. **Steps.** At most ±20% per move up, ±30% down. Bigger jumps reset Google's learning and swing ROAS (see the late-November 160→450 jumps).
5. **One lever at a time.** Budget or tROAS on a campaign, not both on the same day, so the next 3 days say which one worked.
6. **3-day watch.** After any change (by anyone), no further change on that campaign for 3 days, except the emergency cut in rule 3. Each night reports "day N of 3" and the result at day 3: kept, reversed, or next step.
7. **Month margin wins.** If MTD true profit is negative, no scaling anywhere, even on a good 3 days. Fix the losers first.
8. **Holidays and sales.** Dec 24–26, Jan 1 and big sale days are not a basis for scaling. Note them and wait.
9. **Tracking first.** Spend with zero Google conversion value on a day the store had orders = tracking problem, not a bad day. Flag it and don't cut on it.
10. **Learn.** Every night, one line: what a past change actually did. Rules that keep proving wrong get a note in memory, not a silent change.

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

Verdicts: 🟢 HOLD, 🚀 SCALE, 🔴 CUT, ⏸ PAUSE, ⚠️ CHECK (tracking or data problem).

## Memory

Two places, both durable:

- **Desk change log.** Google budget, tROAS and status changes sync in automatically (`change_event`). Each night the run also adds one note per store with `pnl_log_change` (kind `note`, channel `google`, dated yesterday), starting "Media buyer:": verdict, budget, 3-day real ROAS vs BE, open watches with their day count, and the learning. They show in the P&L ACTION column. The run reads them back through `pnl_month`.
- **The session.** The scheduled task fires into the same Claude session every night, so every earlier report is in the conversation. Tony replies "do it" there.

People are named (Guy Ads, Tony). Email addresses are never written to memory or the report.

## Schedule

Scheduled task "Nightly media buyer", cron `2 8 * * *` UTC = 00:02 Vancouver in winter (PST). In summer (PDT) it runs at 01:02; move it to `2 7 * * *` in March if wanted. The full prompt is stored on the task: the scale rules and report format above, plus the hard rules: never touch Adler House ads, never change Adler Bay without "do it", never change prices, products or Shopify, never send email, never push to git.
