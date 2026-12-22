# R104 — Use "Winter Spring" instead of "Fall Winter" on import SEO titles

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: `git checkout main && git pull github main`, then `git checkout -b r104-winter-spring`.
- Push only that branch: `git push -u github r104-winter-spring`. Never push or merge to `main`.
- Never open `.env`. Never print secrets. Never touch deploy config, the Dockerfile, Railway or env settings.
- Do not change the live Copy prompt in the database. The owner already saved "Winter Spring" there.
- Stop after pushing and say "pushed".

## Owner request (Dec 21, 2026)
New import SEO titles should say "Winter Spring" instead of "Fall Winter".

## What still says Fall Winter
The live SEO title prompt on the Copy page was already changed to "Winter Spring" on Dec 21. These code paths can still put "Fall Winter" on a new SEO title:

1. `server/copyPostProcess.js` `computeSeason`: August through January returns `"Fall Winter"`. `ensureSeasonInSeoTitle` adds that phrase when an SEO title has no season word. December is in that window.
2. `SEASONAL_PRODUCT_PHRASES['Fall Winter']` in the same file. Keep the product phrases, but key them by `"Winter Spring"` if the season name changes. Do not rewrite phrases like "Winter Jacket" unless they contain "Fall Winter".
3. `server/pipelinePrompts.js` `SEO_TITLE_SIMPLE_SYSTEM_PROMPT` still contains "Fall Winter" 3 times. This is the seeded default. "Restore seeded text" on the Copy page would bring "Fall Winter" back. Change those 3 to "Winter Spring".
4. `server/importv2/locale.js` translates `秋冬` to `Fall Winter`. If that translation is used as a keyword for copy, change it to `Winter Spring`.

## Changes
- From August through January, the season added to an SEO title with no season word is `"Winter Spring"`.
- February through July stays `"Spring Summer"`.
- The seeded SEO prompt and the `秋冬` translation use `"Winter Spring"`.
- If an SEO title already contains "Fall Winter", replace that phrase with "Winter Spring" during post-processing, so a model that still writes the old phrase does not keep it.
- Do not change already imported Shopify products.
- Update tests that expect "Fall Winter" for the August–January season, including `test/s15-postprocess.test.js` and `test/s12-seo-prompt.test.js`.

## Done when
- A seasonal SEO title with no season word, generated in December, gets "Winter Spring" and not "Fall Winter".
- An SEO title that already says "Winter Spring" is left as is.
- Restore seeded text would restore "Winter Spring", not "Fall Winter".
- `TZ=UTC npm test` passes except the known failure "candidate to job fails clearly when Shopify is not connected", and `npm run build` succeeds.
- Branch `r104-winter-spring` is pushed to `github` only. Stop and say "pushed".
