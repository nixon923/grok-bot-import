# True-Profit Layer — server/pnl/true/

Adds a true-profit calculation layer on top of the existing `server/pnl/` base module.

Writes **new tabs only**: `TRUE MON YY`, `PERIODS`, `SETTINGS`.
**Never touches** the pnl-api month-tab cells A–X.

---

## Branch Gate

This module lives on the `pnl-true` branch, based on `origin/pnl-api`.
Tony merges `pnl-api` → `main`, then `pnl-true` can be rebased or merged.

---

## Setup

### 1. Required env vars

| Variable | Required | Notes |
|---|---|---|
| `PNL_TRUE_ENABLED` | Yes (`true`) | Master gate; set to `true` to allow runs |
| `PNL_TRUE_WRITE_SHEETS` | No (`true`) | Set to `true` to write to Sheets |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | For Sheets | Service-account JSON (single-line) |
| `COMPOSIO_API_KEY` | For Google Ads | Reuses existing Composio reader |
| `PNL_COMPANY_SHEET_ID` | Optional | Company FIXED COSTS sheet ID |
| `PNL_RECAP_TRUE_LINES` | Optional (`true`) | Append true-profit lines to recap |
| `PNL_RECAP_REPLACE_PROFIT` | Optional (`true`) | Replace profit line (requires TRUE_LINES) |

### 2. Required Shopify scopes (warn if missing; won't crash unless scope is needed)

```
read_orders
read_all_orders          ← needed for cross-period refunds from old orders
read_products
read_inventory           ← needed for unitCost on variants
read_reports             ← needed for ShopifyQL reconciliation
read_shopify_payments_payouts
read_shopify_payments_disputes
read_shopify_payments_accounts
```

### 3. Trigger a dry run

```bash
curl -X POST http://localhost:4317/api/pnl/true/run \
  -H 'x-admin-key: ...' \
  -H 'Content-Type: application/json' \
  -d '{"store":"adler-house","date":"2026-12-02","dryRun":true}'
```

---

## Store Configuration (P1)

| Field | Value |
|---|---|
| `slug` | `adler-house` |
| `shopifyDomain` | `mijgiu-xs.myshopify.com` |
| `currency` | USD |
| `timezone` | `America/Vancouver` |
| `adsCustomerId` | `5957841942` (CAD) |
| `mbFeePct` | 0.10 |
| `sheetId` | `15C0IpVxpunjC5WO2BABjWdc5bB2TMH4_Gaqy2NrnoCs` |

**Adler Bay**: configured but no-ops without a `sheetId`.

---

## Formula Reference

```
CM          = NetRev − (COGS + SPfees + PayoutFxFee + PPfees + TPfee + disputes)
PayoutFxFee = grossCaptured × payoutFxFeePct  (refunds do not reduce grossCaptured)
Ads         = Google_USD + Shop_ads + MB_fee + Meta_ads(fixture only)
StoreProfit = CM − Ads − StoreFixed
TrueProfit  = StoreProfit − SharedAlloc

COGS        = qty × unitCost (snapshotted first run, never repriced)
              → fallback: cogs_pct_fallback × discountedLineTotal + FLAG
MB_fee      = 0.10 × Google_USD
SPfees      = OrderTransaction.fees for successful SALE/CAPTURE on processedAt date
PPfees      = SETTINGS paypal_pct × ppRev + paypal_fixed × ppOrders
NetRev      = gross − discounts − refunds(by refund date)
Google_USD  = googleCAD × fxRate

ROAS_google  = GoogleRev / Google_USD
ROAS_blended = NetRev / (Google_USD + Shop_ads)
CM%_14d      = Σ14d CM / Σ14d NetRev
BEROAS_google  = 1.10 / CM%
BEROAS_blended = 1.00 / CM%
TargetROAS   = 1.10 / (CM% − storeFixed/netRev − target_margin_default)
```

---

## FX Rate Modes

| Mode | Description |
|---|---|
| `sheet_fixed_rate` (default) | Read the "CAD TO USD" label from month tab; fallback to C37 |
| `boc_daily` | BoC Valet API FXUSDCAD for previous business day; cached in `pnl_fx` |

Change via SETTINGS tab → `fx_mode` key.

---

## Adding a Store

1. Add entry to `server/pnl/config.js` with all required fields.
2. Set `sheetId` and `timezone` (required; without sheetId the store is skipped).
3. Run dry run to verify assertStore passes.
4. Set `PNL_TRUE_WRITE_SHEETS=true` and run against a test copy of the sheet.

---

## Ending a Fixed Cost

In `fixtures/fixed_costs.json` (or the FIXED COSTS sheet tab):
```json
{ "end_date": "2026-12-15" }
```
The cost is active through Dec 15 inclusive and stops on Dec 16.
Daily = amount / daysInMonth, so the monthly sum equals the stated amount.

---

## Sheet Tabs Written by This Layer

| Tab | Content |
|---|---|
| `TRUE DEC 26` | Daily true-profit rows: NET_REV, CM, CM_PCT, ads, fees, profit |
| `PERIODS` | Period summaries (future; created but not auto-populated in P1) |
| `SETTINGS` | Key-value config (fx_mode, paypal_pct, paypal_fixed, target_margin_default, …) |

**Never written:** month tabs `NOV 26`, `DEC 26`, etc. (pnl-api owns A–X on those).

---

## DB Tables Added

| Table | Key | Purpose |
|---|---|---|
| `pnl_variant_costs` | `(store, variant_id)` | Unit cost snapshot; never repriced |
| `pnl_fx` | `(date, pair)` | BoC FX rate cache |
| `pnl_true_runs` | `id` | True-profit run results |

---

## Tests

```bash
npm test
```

11 test cases covering T1–T11 as specified. All HTTP mocked; no secrets required.
