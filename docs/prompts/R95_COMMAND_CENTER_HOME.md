# R95 — Command Center becomes the Home Page + Better Sidebar + AI Picks Shelf Refill Rule

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.
**Why Sonnet:** the scope is mostly UI on top of the existing R92 snapshot endpoint, plus one small read-only endpoint and one scheduler rule. Everything is specified below, so Sonnet is enough.

## Locked rules
- Start: \`git checkout main && git pull github main\`, then \`git checkout -b r95-command-center-home\`.
- Push only that branch: \`git push -u github r95-command-center-home\`. Never push or merge to \`main\`.
- Never open \`.env\`. Never print secrets, tokens, \`MCP_TOKEN\`, \`METRICS_API_TOKEN\`, \`COMPOSIO_API_KEY\`, OAuth tokens or passwords. Never touch deploy config, Dockerfile, Railway or env settings.
- No real Composio, Google Ads, Shopify, Meta or ECB network calls in tests — inject fakes/mocks only.
- Additive DB changes only (\`CREATE TABLE IF NOT EXISTS\`, \`addColumnIfMissing\`). Never drop or wipe existing tables.
- **One source of truth:** every number on the new home page comes from the R92 snapshot pipeline (\`metrics_daily_snapshot\` via \`GET /api/command/summary\`) or from DB tables already filled by the background sync. **Zero live Composio / Google Ads / Shopify calls on page load.** Do not create a second metrics calculation that can disagree with Command Center.
- Do not break existing \`/api/command/summary\`, \`/api/attribution/table\`, \`/metrics/v1/*\` routes, the widget/MCP feed, or Importer / Customer Support / Tracking / AI Picks features (except the shelf refill rule in Part E, which is an intentional change).
- Keep dark mode and the existing design tokens in \`src/styles.css\` (\`--bg\`, \`--surface\`, \`--ink\`, \`--pos\` green, \`--neg\` red, \`--warn\`, \`--line\`, square-ish corners).
- Surgical, clean code. Stop after pushing.

---

## Owner request (Dec 18, 2026) — locked design intent
> I need command center to be the home page. Better side bar. The purpose of the command center is: what key metrics overview of all stores drive decisions? Make it simple, simple scales. Less is more. The goal is to not overwhelm, be so intuitive anyone can pick up and understand the software. Make design a moat and advantage. Apple-level world-class design thinking. Use colors effectively. Enterprise level and production ready. Minimal, compact, clear, intuitive. iOS-like notifications, maybe no numbers. As clear, minimal, compact as possible. Professional. Triple Whale like. Mobile responsive.

Locked layout (owner's list, top to bottom):
1. **Quick access buttons:** AI Picks · Import · Customer Support · Attribution — with a small iOS-style notification dot (no numbers) when that section has new stuff.
2. **All stores:** Revenue / Refunds · Net Profit · Blended ROAS (today, past 3 days, past 7 days if in Today's view, otherwise follow the time range selector) · Blended CAC · Ad Spend.
3. **Per store** (one card per store): Revenue / Refunds · Net Profit · Blended ROAS (same rule) · Blended CAC · Ad Spend · Country flag (which country it operates) · Action card suggestions → Raise budget / Lower budget / Hold per Google campaign.

**Only these metrics.** Do not add Orders, AOV, MER, funnel, channels, charts or extra KPIs to the home page.

### Wireframe (owner sketch) — \`docs/prompts/R95_command_center_wireframe.png\`
Open and look at it first. It shows, top to bottom:
- a small "notification" label above the top row;
- a top row of **4 equal grey quick-access tiles**; the leftmost tile is labeled "Quick access" and has a **small red dot** at its top edge;
- a **wide, full-width "All Stores" band**;
- a "Per store" label;
- a **grid of store cards, 4 columns × 3 rows**.

Keep the layout faithful to this sketch: quick-access row → full-width All Stores band → Per store grid. The grey boxes are placeholders; the real content is the metrics listed above.

---

## Current code on \`main\` (verified Dec 18, 2026 — re-check line numbers after pulling)

**Routing / home page**
- \`src/App.jsx\` \`readRoute()\`: hash routing; \`let section = parts[0] || 'imports'\`; unknown sections also fall back to \`'imports'\`. So today the home page is **Imports**, not Command Center. Command Center is \`#command\`, Attribution \`#attribution\`, AI Picks shelf \`#picks\` (renders \`ShelfPage\`), Import \`#imports\`, Customer Support \`#support\`.

**Sidebar**
- \`src/Shell.jsx\`: \`GROUPS\` = Products (Overview, Imports, AI Picks ✦, My Feeds, 1688 Finds, Spy, Meta Launch), Ads (Command Center, Attribution, Performance, Tracking, Labels, Lookup, P&L), Support (Queue, Settings), Settings. \`sessionStorage 'hub.nav'\` remembers open/closed; \`⌘/Ctrl + \\\` toggles. Mobile (\`max-width: 860px\`) uses a hamburger + off-canvas drawer that closes on navigation, scrim tap, swipe left or Esc.
- \`src/styles.css\`: desktop collapsed = \`.app.nav-closed\` → \`var(--sb-rail)\` (52px) icon rail; the \`@media (min-width: 861px)\` "rail" block hides \`.sb-label\`, \`.sb-ghead\`, \`.sb-scope\`, \`.sb-k\`, the "Live" word (R81). The "Bot API" link was removed in R81. Production CSS (\`index-ShPQ-ZZ6.css\`) contains these rules, so the Dec 14 "icon then text" desktop bug looks fixed — **verify visually** and fix anything that still leaks text. On mobile the drawer is hidden off-canvas until the hamburger is tapped; keep it that way (never a sidebar taking space on mobile).
- Existing notifications bell in the topbar (\`src/notifications.js\`, \`buildNotifications\`) with a counted badge — leave it working.

**Command Center data (R92)**
- \`GET /api/command/summary?range=today|yesterday|3d|7d|14d|30d|mtd|custom&from&to\` reads only \`metrics_daily_snapshot\`. Ranges are inclusive and end today (\`3d\` = today + previous 2 days, \`7d\` = today + previous 6).
- Per store: \`totals.native\` / \`totals.usd\` with \`revenue_net\`, \`orders\`, \`refunds\`, \`chargebacks\`, \`ad_cost\` (= \`google_spend\` + \`meta_spend\`), \`profit\`, \`margin_pct\`, …; \`momentum.native|usd.google|meta.d1|d3|d7\` = **server-tracked** Google/Meta ROAS windows (not blended); \`channels\` (orders/revenue per channel); \`sync\`; \`currency\`. All stores: \`all.totals\` in **USD**, \`all.momentum\`, \`all.stores_included\`.
- **Revenue, Refunds, Net Profit, Ad Spend** already exist. **Blended ROAS** exists per day in \`compute.js\` as \`roas_blended = shop.net_revenue / spend_store\` and is the same as the current "MER" card (net revenue ÷ ad spend), but is not returned as a range total. **Blended CAC does not exist yet.**
- New vs returning customers: \`tracking_order_attribution.is_returning\` (set from Shopify \`customer.numberOfOrders\` / prior orders), bucketed per store timezone by \`channelRollups()\` in \`server/metrics/channels.js\` (\`new\` / \`returning\` counts). \`/api/command/summary\` \`channels\` drops those counts today.
- \`POST /api/metrics/refresh\` (60 s cooldown) and the "Synced X ago" label already exist.

**Store country**
- \`stores.market\` (\`US\`, \`CA\`, \`UK\`, \`DE\`; see \`server/markets.js\` \`MARKET_CODES\`). Seeded: Adler House = \`US\`, Adler Bay = \`UK\`; other stores (e.g. Urban Parker, Ava Greene) were added later — read \`stores.market\` for each. \`/api/command/summary\` does not return \`market\` today.

**Google campaign data**
- \`metrics_google_entities_daily\` stores per store/day/\`level='campaign'\`: \`entity_id\`, \`name\`, \`spend\`, \`spend_store\`, \`clicks\`, \`impressions\`, \`platform_conv\`, \`platform_value\`, \`platform_value_store\` (Google Ads reported conversions, synced in the background, with history backfill since R92).
- Server-tracked revenue per campaign exists in Attribution (\`attributionTable.js\`, orders → \`attr_campaign\` etc.), but many orders fall under \`(no campaign)\`, so it is not reliable enough for budget advice.
- **Campaign budgets are NOT stored anywhere** (no \`campaign_budget\` column or table). **No raise/lower/hold logic exists.** No campaign-level target ROAS setting exists (\`label_settings.target_roas\` is for product labels — do not reuse it).

**AI Picks shelf**
- \`server/picks/schedule.js\`: \`startPicksScheduler\` runs \`ensureShelf\` when it has not run for 23 h (poll every 30 min). \`server/spy/schedule.js\` also calls \`ensureShelf\` after each daily Spy refresh. \`listPicks\` lazily calls \`ensureShelf\` when a store's shelf is empty. So today the shelf is **topped up to quota every day**, and refilled as soon as it is emptied.
- \`ensureShelf\` (\`server/picks/repo.js\`) fills each store up to its quota (\`stores.pick_quota\`, gear "Shelf size limit", default 100), capped by \`stores.pick_daily_new\` (gear "New picks per day", default 30). Gear "Fill" calls \`POST /api/shelf/refill\` → \`refillShelf\`.
- Items leave the shelf by **Import** (\`POST /api/shelf/import\` → \`status='accepted'\`) or **Dismiss** (\`POST /api/shelf/dismiss\` → \`status='skipped'\`).

**"New stuff" signals that exist**
- AI Picks: \`pick_items\` rows with \`status='open'\` and \`created_at\`.
- Import: \`intake_jobs.lane\` — Review tab = lanes \`check\`, \`doubt\`, \`ready\` (see \`ImportsPage.jsx\` comment).
- Customer Support: \`GET /api/cs/summary\` → \`needs_review\` (drafted / needs_info), \`ready_to_send\`, \`counts._all\` (qa_hold, escalated), \`overdue\`.
- Attribution: no dedicated "issues" feed; closest real signals are per-store \`sync.status\` (\`stale\`/\`error\`) in \`/api/command/summary\` and tracking alerts \`GET /api/tracking/alerts/:slug\` (\`state='warn'\`).

---

## Implementation plan

### Part A — Command Center is the home page
1. \`src/App.jsx\`: empty hash (\`#\`, \`#/\`, or no hash) opens **Command Center** (\`command\`). Unknown sections also fall back to \`command\`. Keep \`#imports\` and every other existing hash working exactly as before (including the \`queue\` → \`imports\` redirect).
2. Sidebar: add **Command Center** as the first item (top of the sidebar, above the groups) linking to \`#command\`. Keep all other items reachable; do not delete sections.
3. \`document.title\` follows as today.

### Part B — Better sidebar
1. Desktop collapsed state: a pure icon rail (52px) — only icons, no text, no group titles, no "Live" word, no badges with numbers (a 6px dot is fine). Each icon keeps its \`title\` tooltip. Verify in a real browser at 1280px and 900px widths; fix any leak.
2. Desktop: add a visible collapse/expand control that is always reachable (keep the existing panel button; when collapsed it must stay visible in the rail). Remember the choice (\`hub.nav\`).
3. Mobile (≤ 860px): no sidebar visible at all until the hamburger is tapped; the drawer overlays content, closes on navigation / scrim / swipe / Esc. Nothing from the sidebar may sit in the page flow or cover content.
4. Cleaner, calmer look: consistent icon size, comfortable spacing, clear active state, subtle group labels. Keep it compact. Do not add new sections.

### Part C — New Command Center home page (replace the current Command Center layout)
Rebuild \`src/CommandCenter.jsx\` (or a new \`src/CommandHome.jsx\` used by \`#command\`) to the wireframe. The old KPI cards (Orders, MER, Google server ROAS), stores table, Channels and Funnel are removed from this page. Keep the **Profit bridge** only as an optional small disclosure opened from the All Stores Net Profit value (it explains the profit and already reconciles); nothing else from the old layout.

**Top bar (one slim row):** title "Command Center" (topbar already shows it) · the existing \`DatePill\` range selector (Today default, remember in \`cc.range\`) · "Synced X ago" · one Refresh icon button (\`POST /api/metrics/refresh\`, existing cooldown). No duplicate buttons, no store/scope dropdown (per-store cards replace it).

**1. Quick access row** — 4 equal tiles, in this order, each a link:
| Tile | Link |
|---|---|
| AI Picks | \`#picks\` |
| Import | \`#imports\` |
| Customer Support | \`#support\` |
| Attribution | \`#attribution\` |

Each tile: a simple line icon + label, calm surface, subtle hover. **iOS-style dot:** a small red dot (~8px) at the tile's top-right corner, **no number**, shown only when that section has new stuff. Define "new" as *arrived since the user last opened that section in this browser* (store \`home.seen.<section>\` = ISO timestamp in \`localStorage\`; set it when that section is opened; first visit ever = show the dot if anything is waiting):
- **AI Picks:** any \`pick_items\` with \`status='open'\` and \`created_at\` > last visit to \`#picks\`.
- **Import:** any \`intake_jobs\` in Review lanes (\`check\`, \`doubt\`, \`ready\`) with \`updated_at\` (or \`created_at\`) > last visit to \`#imports\`.
- **Customer Support:** any ticket that needs a human (statuses counted by \`needs_review\`, \`qa_hold\`, \`escalated\`, or overdue) with activity > last visit to \`#support\`.
- **Attribution:** any store whose \`sync.status\` is \`stale\`/\`error\`, or any tracking alert in \`warn\` state, newer than the last visit to \`#attribution\`. This is the closest real signal (there is no separate attribution-issues feed).
Serve all four booleans from the new home endpoint (Part D) so the page makes one extra request at most. Dots never show counts.

**2. All Stores band** — full width, one compact card. Header: "All stores" + "USD". Five metrics in one row on desktop:
- **Revenue** with **Refunds** underneath in smaller muted text (e.g. \`$4,210\` / \`Refunds $120\`). Revenue = \`revenue_net\` (same number Command Center shows today).
- **Net Profit** — green when ≥ 0, red when < 0 (text colour only, no big coloured backgrounds).
- **Blended ROAS** — see ROAS rule below. Format \`2.45x\`.
- **Blended CAC** — money.
- **Ad Spend**.

**3. Per store grid** — label "Per store", then cards in **4 columns on wide desktop (≥ 1280px), 3 on medium, 2 on tablet, 1 on mobile** (the wireframe shows 4 × 3; fewer stores simply leave the row short). One card per store that has activity in the range (orders > 0 or ad spend > 0) — same inactive rule as today, with a small "Show inactive (N)" text link. Card layout:
- Header: **country flag** + store name + a tiny sync dot only if sync is stale/error.
- Same five metrics as All Stores, in a compact 2–3 column mini-grid, in the store's **native currency** (Adler Bay in £, etc.).
- **Actions** (bottom of card): compact Google campaign budget suggestions (Part D.3).
- Clicking the store name opens Attribution filtered to that store if that link exists (\`#attribution\`), otherwise do nothing. Do not add menus.

**ROAS display rule (locked):**
- Selected range = **Today** → show three small values: \`Today\`, \`3D\`, \`7D\` (blended ROAS for today; today + previous 2 days; today + previous 6 days). Today is the main value, 3D and 7D smaller beside/under it.
- Any other selected range (Yesterday, 3D, 7D, 14D, 30D, MTD, Custom) → show **one** value: blended ROAS for that selected range.
- **Blended ROAS = net revenue ÷ ad spend (Google + Meta)** over that window, from snapshot rows. Compute it from summed totals (sum revenue ÷ sum spend), never as an average of daily ratios. Spend 0 → \`—\`.

**Blended CAC (locked):** **ad spend ÷ new customers** in the same window, where new customers = orders in \`tracking_order_attribution\` with \`is_returning = 0\`, bucketed by the store's timezone exactly like \`channelRollups()\`. If there are no new customers, show \`—\`. All Stores CAC = total USD ad spend ÷ total new customers across included stores.

**Currency:** All Stores in USD (as R92). Per-store cards in native currency. No mixed currencies in one number.

**Colour:** colour only carries meaning — green = positive profit, red = negative profit / Lower budget, amber = Hold (neutral grey is also fine for Hold), green = Raise budget. Everything else stays neutral greys. No decorative gradients.

**Mobile:** quick-access tiles become a 2 × 2 grid (or one row of 4 compact tiles if they fit); All Stores metrics wrap into 2–3 columns; store cards stack 1 per row; tap targets ≥ 40px; no horizontal scrolling.

**Speed / states:** skeleton placeholders matching the final layout; keep previous data on screen while reloading; one small error banner on failure; no auto-reload loop (keep R92 behaviour: re-read on focus if older than 5 min).

### Part D — Backend (additive, read-only)
1. **\`GET /api/command/home?range=...&from&to\`** (admin router, \`Cache-Control: no-store\`) returning everything the home page needs in one DB-only response:
   - \`range\`, \`synced_at\`;
   - \`all\`: \`revenue_net\`, \`refunds\`, \`profit\`, \`ad_cost\`, \`blended_cac\`, \`roas: { today, p3d, p7d }\` (only when range = today) or \`roas: { range }\`;
   - \`stores[]\`: \`slug\`, \`name\`, \`currency\`, \`market\`, \`inactive\`, \`sync\`, the same metric fields in native currency, and \`actions\` (below);
   - \`quick_access\`: \`{ picks: { latest_at }, imports: { latest_at }, support: { latest_at }, attribution: { latest_at } }\` (latest timestamp of waiting "new stuff", or \`null\`) so the client can compare with its last-visit time.
   Build it on top of the existing \`buildCommandSummary\` / snapshot readers. Momentum windows for blended ROAS must read the same snapshot rows (extend \`momentumFor\` with a blended window = \`net_revenue / ad_cost\`, or add a sibling helper). Add \`market\` from \`stores.market\`.
   Existing \`/api/command/summary\` stays unchanged in shape (additive fields are allowed).
2. **Blended CAC data:** count new customers per store per store-timezone day from \`tracking_order_attribution\` (\`is_returning = 0\`). Either query at request time (DB only) or add a \`new_customers\` column to \`metrics_daily_snapshot\` (additive) filled by the snapshot writer. Keep it consistent with \`channelRollups()\`.
3. **Google campaign action suggestions (suggestions only — never change budgets, never call Google Ads):**
   - Data: \`metrics_google_entities_daily\` \`level='campaign'\` rows for the store. Window = **last 7 days including today** in the store timezone (budget decisions need a stable window; independent of the range selector).
   - Campaign ROAS = Σ \`platform_value_store\` ÷ Σ \`spend_store\` over the window (Google-reported conversion value). Campaigns with 0 spend in the window are skipped.
   - Target = the store's own **7-day blended ROAS** (net revenue ÷ ad spend). If the store has no ad spend in 7 days, target = \`null\` → every campaign = **Hold** with reason "not enough data".
   - Rules, evaluated in order:
     1. **Learning:** campaign's first day with spend is < 3 days ago → **Hold** ("learning").
     2. **Raise budget:** campaign ROAS ≥ 1.2 × target **and** spend > 0 → **Raise budget**.
     3. **Lower budget:** campaign ROAS < 0.8 × target, **or** spend ≥ 1 × store 7-day AOV (\`aov\`) with 0 conversions → **Lower budget**.
     4. Otherwise → **Hold**.
   - Output per store: \`actions: { raise: N, lower: N, hold: N, campaigns: [{ id, name, action, roas_7d, spend_7d, reason }] }\`, campaigns sorted Lower → Raise → Hold, then by spend desc. Never output budget amounts (budgets are not stored).
   - UI: one compact line, e.g. \`Raise 2 · Lower 1 · Hold 3\`, each count coloured by meaning; clicking it expands a short list (campaign name truncated, action chip, \`7d ROAS 3.1x\`). If more than 5 campaigns, the expanded list shows the 5 most important and "＋N more". If there are no Google campaigns, show nothing (no empty box). Label it subtly "Suggestions" so nobody thinks budgets change automatically.

### Part E — AI Picks shelf refill rule (behaviour change, locked)
Owner: "I will set up shelf AI pick to fill every 2-3 days, but if it hasn't been cleared, don't run until the week is done or something."

Locked rule, **per store**:
1. A store's shelf refills **at most once every 3 days**.
2. If **3 days** have passed since the store's last fill **and the previous batch was cleared**, refill.
3. If the previous batch was **not cleared**, do **not** refill at 3 days; wait until **7 days** since the last fill, then refill anyway.
4. **Cleared** = none of the items added by the store's last automatic fill are still \`status='open'\` (they were imported or dismissed). Items the user added with "request more"/overflow do not count.
5. A refill brings the store's shelf up to its quota (\`pick_quota\`) in one go. When the 7-day refill happens with leftovers, the leftover open items from the previous batch are **kept** and new items fill only the free slots up to quota (never delete picks the user has not reviewed).
6. Manual **Fill** in the gear settings (\`POST /api/shelf/refill\`) still works immediately and counts as a fill (resets the store's clock).
7. All automatic paths obey the rule: the daily picks scheduler, the post-Spy-refresh shelf call, and the lazy fill in \`listPicks\`. A store whose shelf is empty because the user cleared it still waits for the 3-day mark (exception: a brand-new store that has never been filled is filled once right away).
8. Implementation hint: add \`pick_shelf_fills\` (\`store_slug\`, \`filled_at\`, \`batch_id\`) or columns on \`stores\`, and tag auto-filled \`pick_items\` with the batch (additive column, e.g. \`fill_batch\`). Keep \`pick_daily_new\` from blocking a batch fill (a batch may add more than one day's \`daily_new\`); keep the import daily cap behaviour unchanged.
9. Optional tiny text on the AI Picks page only if trivial: "Next refill in N days". Do not redesign AI Picks.

---

## Do not break
- R92 accuracy: snapshot-backed, fast, no live external calls on page load, profit bridge reconciles, store-timezone day bucketing, All Stores USD conversion.
- R93/R94 importer fixes, crop fixes, AI images, size charts, Customer Support, Tracking, Attribution page.
- Existing tests: \`r79-command-center\`, \`r80-attribution-dashboard\`, \`r92-command-center-attribution\`, \`r81-crop-ai-sidebar\`, shelf tests (\`picks\`, \`r39-shelf\`, \`r40-shelf-ui\`, \`r46-picks\`) — update shelf test expectations only where Part E intentionally changes refill timing.

## Tests to add (\`test/r95-command-center-home.test.js\`, plus shelf tests in the same or \`test/r95-shelf-refill.test.js\`)
All mocked, no network:
1. **Home route:** empty hash → \`command\`; \`#imports\` still → imports; unknown hash → \`command\`; \`#queue\` → imports.
2. **Home endpoint DB-only:** \`GET /api/command/home?range=today\` makes **0** \`searchGaql\` / Shopify calls and returns \`all\`, \`stores[]\` with \`market\`, and \`quick_access\`.
3. **Parity:** \`all.revenue_net\`, \`all.refunds\`, \`all.profit\`, \`all.ad_cost\` from \`/api/command/home\` equal \`/api/command/summary\` for the same range (today, 7d, mtd).
4. **Blended ROAS:** equals Σ net revenue ÷ Σ ad spend (not an average of daily ratios, not Google server ROAS); spend 0 → \`null\`. For \`range=today\` the response has \`today\`, \`p3d\`, \`p7d\`; for \`range=mtd\` and \`range=7d\` it has only \`range\`.
5. **Blended CAC:** ad spend ÷ new customers (\`is_returning = 0\`), store-timezone day bucketing (late-evening Pacific order lands on the right day); 0 new customers → \`null\`.
6. **Market flag mapping:** \`US\`→🇺🇸, \`UK\`→🇬🇧, \`CA\`→🇨🇦, \`DE\`→🇩🇪; unknown/empty → no flag, no crash.
7. **Campaign actions:** Raise when ROAS ≥ 1.2 × target; Lower when ROAS < 0.8 × target; Lower when spend ≥ AOV with 0 conversions; Hold otherwise; Hold "learning" when < 3 days old; all Hold when target is null; zero-spend campaigns skipped; output never contains budget amounts; no Google Ads write calls.
8. **Quick access signals:** each \`latest_at\` reflects the right source (open pick created_at; Review-lane intake job; CS ticket needing a human; stale sync / tracking warn).
9. **Sidebar static checks:** desktop rail block hides \`.sb-label\`/\`.sb-ghead\` text; mobile block keeps the drawer off-canvas when closed; Command Center is the first sidebar link.
10. **Shelf refill rule:** last fill 2 days ago → no refill; 3 days ago + previous batch cleared → refill; 3 days ago + not cleared → no refill; 6 days ago + not cleared → no refill; 7 days ago + not cleared → refill, leftovers kept, filled only up to quota; emptying the shelf does not trigger the lazy fill before 3 days; manual Fill works and resets the clock; never-filled store fills once.
11. **Layout static check (optional):** home page source contains the four quick-access labels and the five metric labels, and not the removed "MER" / "Google server ROAS" cards.

## Done-when checklist
- [ ] Opening \`moarbrands.com\` (empty hash) shows the new Command Center home page; \`#imports\` still opens Imports.
- [ ] Layout matches the wireframe: 4 quick-access tiles with iOS-style dots (no numbers) → full-width All Stores band → "Per store" grid of compact store cards.
- [ ] Only the requested metrics appear; Today shows ROAS Today / 3D / 7D, other ranges show that range's ROAS.
- [ ] Per-store cards show the country flag and compact Google campaign suggestions (Raise / Lower / Hold); nothing changes budgets.
- [ ] Desktop collapsed sidebar is icons only; mobile shows no sidebar until the hamburger is tapped.
- [ ] AI Picks shelf follows the 3-day / 7-day refill rule on every automatic path.
- [ ] \`TZ=UTC npm test\` — no new failures (known env-dependent tests: disconnected Shopify candidate-to-job, go-live blocked without token, and the R85 setup test when \`META_ACCESS_TOKEN\` is set). All R79/R80/R92/R95 tests pass.
- [ ] \`npm run build\` succeeds. Restore any \`tmp/*.png\` dirtied by tests (\`git checkout -- tmp/\`).
- [ ] Commit on \`r95-command-center-home\`, \`git push -u github r95-command-center-home\`, stop and reply with a short summary ending in **"pushed"**. Never merge, never touch \`main\`, \`.env\` or deploy.
