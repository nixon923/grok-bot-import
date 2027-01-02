# P&L desk (R107 → R112)

The per-store P&L (sidebar → Ads → P&L). One row per **reporting day** (one clock for every store, default Vancouver; Settings → Reporting time zone). **Store time** shows one store on its own Shopify days, only to match Shopify admin. Three views of the same month:

- **Overview** (default) — net profit month to date, run-rate for the month, revenue / ad spend / ROAS vs break-even / MER, daily profit bars, where the money went (% of revenue), channels (reported vs actual ROAS), up to 3 alerts.
- **Weekly** — the old weekly ROAS grid.
- **Monthly** — the full day sheet. Read-only; **Edit** turns on typing over cells.

One **Refresh** updates everything (see below). Drop supplier invoice PDFs anywhere on the page.

## R108 order ledger (exact numbers)

`pnl_orders` + `pnl_order_refunds`: every Shopify order, synced incrementally by `updated_at` (sorted ascending, so a capped run resumes). Normal refresh = **one Admin GraphQL call**. The first run backfills from 2026-08-01; Shopify only returns ~60 days without `read_all_orders`, so the ledger is trusted from the first day it actually holds (`covered_from`). Older days keep the snapshot / sheet values.

From the ledger, per order:

- **Revenue** = Online Store subtotal after discounts, ex VAT when prices include tax. **Shop app orders go to Shop Rev only** (fixes Revenue/ROAS inflated by Shop sales).
- **Refunds** on the day the money went back. Chargebacks (disputes) still come from the snapshot and are added.
- **Cancelled** orders are not sales (revenue and their refunds both drop out). If the order had already shipped or been invoiced, its COGS stays as a loss (`cancelled_lost`).
- **Fees** = real Shopify Payments fees from the order's transactions (only when in store currency); else 2.9% + 0.30 (PayPal 3.49% + 0.49), plus the payout FX % unless Shopify already charged a conversion fee. Fees are kept on refunds/cancels (Shopify keeps them).
- **COGS** = supplier invoice line for the order (exact) → Shopify unit cost × qty → target %. Cancelled or fully refunded **before shipping** = 0.
- **Shop Ads** (no API) = Shop orders × CAC (Settings: CAC, small-order CAC, "small = under"). Typed cells still win.

## Where each number comes from (priority, top wins)

| Cell | Sources |
| --- | --- |
| Revenue, Refunds, Fees, Orders | manual → order ledger → live snapshot (`metrics_daily_snapshot`) → imported sheet |
| GAds CAD, Clicks | manual → live snapshot (reporting day) → sheet. In Store time: Google spend on the store's own day (hourly) first |
| Shop Rev | manual → order ledger → sheet → live Shop channel gross |
| Shop Ads | manual → sheet → Shop orders × CAC |
| VA | manual |
| COGS | manual → order ledger (per order: invoice → Shopify cost → target %) → invoice-covered day → top-up % → target % |
| Fixed | fixed costs (Shopify plan, apps, chargeback.io, API…) spread evenly over the month's days |

Every cell shows its source (corner tick: amber manual, grey sheet, green invoice; italic = estimate). Imported sheet values that differ from the live value get a red corner (“sheet diffs”) so the old numbers can be reconciled. Click any input cell to type over it; empty restores live.

## Rules

- Revenue = Online Store gross after discounts, before refunds. Refunds are their own column. Shop channel is separate.
- Profit = Revenue + Shop − Refunds − Fees − Google (store currency) − MB fee − Shop Ads − Meta − COGS − VA. The old sheet did not subtract refunds; Settings has a toggle.
- Net profit = Profit − fixed costs. Overview "on pace for" = MTD profit + last-7-day average × days left − the month's fixed costs.
- ROAS colours: red < 1, amber < break-even, plain, green ≥ 2, **solid green ≥ 3** (Settings).
- Channels: *Reported* = server-tracked conversion value sent to Google / Meta; *Actual* = ledger orders whose last paid click was that channel (`tracking_order_attribution`).
- Google spend is billed in CAD. CAD → store currency is fixed (Adler House 0.71) or daily ECB (Adler Bay), plus an optional card FX fee.
- Days: every saved order, refund and ad change keeps its exact time; its `day` is that time on the reporting clock (`desk/clock.js` recomputes them when the zone changes). Google Ads days are America/Vancouver, **UTC−7 all year since March 2026**, so spend and sales already share the day. In winter Adler House (Los Angeles) is an hour off Vancouver, Adler Bay (London) 7 hours. Payouts stay on the shop's day.
- Store time only: One hourly GAQL query per store per refresh moves spend into the shop’s own day (`pnl_ads_shopday`).
- Fees on live days come from the snapshot (real Shopify Payments fees when known, else the estimate incl. the 1.5% payout conversion for GBP). Imported days use the sheet formula (Rev + Shop) × 2.9% + $0.30.
- MB fee: Adler House 10% from 2026-10-14.
- BEROAS / TROAS = (1 + MB%) ÷ (1 − COGS% − fee% − refund% − margin), shown at the target COGS and at the month’s actual COGS.

