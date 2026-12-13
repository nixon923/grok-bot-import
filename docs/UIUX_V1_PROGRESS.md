# UIUX-V1 progress

- [x] A — shared theme tokens, `.ux-*` primitives, `src/ui.jsx` (Icon, Spark, KpiCard, Delta, DatePill, IconButton, Disclosure, Dot, RoasPill, Skeleton, AlertStrip), `src/spark.js`
- [x] B — Shell: 220 px sidebar / 52 px rail, collapsible groups, reactive mobile drawer, ⌘K palette, notification bell (`src/notifications.js`)
- [x] C — Command Center: toolbar, alert strip, 3×2 KPI sparkline cards, server-ROAS strip, stores table, breakdowns; additive `series` on the backend
- [x] D — Attribution: date pill, store/model/currency controls, channel chips, 6-cell KPI strip, dense sortable tree table
- [x] E — `test/uiux-v1.test.js`, this doc

## Tokens (`:root`)
| Token | Value | Token | Value |
|---|---|---|---|
| `--bg` / `--paper` | `#0b0b0c` | `--ink` | `#f2f2f3` |
| `--surface` | `#111113` | `--ink-2` / `--soft` | `#a3a3ab` |
| `--surface-2` / `--card` | `#151517` | `--ink-3` | `#6e6e77` |
| `--surface-3` | `#1b1b1e` | `--amber` / `--warn` | `#e5a95c` |
| `--line` | `rgba(255,255,255,.07)` | `--pos` / `--neg` | `#5fd39a` / `#ff7a70` |
| `--line-strong` | `rgba(255,255,255,.13)` | `--nav-active` | `#1c1b19` |
| `--r` | `2px` (`--radius` stays 0) | `--sb-w` / `--sb-rail` | `220px` / `52px` |

`--accent` (#5ce1ff) is unchanged; old variable names all remain.

## Notification rules (real sources only)
| Source | Rule | Severity | href |
|---|---|---|---|
| `/api/cs/summary` | `overdue > 0` | bad | `#support` |
| | `counts._all.qa_hold > 0` / `escalated > 0` | warn | `#support` |
| | `needs_review > 0` / `ready_to_send > 0` | info | `#support` |
| `/api/command/summary?range=today` | store `sync.status = error` | bad | `#command` |
| | `sync.status = stale` | warn | `#command` |
| | store entry with `error` | bad | `#command` |
| | warnings `…:google_ads_error`, `…:usd_fx_missing` | warn | `#command` |
| | `totals.native.chargebacks > 0` | bad | `#command` |
| | `momentum.native.<google/meta>.d3` with spend > 0 and ROAS < 1.5 | warn | `#attribution` |
| `/api/tracking/alerts/:slug` (per store) | alert `state = warn` | warn | `#tracking` |

Polling: CS every 30 s, command + tracking every 120 s, skipped while the tab is hidden. Seen state: `localStorage hub.notif.seen` (`{id: fp}`), written when the popover closes or on "Mark all read".

## `series` contract (additive)
`store.series = { native: Point[], usd: Point[] | null }` and `all.series = { usd: Point[] }`.
`Point = { date, orders, revenue_net, profit|null, google_spend, meta_spend, ad_cost }`, daily, ascending, from `min(range.from, range.to − 6)` to `range.to`. `usd` is `null` exactly when `totals.usd` is `null`. `all.series.usd` sums the included stores per date (profit is `null` only when no included store has one that day).

## Decisions for Tony
- `src/Shell.jsx` re-exports `Icon` (now defined in `ui.jsx`) so existing imports keep working.
- Rail mode (collapsed desktop) shows only the expand button in the header; the mark and ⌘K pill are hidden to fit 52 px.
- Command Center "All stores" channel panel shows summed orders only (revenue is in store currency); the Native/USD toggle appears only for a single-store scope but also drives the stores table.
- Date-range deltas appear only for Today/Yesterday (or a one-day custom range) and only when the previous calendar day exists in the series.
- Attribution persists the date preset in a new key `at.range`; Command Center adds `cc.range` and `cc.scope` (existing keys unchanged).
- The date-pill popover is a compact dropdown under the pill on mobile rather than full-width.
- Not verified in a browser (no screenshots, per the brief): layout was checked by build, tests and reading the CSS.
