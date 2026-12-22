# P&L desk (R107)

The per-store Google Sheets P&L, rebuilt in the desk (sidebar → Ads → P&L). One row per **shop-timezone day**, the same columns as the old `DEC 26` tab, plus the weekly ROAS grid.

## Where each number comes from (priority, top wins)

| Cell | Sources |
| --- | --- |
| Revenue, Refunds, Fees, Orders | manual → live snapshot (`metrics_daily_snapshot`) → imported sheet |
| GAds CAD, Clicks | manual → Google spend re-bucketed into the shop day (hourly) → live snapshot → sheet |
| Shop Rev | manual → sheet → live Shop channel gross |
| Shop Ads, VA | manual (→ sheet for Shop Ads) |
| COGS | manual → supplier invoice (exact) → legacy top-up % for the month → target % |

Every cell shows its source (corner tick: amber manual, grey sheet, green invoice; italic = estimate). Imported sheet values that differ from the live value get a red corner (“sheet diffs”) so the old numbers can be reconciled. Click any input cell to type over it; empty restores live.

## Rules

- Revenue = Online Store gross after discounts, before refunds. Refunds are their own column. Shop channel is separate.
- Profit = Revenue + Shop − Refunds − Fees − Google (store currency) − MB fee − Shop Ads − Meta − COGS − VA. The old sheet did not subtract refunds; Settings has a toggle.
- Google spend is billed in CAD. CAD → store currency is fixed (Adler House 0.71) or daily ECB (Adler Bay), plus an optional card FX fee.
- Shop day vs Ads day: Google Ads days are America/Vancouver, which is **UTC−7 all year since Nov 2026**. Adler House (Los Angeles) is an hour off in winter, Adler Bay (London) 8 hours. One hourly GAQL query per store per refresh moves spend into the shop’s own day (`pnl_ads_shopday`).
- Fees on live days come from the snapshot (real Shopify Payments fees when known, else the estimate incl. the 1.5% payout conversion for GBP). Imported days use the sheet formula (Rev + Shop) × 2.9% + $0.30.
- MB fee: Adler House 10% from 2026-10-14.
- BEROAS / TROAS = (1 + MB%) ÷ (1 − COGS% − fee% − refund% − margin), shown at the target COGS and at the month’s actual COGS.

## COGS

- **Invoices (current):** paste the supplier’s per-order text or upload the PDF (best-effort text read). Lines are matched to the order’s shop day via `tracking_order_attribution`; set “Covers orders from/to” so those days show as invoiced. Claude/Grok can add invoices with the MCP tool `pnl_add_invoice` (pass the text or the lines). Set **Invoices start** in Settings once the switch is final.
- **Top-ups (legacy):** BuckyDrop prepay, spread over the month as one COGS %. December 2026 top-ups are marked *shared*: stores in the same `topup_pool` (buckydrop = Adler House + Adler Bay) split them by USD revenue share.

## Change log

Budget / tROAS / pause changes: logged by hand (click the Action cell), via MCP `pnl_log_change`, imported from the sheet ACTION column (`130>160` = budget 130 → 160), and synced from Google `change_event` once a day and on “Rebuild month” (≤ 30 days back). Meta and Shop channels are ready in the same log.

## Refresh / API use

- Page loads read SQLite only.
- “Refresh all stores” (shared with Command Center and Attribution) now also refreshes shop-day Google spend: +1 GAQL per store.
- The daily sync adds one `change_event` query per store.
- “Rebuild month” (60 s cooldown per store): month snapshots + hourly spend + change_event.

## Import

The Aug–Dec 2026 history from both sheets is committed in `server/pnl/desk/seed.js` and imported once at boot. To re-import a changed tab: Import → paste the whole tab (select all, copy) → Check → Import. Only input columns are read; formulas are recomputed. A live read with the service account is `POST /api/pnl/desk/import/sheet {store, sheet_id, tab}`.

## API (admin)

`GET /api/pnl/desk/stores` · `GET /api/pnl/desk/month?store=&month=YYYY-MM` · `PUT /api/pnl/desk/cell` · `GET|PUT /api/pnl/desk/settings` · `GET|POST|DELETE /api/pnl/desk/changes` · `GET|POST|DELETE /api/pnl/desk/invoices` (+ `/parse`, `/pdf`) · `GET|POST|DELETE /api/pnl/desk/topups` · `POST /api/pnl/desk/import/{paste,sheet,seed}` · `POST /api/pnl/desk/refresh`

## Not done yet

- Shopify Payments payout fee per transaction for Adler Bay (needs a Balance-transactions read; snapshot estimate used today).
- PDF invoices that are scanned images: paste the text or let Claude read the PDF and call `pnl_add_invoice`.
- Team roles (VA access) — the desk is admin-only today; the VA column is ready for wages.