## COGS

- **WinWin (current):** one PDF per store per day via WhatsApp. Save the PDFs, then **drag them onto the P&L page** (many at once). The Settlement List is read with pdf.js: order ref (`ABAY2588`), product cost, ship + service fee, duty, total. The store comes from the order prefix, the invoice number dedupes, USD → store currency uses the latest rate. Each line makes that order's COGS exact; the Overview alert lists shipped orders still without an invoice after 3 days.
- **BuckyDrop history:** Invoices & COGS → *Paste order costs* (`#AH1301 12.40` per line), or ask Claude/Grok to call `pnl_add_invoice` with `lines`. Replaces the top-up spread for those orders.
- **Invoices (generic):** paste the supplier’s per-order text or upload the PDF (best-effort text read). Lines are matched to the order’s shop day via `tracking_order_attribution`; set “Covers orders from/to” so those days show as invoiced. Claude/Grok can add invoices with the MCP tool `pnl_add_invoice` (pass the text or the lines). Set **Invoices start** in Settings once the switch is final.
- **Top-ups (legacy):** BuckyDrop prepay, spread over the month as one COGS %. December 2026 top-ups are marked *shared*: stores in the same `topup_pool` (buckydrop = Adler House + Adler Bay) split them by USD revenue share.

## Change log

Budget / tROAS / pause changes: logged by hand (click the Action cell), via MCP `pnl_log_change`, imported from the sheet ACTION column (`130>160` = budget 130 → 160), and synced from Google `change_event` once a day and on “Rebuild month” (≤ 30 days back). Meta and Shop channels are ready in the same log.

## Refresh / API use

- Page loads read SQLite only.
- **Refresh** (60 s cooldown per store): order ledger (≈1 Shopify call) → snapshots only for days of the month that are missing plus the last 3 days → shop-day Google spend (1 GAQL) → budget / tROAS / status changes (1 GAQL).
- ••• → *Rebuild whole month* re-reads every snapshot day of the month.
- “Refresh all stores” (Command Center / Attribution) and the scheduled sync also run the incremental order ledger.
- Budget changes on one day roll up into one total: `Budget 160→210` (hover for each campaign).

## Import

The Aug–Dec 2026 history from both sheets is committed in `server/pnl/desk/seed.js` and imported once at boot. To re-import a changed tab: Import → paste the whole tab (select all, copy) → Check → Import. Only input columns are read; formulas are recomputed. A live read with the service account is `POST /api/pnl/desk/import/sheet {store, sheet_id, tab}`.

## API (admin)

`GET /api/pnl/desk/stores` · `GET /api/pnl/desk/month?store=&month=YYYY-MM` · `PUT /api/pnl/desk/cell` · `GET|PUT /api/pnl/desk/settings` · `GET|POST|DELETE /api/pnl/desk/changes` · `GET|POST|DELETE /api/pnl/desk/invoices` (+ `/parse`, `/pdf`, `/drop?name=`) · `GET|POST|DELETE /api/pnl/desk/fixed` · `GET|POST|DELETE /api/pnl/desk/topups` · `POST /api/pnl/desk/import/{paste,sheet,seed}` · `POST /api/pnl/desk/refresh`

## R109 — CFO

