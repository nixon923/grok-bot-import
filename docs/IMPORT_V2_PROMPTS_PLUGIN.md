# Import v2: Prompts, plugin, and scale

**For:** Claude Code, on the `import-v2` branch. Additive to `docs/IMPORT_V2_SPEC.md` and `docs/IMPORT_V2_KEYWORDS_COPY.md`. Where they differ on Prompts, the plugin dock, brand names, storage cleanup, or scale, this file wins.

---

## 1. Brand names (no curated lists)

Remove the Brand page from the sidebar and merge leftovers into Prompts (per-store image-prompt overrides already live in `src/BrandOverrides.jsx` / `brand_prompt_overrides`). Do not ask the owner to maintain name lists.

A built-in bank in `server/names.js` (women / men / unisex / home, westernized, high perceived value, no trademarks) is the only source. On Write, pick one at random, unique against that store's existing titles (and recent uses). In review, **Shuffle name** picks another from the bank — no model call, no prompt from the owner. Do not invent names in Gemini when the bank has a match for the gender/department.

---

## 2. Prompts page (image-generation library)

**Today:** `src/PromptsPage.jsx` is a flat list of five paths (`WOMEN>CLOTHING`, `WOMEN>BOTTOM`, `MEN>CLOTHING`, `MEN>BOTTOM`, `MISC>ALL`) with a base Nano Banana prompt and `[BACKGROUND]` slots. `resolveForCandidate` needs an exact path and has no parent fallback. Backgrounds exist on the Women Clothing seed (Fall Blur, Cafe, Indoor Shop, Harbor) and as five global keys in `server/backgrounds.js` (studio white/grey, street, indoor, original). Per-store overrides exist but live on a separate Brand flow. No preview, no version history, no Home/generic tree.

**New Prompts page** (one screen, compact dark, replaces Brand + Prompts nav with **Prompts** only):

- **Left: a tree of tags** — Gender or department → category, using the same ~40 ids as Auto Importer §3, plus a **Home / Generic** branch: lighting, garden lights, toys, kitchen, decor, pets, and a catch-all. Click a node to edit its prompt. **Seed only the existing five paths** (`WOMEN>CLOTHING`, `WOMEN>BOTTOM`, `MEN>CLOTHING`, `MEN>BOTTOM`, `MISC>ALL`) plus the parent-fallback behaviour. The owner will add Shoes, Bags, Home/generic, and other prompts later in this page. Unseeded children inherit the parent (`WOMEN>SHOES>HEELS` → `WOMEN>SHOES` → `WOMEN>CLOTHING`). `resolveForCandidate` must implement that fallback and never throw.
- **Center: the prompt** — edit the base text (`[SIZE]`, `[BACKGROUND]`, `[PRODUCT]` slots). Buttons: Save, Duplicate (to a sibling tag), Preview (one optional Kie call with a stored test image or a pasted URL). Version history: last 10 saves in SQLite (`prompt_versions`), one-tap restore.
- **Background / scene presets** for the selected tag, as a row of small thumbnails (or a labelled swatch if no thumb yet) plus the scene text. Seed studio grey, street, cozy interior, garden at dusk, and keep existing ones. The owner can add, edit, duplicate. The Chrome dock shows these as the post-tag preset picker.
- **Per-store overrides:** a store chip row at the top of the editor. "Default" is the shared library; picking a store shows/edits that store's override (existing `brand_prompt_overrides`, including a different background set). Empty override = inherit default.

**Apparel vs generic (Stage 1 decides when dock tags are empty).**

- **Apparel / shoes / bags:** as already specified — selected supplier photos, and if Generate is on, 1 Kie image per chosen variant (plus optional detail shot) using the tag's prompt + the backgrounds picked in the dock.
- **Home / generic** (lighting, garden lights, toys, kitchen, decor, pets, etc.): do not generate on-model or per-variant fashion shots. Generate **lifestyle scenes**: the product, unchanged, placed in a real-use setting from the tag's presets (e.g. a lamp on a bedside table at dusk). Default count: **1 lifestyle shot + kept supplier detail / packshot images**. Store setting `lifestyle_count` (default **1**, configurable). Supplier images still go through select/crop/sort.

