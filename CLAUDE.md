# CLAUDE.md

This is the MOAR Brands product-import desk: `moar-brands-ai/grok-bot-import`.

A person (or the BRANDR / Send-to-AI plugin) sends a supplier or competitor product. The desk prices it in code, writes listing copy with Vertex, generates photos with Kie, and on approval creates a **Shopify draft**. Nothing goes live without a human.

Live site: https://moarbrands.com
Origin repo: https://origin.cursor.com/moar-brands-ai/grok-bot-import.git

Do not modify the separate legacy v2 import app (its own repo).

## Stack

- Node.js 22+
- Express API + React 19 / Vite desk
- SQLite on disk (`DATA_DIR`, default `./data`; production volume `/app/data`)
- Railway (Dockerfile via `railway.toml`). One instance only — SQLite is local to the process.

## Shops

| Slug | Name | Market | Currency |
| --- | --- | --- | --- |
| `adler-house` | Adler House | US | USD |
| `adler-bay` | Adler Bay | UK | GBP |

## Folder map

- `server/` — API, jobs, pricing, Shopify, Spy, intake, Vertex, Kie, SQLite
  - `server/pricing.js`, `server/charmPricing.js` — sale prices (no AI)
  - `server/compareTiers.js` — weekly compare-at mix
  - `server/modelClient.js`, `server/copy.js`, `server/vertexAuth.js` — text
  - `server/kie.js`, `server/imagePipeline.js` — images
  - `server/shopify.js` — always creates `status: "draft"`
  - `server/intake/` — plugin / bot intake
  - `server/spy/` — competitor store watches (image URLs only)
  - `server/ads/mediaBuyer.js` — media buyer snapshot (MCP `media_buyer_snapshot`, `GET /metrics/v1/media-buyer`): per-product spend/sales by day, image, season fit, flags. `server/mcp/deskQuery.js` — wide read-only SQL for agents (`desk_schema`, `desk_query`), secrets and customer data blocked
  - `server/cs/supplierText.js` — the supplier WhatsApp message per order (R117, R119): English only, no contact details, and only after we replied and the customer said what they want (replacement or refund). If their answer is unclear the desk asks the person. Urgent stops (cancel, address) don't wait. Shown in the ticket (`src/cs/Side.jsx`), Review and Insights (`src/cs/SupplierBox.jsx`, `GET /cs/desk/supplier-messages`)
  - `server/cs/person.js`, `items.js`, `gist.js`, `brief.js`, `manager.js` — R120, R121: one row per person, shipping protection is not a product, the two short lines per email in Review all (code, no AI), and the low-usage manager check over MCP. See `docs/cs/REVIEW_ALL.md`, `docs/cs/MANAGER_CHECK.md`
  - `server/cs/outreach.js` — R122: we write first over MCP (`cs_find_case`, `cs_write_email`): finds the order, saves the email as a draft, builds the supplier message, never sends. `server/cs/orderCheck.js` — the "we've received your order" email for medium-risk orders and its proof text for a dispute. See `docs/cs/WRITE_FIRST.md`, `docs/cs/CS_V5.md`
  - `src/cs/` — the Support help desk (R119 to R121): `Inbox.jsx` (store folders), `ReviewBoard.jsx` (Review all), `Thread.jsx`, `TicketView.jsx` (reply), `Side.jsx` (order, refund, supplier). **Read `docs/cs/DESIGN.md` before changing how it looks or behaves**
  - `server/meta/` — Meta Launch: schema, plan builder, API routes (R35)
  - `server/pnl/desk/` — P&L desk (R107): the Google Sheets P&L per store, invoices/COGS, ad change log. R110 books bridge for the CFO routine: payouts, Bank of Canada rates, GST, QuickBooks JE proposals (`books.js`). R111 profit tracking: variable costs (`variable.js`), break-even ladder, product status/price check (`products.js`), invoice ↔ order match (`match.js`). See `docs/PNL_DESK.md`, `docs/CFO_ROUTINE.md`
  - `server/lib/reportingDay.js` — the ONE reporting clock: every report day is a day in `reporting_tz` (Settings, default America/Vancouver) for all stores. Use `dayOf` / `dayRange` / `reportingToday`, never the shop's time zone, in report code. "Store time" (`clock=store`, one store) is only for matching Shopify admin; its rows live in `metrics_daily_snapshot_store`. `/metrics/v1/:store` and `/report` stay on shop days unless `tz` is passed. Conversion uploads don't use it
  - `server/kit/` — Store Kit (Approval / Studio / Snippets): brand facts → fixed sentences, GMC pages written by Claude (MCP `kit_*` session queue or API), code-only consistency audit, appeal pack, Kie images, snippet library. See `docs/STORE_KIT.md`
- `src/` — desk UI
  - `src/Shell.jsx` — sidebar. On mobile it is the same sidebar, behind a menu button. No bottom tab bar.
  - `src/kit/` — Store Kit pages
- `test/` — `node --test`
- `scripts/` — `dev.mjs`, smokes, screenshots
- `extension/` — MOAR Send Chrome extension
- `extension-brandr/` — BRANDR plugin. Hub mode (default) posts to `/plugin/v1/*` on moarbrands.com with a plugin token; Local mode talks to the original local app at `http://localhost:3002` with the original paths and payloads. All network calls go through `background.js` (`BRANDR_FETCH`). Zip is served at `/extension-brandr.zip`
- `public/` — static assets
- `.env.example` — environment variable names only. Never commit `.env` or secrets.

## Run and test locally

```bash
npm install
npm run dev
```

- Desk: http://127.0.0.1:4318
- API: http://127.0.0.1:4317
- Bot docs: http://127.0.0.1:4317/docs

Production-style (one process, desk + API on `PORT` or 4317):