**Fees (bug fixed).** The ledger asked Shopify for `rateFee`, which does not exist, so every order fell back to the estimate. It now reads `fees { type rateName amount flatFee taxAmount }` per transaction: the exact processing fee (domestic 2.8% + 30¢, international 3.5% + 30¢ on Basic, Canada) plus `international_currency_payout_fee` and any local-currency conversion fee. Real fees are used as-is. Orders without fee data (PayPal, or not re-read yet) use the estimate: `% + fixed + payout FX`, plus `local_fx_fee_pct` (1.5%) when the customer paid in another currency. Ledger v2 re-reads every order from Aug 2026 once (status `rereading`) to pick up fees, presentment currency and line items. The overview shows "Fees exact from Shopify" or the share still estimated.

**FX.** Fixed costs in any currency convert at the ECB month rate (CAD costs were not converted before). Adler House Google spend now uses the daily rate. All-stores converts each store day at that day's USD rate.

**Copy for the media buyer.** *Yesterday* copies yesterday, the day before, and month to date (through yesterday). *Month* copies the month. ROAS is actual (our revenue ÷ Google spend), profit is net (after fixed costs), CPC in store currency. `GET /api/pnl/desk/report?store=&kind=daily|yesterday|month`.

**Channels per store** (Settings → Channels): Google, Shop, Meta, Email. Each shows Rev, Ads and actual ROAS (Meta revenue = last paid click Meta; Email = last click email/SMS). The `email_ads` and `other` cells can be typed.

**All stores (USD).** Store dropdown → *All stores · USD*: the same Overview / Weekly / Monthly views, summed in USD, with a per-store table. Refresh refreshes every store.

**Monthly boxes.**
(R111 replaced these with the break-even ladder, grouped fixed costs, variable costs and Product prices — see below.)
- *Product COGS*: per product, invoiced cost (allocated across order lines) vs price. Over `cogs_high_pct` (33%) means raise the price; under `cogs_low_pct` (30%) means there's room. The suggested price is code-only: unit cost ÷ target %, grossed up for fees and refunds, snapped up to x4.99 / x9.99. *Apply* sets that price on every variant (mixed prices scale), keeps each compare-at discount (rounded up to $5, at most 2×, GMC rule) and, if ticked, sets the Shopify unit cost to the invoiced cost. It never changes product status. Every change is logged in `pnl_price_changes` and the change log.

**Claude (MCP).** `pnl_cfo_brief` (all stores, ranked actions), `pnl_all_stores`, `pnl_media_buyer_update`, `pnl_products_cogs` (read-only; price changes stay a human click), `pnl_fixed_costs`, `pnl_variable_costs`.

**Grok / QuickBooks (`/bot/v1`, Bearer intake token).**
- `GET /bot/v1/pnl/stores` · `GET /bot/v1/pnl/brief?month=` · `GET /bot/v1/pnl/report?store=&kind=`
- `GET|POST /bot/v1/pnl/fixed-costs` — `{store, costs:[{name, amount, currency, cadence: month|year|week|day, category, start_month, end_month, ext_id, note}]}`. Matches on `ext_id` (the QuickBooks id), then name; source `grok`.
- `DELETE /bot/v1/pnl/fixed-costs/:id`
- `POST /bot/v1/pnl/variable-costs` — `{store, entries:[{date: YYYY-MM-DD | YYYY-MM, field: va|other|email_ads|shop_ads|meta_ads, amount, mode: set|add}]}`. A month spreads evenly over its days.

## R110 — Books bridge (CFO routine)

Everything a Claude CFO needs to keep QuickBooks and the desk in step. Reads are SQLite only; nothing here posts to QuickBooks. Claude posts with the QuickBooks tools (Composio) only after the owner says yes, then records it.

**Payouts** (`pnl_payouts`, `server/pnl/desk/payouts.js`). Shopify Payments payouts with Shopify's own summary per payout: gross charges, fees, refunds, chargebacks/adjustments, reserves, net, status, currency. Synced on every desk Refresh and the scheduled sync (one Admin call, re-reads the last 10 days so scheduled → paid updates). Needs `read_shopify_payments_payouts`; without it the status is `no_scope` and the CFO report says so.

