# Season Sort — Scheduled Task

## What it does

The season sort task labels unlabelled shelf picks with Winter, Summer, or Evergreen using Claude. It runs daily so the AI Picks shelf always hides out-of-season items by default.

> **Research preview notice:** claude.ai Scheduled tasks are a research preview. Features, limits, and availability can change. Runs count against your Claude plan's usage.

## Setup

1. Go to claude.ai → **Scheduled tasks** (the name may differ in your view).
2. Click **New task**.
3. Name: `Season sort`.
4. Frequency: **Daily** (early morning, Vancouver time).
5. Under **Connections / Integrations**, enable the **MOAR Desk** connector (see `docs/MCP_SETUP.md` for one-time setup).
6. Paste the prompt below into the task body.
7. Save, then **run it once by hand** to verify it works before the schedule kicks in.

## Prompt

```text
Use only the MOAR Desk tools. For each store in the list adler-house, adler-bay (edit this list if stores change): repeat up to 6 rounds: call list_unseasoned(store, 50); stop when remaining is 0; label each item from its title and tags only: Winter = needs cold weather (coats, knits, boots, thermal, fleece, holiday knitwear), Summer = needs hot weather (swimwear, sandals, tanks, linen shorts, sundresses), Evergreen = year-round, home goods, accessories, anything unsure (when in doubt choose Evergreen); then call set_season once per label with the matching ids. Never call import_from_shelf, dismiss, edit_draft, flag or any other tool; never change prices; do not ask questions. Finish with one summary line: counts per label per store and anything left over.
```

## How to check

Open **AI Picks** in the desk. The chip under the store tabs should read "In season · N hidden". Clicking it switches to "Showing all". Winter and Summer tags appear on cards; Evergreen cards have no season tag.

## How to pause

Disable the scheduled task in claude.ai → Scheduled tasks.