```bash
npm run build
npm start
```

```bash
npm test
```

Copy `.env.example` to `.env` for local keys. Do not commit it. `data/` is gitignored.

## Product flow

1. Send — plugin, bot (`POST /bot/v1/intake` or candidates), Spy, or 1688 Finds.
2. Read — code fetches the supplier/competitor page (photos, variants, stock, cost). No AI.
3. Filter — drop out-of-stock variants; the person can remove weak ones.
4. Price — code only. See pricing rules below.
5. Write — one Vertex text call (Gemini is an optional fallback if Vertex is not configured; templates if neither is set). Returns title, SEO, description, cleaned variant names, keywords, category, cm size chart, confidence, `perceived_value`, and a random designer-style brand name (unique per shop).
6. Photos — Kie only (`nano-banana-2-1`). Photo QA (`photo_qa`) is a per-shop setting and is off by default.
7. Review — Shopify-like product panel. Approve, skip, or regenerate a photo.
8. Shopify — approval creates a **draft**. Never publish.

Grok Bot is not used inside this import pipeline.

## Pricing rules (code, never AI)

Default retail (when a supplier cost exists):

- Charm round-up only, to **x4.99** or **x9.99**. Prices only move up.
- Pick the charm nearest **33.5% COGS** of `(sale + $7.99)`, never under about **32%**. Prefer the higher price when distances tie.
- Floor: **$29.99** when COGS is under $12 (unless a shop/launch COGS % override is set).
- A shop COGS % or an active launch COGS % overrides the 33.5% target.
- BEROAS = net / (net − COGS), with 2.9% + $0.30 processing and the shop's shipping (Adler shipping is $0).

Competitor items with no supplier cost:

- Use the **exact competitor price**. Do not charm-snap it.
- The job shows "Needs cost". Entering a real cost switches to the normal charm rule.

Compare-at, per shop, per ISO week, in batches of 50 (proportional 40/20/20/20):

- 20 at ~49% off (`deep`, compare = price / 0.51, rounded up to the next $5)
- 10 at 30% off (`mid`, / 0.7)
- 10 at 10% off (`light`, / 0.9)
- 10 with no discount (`none`)

Tiers are assigned by `perceived_value` and counted in `compare_batches`. Compare-at is never more than 50% off (Google Merchant Center): if rounding would pass 2 × price, it drops to the largest whole dollar ending in 9. Example: $44.99 deep → $89.

## Model rules

- **Vertex only for text.** Gemini is a fallback when Vertex is not configured. Do not generate images with Vertex or Gemini.
- **Claude copy toggle (optional).** Settings → Claude copy. When on (and `ANTHROPIC_API_KEY` or a saved Anthropic key is set), every listing text call for every import (1688, Spy, plugin, bot, v2) goes to Claude first (`server/claude.js`, model `CLAUDE_COPY_MODEL`, default `claude-opus-5-6`), then falls back to Vertex → Gemini. Off by default. Text only — never images, never pricing.
- **Claude writes copy (session queue, optional).** Settings → Claude writes copy. When on, new imports (Import v2 and intake) park at stage `awaiting_claude` before copy (`server/copyQueue.js`). A Claude session on the owner's plan writes it through the MOAR Desk MCP tools `copy_list_pending` → `copy_get_task` → `copy_submit` (same prompts and checks as Vertex). After the wait (`claude_copy_wait_minutes`, default 24 h, 0 = forever) the import falls back to Vertex. Turning it off sends waiting imports to Vertex. Off by default.
- **Kie only for images.** Do not use Kie for copy.
- One listing text call per product. Keep it that way.
- `MOAR_MODEL_MOCK=1` is local demo only. Label output as mock.

## Design

Compact dark macOS. Less is more. Minimal text. Mobile-friendly. Same sidebar on phone (drawer behind the menu button). Minimal cards: no hover link, no blue border. Sticky Shopify-like product view. Bulk, quick, obvious controls.

Sidebar:

- **Products:** Imports, My Feeds, 1688 Finds, Spy
- **Store Kit:** Approval, Studio, Snippets
- **Settings:** Prompts, Copy, Brand, Store Settings

## Hard rules

- Never publish to Shopify via the desk or legacy intake. Drafts only.
  - **Support exception (v7):** the MCP `cs_send_reviewed` tool sends support replies the owner approved in chat (exact draft versions from `cs_review_sheet`), only when `CS_MCP_SEND=1` is set. It never refunds or cancels. See `docs/cs/CS_V7.md`.
  - **Refunds from the desk (R119):** the owner's admin login only, one confirm, never automatic. The support login gets no refund button and the server refuses it.
  - **Exception (R50):** The MCP `push_to_shopify` tool may push Active when `MCP_ALLOW_ACTIVE=1` is set in the environment, all `ready_check` errors pass, and the per-store `daily_active_cap` is not reached. This requires explicit opt-in from Tony.
- Never commit secrets: `.env`, API keys, Shopify tokens, `ENCRYPTION_KEY`, Vertex JSON, plugin Bearer tokens, Railway tokens.
- Never force-push `main`.
- Do not change pricing to an AI step.
- Deploys to Railway stay with Tony unless he asked you to run `railway up` and the Railway CLI is logged in on this machine.

## Git / Origin

Remote: `https://origin.cursor.com/moar-brands-ai/grok-bot-import.git`

```bash
# after origin auth login
git add -A
git status
git commit -m "Clear, specific message"
git pull --rebase origin main
git push origin main
```

Tell Tony after you push. He pulls from Origin. No files to email or zip.

If `main` moved, rebase and push again. Do not `--force`.

Feature builds from a spec in `docs/` (for example `docs/DASHBOARD_SPEC.md`) go on their own branch, as that spec says. Don't push those to `main`; Tony merges them.