**Bank of Canada rates** (`bocfx.js`, `pnl_fx_boc`). The books are in CAD at the BoC monthly average, so the books bridge uses the Valet API (USD, GBP, EUR, CNY, AUD), once a day. Missing months fall back to ECB and are flagged `ecb_fallback`. `pnl_fx_cad` gives the month average and the rate on a day (month-end revaluation).

**GST.** Ledger v3 reads `taxLines`, so each order stores GST/HST and PST/QST collected (Canadian orders only; US/UK tax lines are ignored). Bumping to v3 re-reads every order once. `pnl_gst` gives GST34 line 101 (all sales incl. zero-rated exports, CAD) and line 103 (GST/HST collected − given back on refunds). ITCs come from QuickBooks. The ledger starts Aug 2026: earlier days say `coverage` and need QuickBooks.

**True profit for any period** (`pnl_true_profit`). Default the last 14 days ending yesterday (Vancouver): per store the period, the period before, month to date and trailing 4 weeks, in store currency plus CAD (BoC) and USD; ROAS vs break-even (and incl. fixed costs), COGS invoiced share, fee estimate share, payouts in the period, checks (ledger, payouts scope, uninvoiced shipped orders, estimated COGS/fees, ROAS under break-even, loss, refunds, chargebacks, failed payouts) and deadlines in the next 60 days.

**Month-end journal entries** (`pnl_books_month`). Per store, balanced to the cent, with DocNumbers `Y<fy>-<kind>-<store>-<yymm>` (fiscal year Aug–Jul, Y1 from 2025-08-13):

- `payouts` method (default, cash, matches Airwallex deposits): `Y2-SHOP-AH-2612` in the payout currency at the BoC monthly rate. Dr Airwallex USD (net), merchant fees, refunds, chargebacks, reserve / Cr sales ex GST, GST/HST payable, PST/QST payable. Anything Shopify's summary does not explain goes to Shopify clearing and is flagged.
- `clearing` method (accrual, from the order ledger): `Y2-SALES-AH-2612` in CAD (Dr clearing, refunds ex tax, fees / Cr sales, shipping, GST, other tax) + `Y2-PAYOUT-AH-2612` (Dr bank, chargebacks / Cr clearing). What is left in clearing is timing + FX.

Each entry shows `proposed` or `posted` (+ QuickBooks id). Desk COGS is shown for comparison only: the books book COGS from BuckyDrop/WinWin wallet usage. PayPal orders are not in Shopify payouts and are flagged. `before_posting` lists the checks (DocNumber not in QuickBooks yet, bank-feed deposits not already booked as sales, account ids mapped, owner said yes).

**Accounts** (`pnl_books_accounts`). Roles → QuickBooks account name + id, per store or for all: `sales`, `shipping_income`, `refunds`, `chargebacks`, `merchant_fees`, `gst_payable`, `pst_payable`, `other_tax`, `clearing_shopify`, `clearing_paypal`, `bank_payout`, `reserve`. Defaults are names (`Sales - Adler House`, `Airwallex USD`…); Claude looks the ids up once and saves them.

**Posted log** (`pnl_books_mark_posted`, `pnl_books_posts`). Journal entries (DocNumber + QuickBooks id), matched deposits (ref = payout id), reconciliations. Unique on DocNumber + kind + ref, so a doc is recorded once.

**Deadlines** (`pnl_cfo_calendar`). Fiscal year end Jul 31, corporate tax balance (Oct 31), T2 (Jan 31), GST34 (Mar 31), BC annual report (by Oct 13), T4/T5 (Feb 28, only if salary/dividends), monthly close (the 10th). Overdue items show for 60 days.

API (admin): `GET /api/pnl/desk/books/{true-profit,month,payouts,gst,accounts,posted}`. Bot (Bearer): `GET /bot/v1/pnl/true-profit`, `GET /bot/v1/pnl/books?month=`.

## R111 — Active-only COGS check, order reconciliation

**Product COGS (active only).** The high / low lists only show products that are **ACTIVE** on Shopify. Draft, archived and deleted products are counted (`not_active`) but not listed. Status is read on every Refresh: one Admin call (`nodes`) per 250 products sold in the last 120 days, stored in `pnl_product_status`; the product lookup index is a fallback. Products with no status yet are still listed (`status_unknown`) until the next Refresh. `pnl_products_cogs`, the CFO brief and the weekly CFO routine use the same lists.