---

## 3. Chrome plugin dock

**Today:** a light-themed fixed column (`min-width: 232px`, `width: fit-content`) at top-right, minimizable off-screen to a 22px tab. It can grow tall and feels like a stack of sections, not one compact sheet. Multi-store already exists in the plan; background presets after tags do not.

**Target:** a compact **dark** Apple-like floating panel, **360 px wide**, never full-screen. Draggable; snaps to the right dock. Collapses to a **pill** (logo, in-flight badge, chevron) at the bottom-right or dock edge. Rebinds on 1688 detail SPA navigations without reload. Remember last stores, generate, aspect, selected backgrounds, and chosen variants **per tag**.

```
┌─────────────────────────────────────┐  360 px
│ ⬤  Adler House, Bay          3  ▭  │  stores summary, badge, collapse
├─────────────────────────────────────┤
│ Tags   [Women] [Shoes] [Heels]   ✎  │  auto-filled chips, always visible
│ Scenes  [grey] [street] [dusk]  +   │  thumbs for this tag; multi-select
│ Variants              All  Invert   │
│  [■] Black   [■] Tan   [■] Wine     │  thumbnail grid, multi-select
│ Stores     [House] [Bay]            │  multi-select chips
│ □ Unique images per store           │  off = share the image set
│ Generate  ●     Aspect  [4:5]       │
│ ▸ Note / size chart                 │  collapsed
│ [        Send         ]  [ + next ] │  Enter = Send
└─────────────────────────────────────┘
     ● pill:  BRANDR  3  ▾
```

Flow, in that order: tags → scene/background presets for the selected tag → variants → stores → generate + aspect → Send. Keep already specified speed items: Select all / Invert, Send & next tab, queued Send (returns a group id at once, badge + retry toast), shortcuts Enter / S / G, Note collapsed. Manual tags still always win; empty tags let Stage 1 decide (including apparel vs generic).

**Multi-store:** one Send can target many stores. **Copy is always unique per store.** Images are **shared by default** (prepared once). Optional "Unique images per store" runs Kie per store using that store's prompt override and the chosen backgrounds; off is the default and is enough.

---

## 4. Scale plan (500+/week, then ~2,000)

All three routes already share one pipeline. **500 products/week is achievable** on the current single Railway service and SQLite, with the settings below. **~2,000/week (20 stores) is achievable later** if Generate is used carefully and the volume is resized; Postgres is not required at 500.

**Today's bottlenecks (must fix in v2):**

- Legacy `jobs.js` runs **one job at a time** (`chain = chain.then(...)`). Intake already has a pool (`INTAKE_CONCURRENCY`, default **4**, max 16 in `intake/run.js`). V2 must use that pool (or the same pattern), not the serial chain.
- Kie generation is slow (often tens of seconds per image) and has no global semaphore — 4 jobs × several variants can stampede the API and RAM.
- `cropToFile` does not cap long edge; sharp can spike memory on large 1688 originals.
- No media cleanup (fixed in Auto Importer §12: **delete immediately** after a verified Shopify push).
- Volume `moar-data` is **500 MB**.

**Concrete settings** (env, documented in `.env.example`):

| Knob | Default | Notes |
| --- | --- | --- |
| `INTAKE_CONCURRENCY` | 6 (cap 8) | Whole-job parallelism |
| `KIE_CONCURRENCY` | `3 ×` number of healthy Kie keys (cap configurable, default cap 12) | Global semaphore around `kie.generateImage` |
| `SHARP_CONCURRENCY` | 2 | Resize/crop only; long edge 1600 |
| Shopify media | **1 in flight per store**; stores may run in parallel | Sequential upload queue per store; cost-aware throttle + backoff; retries are idempotent |
| Gemini / Kie keys | pool, see below | Round-robin, failover, cooldown |
| Auto-retry | 3 attempts, 15s × 2^n backoff | Failed lane; digest lists leftovers |

