# MOAR Desk MCP Connector — Setup Guide

This connects claude.ai chat to your shelf, drafts, and competitor gap data.
By default products stay draft only. The connector cannot change prices or compare-at.
Active pushes are opt-in — see [Active push](#active-push-opt-in-r50) below.

## 1. Generate a token and add it to Railway

The token is a long random string that acts as the URL password.

Run this once to generate one:

```
openssl rand -hex 24
```

Copy the output (48 hex characters).

In Railway → your service → **Variables** → **+ New Variable**:

| Name | Value |
|------|-------|
| `MCP_TOKEN` | *(paste the token here)* |

Click **Deploy** to restart the service.

## 2. Add the connector in claude.ai

1. Go to **claude.ai** → click your avatar (top right) → **Settings**
2. Click **Connectors** (or **Integrations**) → **Add custom connector**
3. Fill in:
   - **Name**: `MOAR Desk`
   - **URL**: `https://moarbrands.com/mcp/<paste-your-token-here>`
4. Leave all other fields empty — there is no separate auth header.
5. Click **Add**.

## 3. Test it

In a new claude.ai chat, try:

> "Use MOAR Desk to show the Adler House shelf."

> "What are competitors selling that Adler Bay doesn't carry?"

> "List the Adler House review drafts."

> "Finish the draft for job ij_abc123."

The connector responds with live data from the desk.

## Security note

The connector URL is a password. Anyone with it can:
- Read the shelf and drafts
- Import shelf picks (creates draft candidates, never published)
- Edit draft copy, variant names, and image order
- Flag doubts on drafts

They **cannot** change prices or access secrets. `desk_query` / `desk_schema` read the desk database on a read-only connection and refuse secret columns (`*_enc`, tokens, keys) and customer data tables (support emails and messages, pixel identities). `ads_set_draft` can set products to Draft (never Active) when called with `confirm=true`.

## Other AI agents (Grok, ChatGPT, scripts)

Any client that speaks MCP over Streamable HTTP can use the same URL (`https://moarbrands.com/mcp/<token>`). For plain HTTP, the snapshot is also at `GET /metrics/v1/media-buyer` with `Authorization: Bearer $METRICS_API_TOKEN` — see `docs/METRICS_API.md`. Active product pushes require `MCP_ALLOW_ACTIVE=1` on the server (off by default).

**To rotate the token**: change `MCP_TOKEN` in Railway and re-add the connector in claude.ai with the new URL.

Do not paste the URL in chats, screenshots, or shared docs.

## Scheduled tasks (optional)

Claude connectors can be attached to claude.ai **Scheduled Tasks**.
Before setting one up permanently, run a dry-run first:

> "Use MOAR Desk to show the Adler House shelf — just a test run, don't take any action."

Confirm it returns sensible data before attaching it to an automated task.

## Available tools

| Tool | What it does |
|------|-------------|
| `get_shelf` | Show open shelf picks for a store |
| `import_from_shelf` | Import picks as draft candidates |
| `dismiss` | Dismiss picks (never return to that store) |
| `set_season` | Tag picks as Winter / Summer / Evergreen |
| `list_drafts` | List import jobs by lane |
| `get_draft` | Inspect one draft (copy, variants, images, doubts) |
| `edit_draft` | Edit title, SEO, description, variant names, image order |
| `flag` | Add a question/doubt to a draft |
| `competitor_gap` | Top competitor best-sellers not yet in this store's catalog |
| `finish_draft` | Auto-finish a draft: clean variant labels, reorder photos, polish title |
| `list_unseasoned` | List open shelf picks with no season label yet, for the scheduled season-sort task |
| `ready_check` | Audit a draft for push readiness (errors + warnings, non-destructive) |
| `push_to_shopify` | Push a draft to Shopify (Active only when `MCP_ALLOW_ACTIVE=1` is set, all checks pass, and daily cap not reached) |
| `find_similar` | Find shelf picks that are similar to an existing draft or pick |
| `import_items` | Import a list of shelf picks as draft candidates |
| `shelf_status` | Open / limit / daily_new / slots_available for a store's shelf, by source |
| `list_spy_candidates` | Spy products not on the shelf, not dismissed/imported/hidden (paged) |
| `add_to_shelf` | Add `spy:<id>` refs to a shelf within limits (`dry_run` supported) |
| `hide_from_shelf` | Reversibly hide off-profile picks (not a dismiss) |
| `unhide_on_shelf` | Restore hidden picks |
| `get_rules` | Return the current operating rules for this desk |
| `media_buyer_snapshot` | One call, all stores: day-by-day spend/sales, break-even, and per product image + title, status, price, cost, season fit, spend / revenue / ROAS (window, 3d, 7d, by day), flags and "draft?" hints. Read-only, SQLite only |
| `ads_set_draft` | Set products to Draft to stop their spend. Dry run by default; applies only with `dry_run=false` and `confirm=true` |
| `desk_schema` | Wide read-only access: every readable table with columns and row counts |
| `desk_query` | Wide read-only access: one SELECT on the desk database (max 500 rows). Writes, secrets and customer personal data are refused |

P&L / CFO tools (`pnl_*`) are listed in `docs/PNL_DESK.md` (R107–R110). The CFO routine that uses them is in `docs/CFO_ROUTINE.md`.

## Active push opt-in (R50)

By default `push_to_shopify` creates Shopify **draft** products only. To allow the tool to push **Active** products, Tony must:

1. Add `MCP_ALLOW_ACTIVE=1` to Railway → Variables → Deploy.
2. Set a **MCP active cap** per store in Desk → Settings → Pricing (default 20 per day, 0 disables entirely).

The tool will refuse to push Active if any `ready_check` error is present, or if the daily cap is reached.

**Ready-check errors that block Active push** (run `ready_check` first to see the full list):
- Missing price, margin too low, compare-at implausible
- Missing variant images or sizes
- Chinese text in copy
- Title or SEO out of range
- Fewer than 2 gallery images
- Open doubts or hard flags

Warnings (e.g. `no_size_chart`, `no_1688_link`) are reported but do not block the push.

**To disable Active push**: remove `MCP_ALLOW_ACTIVE` from Railway, or set `daily_active_cap = 0` in store settings.