**Orders vs invoices** (Monthly → box under Product COGS; `GET /api/pnl/desk/reconcile?store=&month=` (`&format=csv`), MCP `pnl_reconcile_orders`). Every Shopify order of the month, with revenue, refunds and fees from the Admin API, against the supplier invoice lines on file. Same per-order maths as the P&L (`orderFee` / `orderCogs` in `ledger.js`). Checks:

- shipped 3+ days ago with no invoice line
- supplier billed a cancelled order (ask for credit)
- order on two invoices
- invoice cost more than 25% (and $3) off the Shopify unit cost (`reconcile_cost_gap_pct`)
- order loses money before ads
- invoice line with no Shopify order

Where the numbers come from: **Shopify needs no statement.** Orders, refunds, real Shopify Payments fees and payouts are all read by API on Refresh. **Supplier cost has no API**, so the WinWin / BuckyDrop settlement PDFs dropped on the P&L page (or pasted lines, or `pnl_add_invoice`) are what make each order's COGS exact. Bank deposits are matched to payouts in QuickBooks by the CFO routine.

## R111 — Profit tracking

**Variable costs** (••• → *Variable costs*, table `pnl_variable_costs`). Money that goes out because orders happen but is not ads, COGS or a payment fee. Each lands on its day and comes off profit (new `Var` column, P&L line *Variable*).
- *One-off bill*: amount × times on a date (a chargeback.io bill, "chargeback.io auto-refund" 3 × US$15, a Kie top-up).
- *Per order*: amount × orders (Online + Shop) each day. *Per refund*: amount × refunds each day (the ledger counts them). *% of revenue*: share of revenue + Shop.
- The Shopify chargeback fee (per-store dispute fee, default 15) is already inside Fees. The Variable box shows it greyed ("in Fees") and never adds it twice. VA and typed *Other* cells show there too.
- API: `GET|POST /api/pnl/desk/variable`, `DELETE /api/pnl/desk/variable/:id?store=`. MCP: `pnl_variable_items` (the older `pnl_variable_costs` still writes VA / other / email day cells).

**Break-even ladder.** The Google ROAS you need, one layer of cost at a time, at this month's revenue: *Product, fees & refunds* (COGS, Shopify fees, refunds, media buyer fee) → *+ Variable costs* → *+ Shop, Meta & email ads* → *+ Fixed costs* = true break-even (amber), next to ROAS now. A layer that is zero is left out. Net margin targets (10–40%) use every cost. ROAS is Online revenue ÷ Google spend, so when Shop revenue exists the break-even scales by Online's share of revenue. Same numbers on Overview (compact) and in `pnl_cfo_brief` (`true_break_even_roas`).

**Fixed costs by category.** The Monthly box groups costs (Platform, Apps, Software, Wages, Services, Banking, Other, Uncategorised) with per month, % of revenue on pace, and per order on pace. Click a group for its items. In the drawer, change a cost's category inline; costs not running this month are folded away.

