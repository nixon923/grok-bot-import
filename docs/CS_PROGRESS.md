# Support build progress

Spec: `docs/CS_SPEC.md`. Branch: `support`. Everything runs in mock mode (`SUPPORT_MOCK=1`); no real keys needed.

## Milestones

- [x] **M0** — schema (`server/cs/schema.js`), seed stores, name picker (`server/cs/names.js`), hooked into `server/db.js` migrate, tests `test/cs-schema.test.js`.
- [x] **M1** — spam rules (`spam.js`), identify (`identify.js`), policy engine (`policy.js`), fixtures (`test/fixtures/cs/threads.json`), tests `test/cs-policy.test.js`.
- [x] **M2** — prompts (`prompts.js`, v1 templates), draft (`draft.js`, Vertex `gemini-2.5-flash` + template fallback), factual QA (`qa.js`), tests `test/cs-draft.test.js`.
- [x] **M3** — Gmail adapter (`gmail.js`, OAuth + readonly pull + in-thread send), Shopify order lookup (`shopify.js`), fixture mocks (`mock.js`), run pipeline (`run.js`: locks, run log, reopen ≤14d, idempotent by Gmail message id), tests `test/cs-run.test.js`.
- [x] **M4** — routes (`routes.js`, spec §6 endpoints, Gmail callback on the open app with signed state), daily scheduler (`schedule.js`, 07:00 America/Vancouver, `SUPPORT_CRON=0` off), wired into `server/app.js` + `server/index.js`, `.env.example` names appended, never-send-unless-approved tests `test/cs-routes.test.js`.
- [x] **M5** — UI: Support group in the sidebar with a live badge, Queue page (`src/cs/SupportPage.jsx`: HUD, presets, filters, table + mobile cards, detail pane with draft editor, J/K/A/E/S/Esc), Settings page (`src/cs/SupportSettings.jsx`), CSS appended to `src/styles.css`. Build + tests green.
- [x] **M6** — `scripts/cs-screenshots.mjs` (mock data, temp DB, Playwright), 7 shots in `docs/screenshots/support/`, inspected. Fixes found by looking: queue grid clamped with `minmax(0, 1fr)` (235px mobile overflow gone), compact header Send button, draft preview skips the greeting line, WISMO shot uses the shipped order with tracking.
- [x] **M7** — final `npm test` 201/204 (only the 3 pre-existing Windows ads-mcp fails), `npm run build` green, branch pushed.

## Current state

Done. All milestones M0–M7 complete on `support`; Tony merges.

## Decisions for Tony

- Pre-existing, unrelated: 3 tests in `test/ads-mcp.test.js` fail on this Windows machine even on a clean checkout (they expect Unix `/tmp` fixture paths). All CS tests and every other existing test pass. Nothing in the support build touches ads.

- Agent names are picked uniformly at random from the spec's 46-name list when the cs_stores row is first created; re-running migrations never changes a saved name.
- `cs_stores` seeds Adler House (US/USD) and Adler Bay (UK/GBP) with the §1.1 addresses and policy URLs. Existing rows are never overwritten on migrate.

## Gmail OAuth setup (Tony, later — see spec §8)

1. In Google Cloud (same project as Vertex is fine), enable the **Gmail API**.
2. OAuth consent screen: keep the app in **Testing** for the pilot and add the support Gmail as a test user. Tokens may expire every 7 days until verified or moved to a Workspace Internal app — expected for the pilot.
3. Create an OAuth **Web application** client with redirect URIs `https://moarbrands.com/api/cs/gmail/callback` and `http://127.0.0.1:4317/api/cs/gmail/callback`.
4. Set `GMAIL_OAUTH_CLIENT_ID` and `GMAIL_OAUTH_CLIENT_SECRET` in Railway and local `.env`. Never commit them.
5. In Support Settings, click **Connect Gmail** for Adler House and approve.
6. Run now on mock first, then a real pull. Nothing sends until a human approves.