**API key pools.** Settings (and env) accept **several Gemini keys and several Kie keys**. Store them as secrets / encrypted settings; never print or log the values (mask in the UI, show only last 4). A key pool does **round-robin** across healthy keys, tracks per-key rate and errors, **fails over** automatically on a 429 or quota error, and puts that key on a **cooldown** before retrying it. Kie concurrency scales as `3 ×` healthy Kie keys (configurable cap). Gemini calls use the same pool pattern. Never log keys.

**Idempotency:** before create, look up `moar.offer_id` (SKU = 1688 offer code) **on that store**. Same offer may exist on another store (unique copy). Spy rips use the Spy SKU rule. Re-Send of the same offer+store updates or no-ops, never a second draft.

**Shopify limits (real rules):** GraphQL is a leaky bucket in **cost points**, not raw calls. Standard ~**100 points/s** (Plus 1000). `productCreate` is ~10 + 0.4/metafield + **1.9 per media**; a 12-image product is ~33 points — fine if paced. A single query cannot exceed 1000 points. The **1,000 new variants per store per day** throttle applies only after that store already has **50,000 variants** (`productCreate` / variant bulk mutations). Adler stores are far below that; still log variant count and warn at 40k. Burst-approving 50 drafts is OK on points; the slow part is staged image upload — keep the 4-wide cap.

**Review UX at 500/week:** ~100/day. The 50-card bulk approve, keyboard (`J/K`, `A`), store + lane filters, and Ready pre-check are enough if ≥70% land in Ready. Add only: a "today" filter, and hide Done by default. Doubts stay one-tap. No second review step.

**Railway:** one replica in `iad`, usage-priced (no fixed CPU/RAM cap in the service config). Sharp + 2 concurrent crops is safe; do not raise `SHARP_CONCURRENCY` without watching RSS. Live-resize the volume to 5 GB if used space >70% ($0.15/GB used).

**What breaks first:** **Kie throughput** once Generate is on. At ~20s/image and `KIE_CONCURRENCY=3` (one key), about **540 images/hour**; more keys raise that roughly linearly (`3 ×` keys). 500 apparel products/week with 4 variants + optional detail ≈ 2,000–2,500 images → **4–5 hours of generate time with one key**, which fits a week but not a same-day burst of 500 with Generate. Without Generate (supplier photos only), the limiter is Shopify media upload on Approve (one queue per store), then humans in Check/Doubts. The 500 MB volume is next if cleanup is skipped. **SQLite is later:** fine at 500 and at 2,000/week on one process; move to **Postgres** only if you need a second replica, or if WAL lock errors show up under a higher worker count.

**Per-week cost, 500 products, one store (estimate, Nov 2026):** Gemini Understand+Write+select ≈ $0.005–$0.008 each → **about $3–$4 / week** (two stores, unique copy, ~$4–$5). Railway Pro $20/month is about $5/week plus a little CPU for sharp — **about $8–$12 / week excluding Kie**. Kie is billed per credit (`$0.005/credit` in code) and **will dominate if Generate is on**; typical credits per image are not hardcoded, so treat Kie as unknown until live `cost.usd` is logged.

---

## 5. Cheap agentic extras (do these)

- Auto-retry Failed items (table above) and include leftovers in the **daily Bot digest** for Tony/Quentin (already in SPEC §8).
- **Shopify duplicate check** on intake (offer_id / SKU on that store) — skip or link, don't create.
- When a Spy price exists for the same product, show it on the review card and flag if our retail is >15% above the competitor (pricing stays code; this is a soft Check flag only).

No other new surfaces.