**Product prices** (was Product COGS). Shopify status, price and unit cost now are read on every Refresh (at most every 30 min, one Admin call per 50 products, table `pnl_products`). Columns: Sold, Price (Shopify now, before discounts), Cost (landed cost per unit from invoices; amber "Shopify $x" when Shopify's unit cost differs by ≥ 5% / $0.50), COGS % (cost ÷ what a sale really brings in at today's price after its usual discounts and VAT), BE ROAS (this product, after all costs), Profit / sale (at the store's ROAS now, after every cost), verdict. Tabs: *Over 33% COGS* (underpriced), *Under 30%* (room to lower), *Cost off*, *All active*. Only active products appear; drafts, archived and deleted products that still sold are listed under "sold but not active". Two separate buttons replace the old cost checkbox + Apply: **Price → $x** (sets the suggested charm price on every variant, compare-at kept ≤ 50% off) and **Cost → $x** (sets the Shopify unit cost to the invoiced cost, so orders not yet invoiced estimate COGS right). Both ask first and are logged; neither changes product status.

**Orders vs invoices** (••• → *Invoices & COGS* → *Match*). Orders are what customers bought (Shopify). Invoices are what the supplier charged per order. Every invoice line is matched to its order by number; a matched order's COGS is the invoice amount, the rest use the Shopify unit cost until invoiced. The Match tab shows per month: invoiced / shipped with no invoice / not shipped / cancelled, invoice lines with no order, invoiced COGS %, invoice vs Shopify cost, and per order the products, what they sold for (before order discounts), invoice, Shopify cost and COGS %. Products whose Shopify cost is off are listed with *Update* / *Update all*. Lines saved before their order reached the ledger re-attach on the next look. Dropping PDFs shows *Check match*. API `GET /api/pnl/desk/match?store=&month=`; `GET /api/pnl/desk/invoices/:id` now includes each line's order. MCP `pnl_invoice_match`.

## R112 — Clearer views

- **Overview**: four tiles (net profit + pace, ROAS vs true break-even with a plain verdict, revenue + per order, ad spend + MER), then Today / Yesterday / Last 7 days, *Needs attention*, and *Where each $100 goes* (one bar: product cost, ads, fees, refunds, other costs, fixed, profit). Charts and channel tables moved out; the Monthly sheet keeps channel columns.
- **Weekly**: a calendar like the old sheet. One block per week, Mon–Sun + Week total; rows Revenue, Ads (ad-account currency and store currency when they differ), ROAS, Profit, Changes. Click a Changes cell to log a change.
- **Monthly cards**: Break-even (true break-even, ROAS now, net-margin targets, one bar showing what each cost layer adds), Fixed costs (total, % of revenue, per order, categories with a share bar; click to open), Variable costs (total and each item with how it's counted), Product prices (tabs Underpriced / Room to lower / Cost off / All active, a one-line explanation, columns Price, Cost, COGS, Profit / sale, one button per decision).

**Invoice check** (••• → Invoices & COGS → *Check*, replaces *Match*). One number: the share of shipped orders this month that have a supplier bill (billed orders use the bill as their real product cost). Then three questions, each green when clear: *Shipped, not billed yet* (profit uses Shopify's cost until the bill comes), *Billed by mistake?* (bill lines for orders that don't exist or were cancelled — ask the supplier for it back), *Supplier cost changed* (bills don't match Shopify's cost — Update / Update all). Overview's alert counts only orders shipped 3+ days ago.

Applying a price keeps the compare-at at the same % off (rounded up to $5) and never lowers it (still ≤ 2× price). The desk reads back the saved prices and reports if Shopify kept the old one.

## R113 — Medium-risk orders

Monthly → card under Fixed / Variable costs. For the month shown **and the month before**: how many orders Shopify marked **medium risk** turned into a **chargeback**, a **return / refund** (money back after it shipped), or were **cancelled before shipping**, and how many had no problem. These sit next to the same chargeback / return rates for the store's other orders. *N problem orders* lists each one with its dispute status, the refund, and the support desk's order-check answer ("said it was them", "no reply"…).

- **Risk level:** order ledger v4 reads `risk { recommendation assessments { riskLevel } }` on every order (`pnl_orders.risk_level`). Bumping the version re-reads every order once. Orders the support desk emailed through *order checks* (`cs_order_checks`) count as medium too. If the token or API version can't read risk, the ledger drops it once (`no_risk`) and the card says the levels aren't loaded.
- **Chargebacks:** Shopify Payments disputes (`store_disputes`, refreshed with the snapshots on Refresh), matched by order number. Inquiries count too. A chargeback outranks a refund on the same order.
- **120-day window:** card chargebacks can arrive up to 120 days after the order. Each month shows *open · date* (month end + 120 days) until then, so its numbers can still go up. After that date it shows *closed*.
- API: `GET /api/pnl/desk/risk?store=&month=` (`server/pnl/desk/risk.js`).

## R114 — Invoice overview

••• → *Invoices & COGS* → *Invoices* → click an invoice (or *Overview* on the drop toast after dropping one PDF). One supplier bill next to the Shopify orders it bills:

- **One sentence**: COGS % vs target, how far the bill is from the estimate, ROAS now vs this bill's break-even, how many products to raise.
- **Tiles**: Shopify orders (revenue, count, avg order, cancelled) · True cost (bill) vs the estimate the P&L used before the bill (Shopify unit cost, else target %) · COGS % of revenue (true, est, target) · Profit before ads (per order, fees, refunds) · Break-even ROAS (incl. media buyer fee) vs ROAS now. Bill split product / ship + fee / duty when the PDF has it.
- **Products**: units, Shopify price now, est. and true cost per unit (bill split across an order's items by Shopify cost, else by line value), COGS % at today's price, break-even ROAS, verdict *Raise price* (over `cogs_high_pct`) / *Room to lower* (under `cogs_low_pct`) / *OK*. Buttons: **→ $x** (charm price at the price target, same apply as Product prices) and **Cost $x** (set Shopify unit cost to the billed cost). Both ask first. Cancelled orders are left out of product prices.
- **Orders** (*Show N orders*): sold, est., true, fees, profit before ads, COGS %; flags cancelled-but-billed, refunds, and orders on two bills. Lines with no Shopify order are listed under the table.

Code only, no AI. API `GET /api/pnl/desk/invoices/:id/overview` (`server/pnl/desk/invoiceOverview.js`). MCP `pnl_invoice_overview` (`invoice_id`, or `store` for the latest).

## R115 — Orders vs invoices, invoice summary, product prices (made plain)

One component (`src/pnl/CostViews.jsx`) for all three places that compare cost:
the Monthly card *Orders vs invoices*, ••• → *Invoices & COGS* → *Orders* (replaces *Check*), and
one invoice (*Invoices* → click a bill, or **See summary** on the drop toast).

- **Summary**: Estimated (what the P&L counted before the bill: Shopify unit cost, else the COGS target %) → Actual (supplier invoice) → Difference, always in words: **$12.75 more** (red, paid more than estimated) or **$1.25 less** (green, saved). One sentence under it.
- **Orders**: newest first. Order, date, product photos, Estimated, Actual, Difference. Orders with no bill show a tag instead (*Not billed yet*, *Not shipped*, *Cancelled, billed*, *No Shopify order*). Tap an order to see each product with its photo, variant, sold-for price and Shopify cost. Filters only appear when they have rows: *Cost more*, *Not billed*, *Check* (cancelled but billed, billed twice, invoice lines with no order). 12 rows, then *Show all*. CSV stays on the Monthly card.
- **Product prices**: photo, units sold, Price, Cost (amber "Shopify says $x" when Shopify's cost is off, else cost as % of price), **Profit / sale**, **Break-even ROAS**, one button (*Raise to $x* / *Lower to $x* with what it does to profit per sale, or *Set cost $x*). Tabs *Raise price*, *Can lower*, *Fix cost*, *All*, most sold first. A two-line legend explains both numbers.
- **Per-sale maths** (`unitEconomics` in `products.js`, the owner's unit-economics formula): net = price ÷ gross-up (usual discounts / VAT) − 2.9% − $0.30; **profit per sale = net − landed cost** (before ads: the most one sale can spend on ads); **break-even ROAS = net ÷ profit**. Reference: $64.99 at $20.95 → 1.50. Until R114 the product break-even also loaded refunds, the media-buyer fee and a share of VA / Shop / Meta / email spend, which is why most products read 2–3; those store-level costs stay in the month's Break-even card. Profit / sale used to be "after ads at today's ROAS"; it is now before ads.
- **Photos**: the catalog sync reads `featuredImage` into `pnl_products.image`; the product lookup index fills gaps.

API: `/match` rows gain `est_cost`, `est_source`, `diff` (+ = paid more), `created_at`, item `image`, and the summary `billed_est` / `billed_actual` / `billed_diff` / `over` / `under`; `/invoices/:id/overview` orders are newest first with item photos, sold and Shopify cost. `/products` rows gain `image`, `unit_cost`, `cost_source`, `suggested_profit`, `suggested_be_roas`, and the payload `roas_now`.

## Not done yet

- PDF invoices that are scanned images: paste the text or let Claude read the PDF and call `pnl_add_invoice`.
- Shop campaign spend has no API: CAC estimate or typed cells.
- Team roles (VA access) — the desk is admin-only today; the VA column is ready for wages.
- R110: no desk screen for the books bridge yet (MCP + API only). Airwallex, PayPal, RBC and AMEX are not read by the desk; the CFO routine reads them through QuickBooks bank feeds and Composio.
