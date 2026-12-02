# MOAR Desk MCP Connector — Setup Guide

This connects claude.ai chat to your shelf, drafts, and competitor gap data.
Nothing is ever published — products stay draft only. The connector cannot change prices, compare-at, or Shopify status.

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

They **cannot** publish products, change prices, or access secrets.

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
