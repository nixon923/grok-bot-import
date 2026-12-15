# R87 — Imports: stuck on "pushing", description length, retry keeps AI images, fewer failures

**Model:** Claude Sonnet. Skip Plan mode. Fresh session.

## Locked rules
- Start: \`git checkout main && git pull github main\`, then \`git checkout -b r87-import-push-length-failures\`.
- Push only that branch: \`git push -u github r87-import-push-length-failures\`. Never push or merge to \`main\`.
- Never open \`.env\`. Never print secrets or tokens. Never touch deploy config or Railway.
- No real Shopify, Kie, Vertex or Gemini calls. Tests use mocks only.
- Description rules (do not break): the Shopify product description IS the GMC description (via Simprosys). Format = first-line hook, deciding facts, body, bullets, then the size chart appended at push. The size chart stays exactly as the AI generated it; never drop or trim chart rows. The description-length warning stays a **soft, non-blocking** warning.
- AI-generated images must stay on the listing. Never delete, drop or replace an existing AI image on retry. Crop rules are out of scope.
- Surgical changes. Additive DB changes only. Stop after pushing.

## Goal
1. A job whose product reached Shopify must never stay on "pushing…" / In progress. It finishes (job cleared to the registry, as today) or ends as a clear failed state that can be retried.
2. Generated descriptions land inside 650–950 plain-text characters (aim 750–900) more often.
3. Retry reuses AI images and steps that already succeeded, and redoes only what failed.
4. Fewer failed imports, through targeted retries/backoff, timeouts, stale-push recovery and clearer errors.

## Findings on main 82e653f (verify, then fix)

### A. Stuck on "pushing"
- Approve sets \`lane='pushing'\` immediately (\`server/importv2/routes.js:361-362\`; retry \`:398\`; MCP \`server/mcp/tools.js:595, 667\`). The push then runs in an **in-memory** per-store queue (\`server/importv2/shopifyPush.js:40-66\`).
- The product is created by productSet (\`shopifyPush.js\` ~1664). After that the push still uploads Review media one image at a time (\`uploadReviewMediaSequential\` 1114), polls media up to 60 s (\`pollMediaReady\` 1230), links variant images, verifies, publishes channels, and adds collections (~1771). Only then is the job finalised (\`finalizePushedImportJob\`, \`pipeline.js:1488\`, which deletes the job row) or set to \`failed\` (~1790). So the product is visible in Shopify while the UI still says "Pushing…", and every extra step adds time.
- **Shopify GraphQL calls have no timeout.** \`shopifyAdminFetch\` (\`server/shopifyAuth.js:172\`) calls fetch with no \`AbortSignal\`. One hung request leaves the job on "pushing" forever and blocks every later push for that store, because pushes run one at a time per store.
- **Nothing recovers a "pushing" job after a restart or deploy.** The queue is in memory, and the startup recovery in \`jobQueue.js\` only re-queues import jobs, not pushes. A job left on "pushing" cannot be retried: \`retryShopifyPush\` accepts only \`failed\`/\`doubt\` (\`routes.js:391\`), and approve skips jobs that are already "pushing" (\`routes.js:343\`).
- The product id is not saved right after productSet, so after a crash there is no record of the created draft.
- The length warning is not the cause: \`description_length\` is a soft flag (\`pipeline.js:1099\`) and push does not check it. Keep it that way.

### B. Description length
- The prompt targets 650–950 (\`server/copyPromptUpgrades.js:32\` \`R77_DESCRIPTION_SPEC\`, also embedded in \`server/pipelinePrompts.js:7\`). There is no self-check.
- The length guard (\`server/importv2/copyV2.js:385-406\`) retries only when the text is outside **600–1000**, and keeps the retry only if it is closer to 650–950. A 1011-character result can survive one weak retry. There is a second copy of this logic for tone/angle regeneration (~1028-1046).
- The warning shows when the text is outside 600–1000 but says "target 650-950" (\`pipeline.js:1099\`).
- Prompts saved in the DB (\`copyPromptPair\`, \`copyV2.js:511\`) can override the default listing prompt, so a code-only prompt change may not reach production.

### C. Retry and AI images
- Push retry (\`/v2/retry/:id\` → \`retryShopifyPush\`) does not rerun the pipeline, so AI images are kept.
- Full reprocess (\`/v2/reprocess/:id\` → \`reprocessJob\`, \`routes.js:318-326\`) reruns the whole pipeline. Kie is skipped only if the **group** row already holds generated images (\`pipeline.js:922-935\`, condition at \`:1010\`). The job's own \`payload.generated_images\` is used only as a fallback at the end (\`:1136\`).
- The card Retry in In progress (\`src/importv2/ImportsPage.jsx\` ~508 → \`POST /v2/imports/:id/retry\`, \`routes.js:305-314\`) sends **any** failed job without a \`shopify_product_id\` to full reprocess. That includes push failures that happened before the product id was saved. The panel button instead retries only the push when \`shopify_push_error\` is set (\`ImportsPage.jsx\` ~866-874). The two buttons disagree.
- Gallery edits rewrite the group \`images_json\` with AI images mixed in (\`routes.js\` ~1122-1128). Check that reprocess never turns those into duplicate gallery images.

### D. Failures
- Stage 1 and Stage 2 errors are caught and saved as \`failed\`, then the function returns normally (\`pipeline.js:556-561\`, \`:701-706\`). The queue therefore never auto-retries them, even for timeouts, 429s, 5xx or bad JSON (\`jobQueue.js:33-40, 198\`). \`callV2Model\` (\`copyV2.js:149-225\`) falls back from Vertex to Gemini but does not retry a transient error itself.
- \`JSON.parse\` of the listing response (\`copyV2.js:678\`) fails the whole write on malformed JSON.
- Verify marks the job \`failed\` when the product exists but something mismatches (\`shopifyPush.js:1311-1378\`, e.g. \`image_order_mismatch\`, SEO title mismatch, "Status is X, expected DRAFT"). The error text should say the draft exists and link it.
- There is no production data on the box (only test DBs), so these causes come from reading the code. Log clear failure reasons so real causes can be counted later.

## Steps

### 1. Push always reaches a final state (\`server/importv2/shopifyPush.js\`, \`server/shopifyAuth.js\`, \`server/importv2/routes.js\`, \`server/app.js\`)
- Add a timeout to Shopify Admin requests (default 30 s per call, env \`SHOPIFY_HTTP_TIMEOUT_MS\`), in \`shopifyAdminFetch\` or \`gqlV2\`. A timeout counts as a retryable error inside the existing \`gqlV2\` retry loop.
- Add an overall push deadline (default 6 min, env \`SHOPIFY_PUSH_DEADLINE_MS\`). When it passes, stop and set \`lane='failed'\` with \`shopify_push_error = 'Push timed out at <step>'\`. If the product was created, keep its id so retry uses \`fixAndVerify\` and never creates a duplicate.
- Save \`shopify_product_id\` on the job right after productSet creates the product (and when an existing product is found).
- **Startup recovery:** on boot, for every job with \`lane='pushing'\`: if it has a product id or the product is found on Shopify, re-enqueue the push, which runs \`fixAndVerify\` and finalises it. Otherwise set \`lane='failed'\` with "Push was interrupted by a restart — press Retry". Never create a second product.
- **Watchdog:** every minute, a job on "pushing" whose \`updated_at\` is older than the deadline plus 2 min, and which is not in the in-memory queue, gets the same recovery.
- Make stuck "pushing" jobs retryable: allow retry when a job has been "pushing" longer than the deadline.
- Speed: keep the order of steps, but do not let slow non-critical steps hold the job. Channel publishing and collections stay best-effort. If media is still PROCESSING after the poll, record a warning and continue, as today. Do not mark a job done before the product exists.
- Optional UI: while "pushing", if the job has a product id, show "Finishing in Shopify…" and an "Open in Shopify" link.
- The length warning must never affect push or completion. Add a test for that.

### 2. Description length (\`server/copyPromptUpgrades.js\`, \`server/pipelinePrompts.js\`, \`server/importv2/copyV2.js\`)
- Change the description spec to: "HARD LIMIT: the description (hook + paragraphs + bullets, plain text, size chart excluded) must be 650–950 characters. AIM FOR 750–900. SELF-CHECK: before returning, count the plain-text characters. If the count is over 900, shorten the body; if under 700, add one useful factual sentence. Count again." Keep the structure (hook, deciding facts, body, bullets) and all existing wording rules.
- Make it apply even when the listing prompt is saved in the DB: append the length rule at runtime if the final system prompt does not already contain it (same idea as \`appendIfMissing\`).
- Length guard in \`runWrite\` and in the tone/angle path: if the result is outside 650–950, do **one** correction call that asks for 750–900 and includes the current text. If it is over 950, ask it to shorten the body and bullets only. Keep whichever result is closer to 650–950, and prefer one inside 650–950. Never trim the size chart, and never cut text mechanically mid-sentence. If it is still outside, keep it and let the soft warning show.
- Count plain text with \`descriptionPlainText\`, excluding any \`<table>\` size chart in the description.

### 3. Retry reuses finished work (\`server/importv2/pipeline.js\`, \`server/importv2/routes.js\`)
- On reprocess, if the job's \`payload.generated_images\` has images, or the group has them, or a snapshot has them: **do not call Kie for those**. Keep the existing AI images, including the user's crops and edits.
- If some colours are missing an AI image (\`ai_images_partial\`), generate only the missing colours with \`onlyColours\`, and append them. Never replace existing ones.
- If the job already has a processed gallery (\`payload.image_pipeline.gallery\`), reuse it instead of rerunning the image pipeline, unless the failure was \`image_pipeline_failed\` or a sharp error.
- Reuse saved \`stage1\`/\`copy\` only if they exist and the failed step came after them. Otherwise regenerate them. Keep this simple and safe.
- Make the card Retry and the panel Retry behave the same: if \`shopify_push_error\` is set, or the job has a product id, retry only the Shopify push. Run a full reprocess only when the pipeline itself failed.

### 4. Fewer failures (\`server/importv2/pipeline.js\`, \`server/importv2/copyV2.js\`, \`server/importv2/jobQueue.js\`, \`server/importv2/shopifyPush.js\`)
- Stage 1 / Stage 2: retry transient errors (timeout/abort, 429, 5xx, network) up to 3 times with backoff (e.g. 2 s, 5 s, 10 s) before marking the job failed. Retry malformed or missing JSON once.
- When a job does fail, store a short, clear reason with the step name, e.g. "Stage 2 (copy) failed: Gemini 503 after 3 tries".
- Push: retry transient Shopify errors (429, 5xx, timeout) with backoff, as \`gqlV2\` already does, and make sure timeouts are included.
- Verify failures: keep them as failed, but write "Draft created in Shopify, check: <reason>" and keep the product id so Retry fixes the same draft.
- Kie: keep the current 2 attempts per colour. Make sure a failed colour never removes other colours' images.

## Tests (add \`test/r87-import-push-length-failures.test.js\`)
- Push where productSet succeeds and a later Shopify call hangs: with a short timeout it ends as \`failed\` with the product id kept, and never stays "pushing".
- Startup recovery: a "pushing" job with a product id is finalised through \`fixAndVerify\` without a second productSet create. A "pushing" job without a product becomes \`failed\` and retryable.
- A description of 1011 characters does not block approve or push, and the job completes.
- Length guard: a mocked first result of 1011 chars gets one correction call, and a mocked correction of 850 is kept. A \`<table>\` chart is not counted and not changed.
- The runtime prompt contains the 750–900 aim and the self-check, even when a DB-saved listing prompt is used.
- Reprocess of a job with \`payload.generated_images\` and an empty group: Kie is not called, and the images are unchanged. With one colour missing, only that colour is generated.
- Card retry on a push failure retries the push, not the full pipeline.
- Stage 2 transient 503 twice, then success: the job is not failed.
- Run \`npm test\` and \`npm run build\`. If \`META_ACCESS_TOKEN\` is set in the shell, rerun with \`env -u META_ACCESS_TOKEN npm test\`. Ignore only the 2 pre-existing failures: "candidate to job fails clearly when Shopify is not connected" and "go live blocked without token even with test". Restore any \`tmp/*.png\` changed by tests; do not commit them or \`dist\`.

## Done when
- [ ] A push always ends finalised or failed with a clear reason; hung Shopify calls time out; "pushing" jobs left by a restart are recovered or made retryable; no duplicate products.
- [ ] The length warning stays soft and never blocks completion.
- [ ] The description prompt aims for 750–900 with a hard 650–950 limit and a self-check; one correction pass; size chart untouched.
- [ ] Retry reuses existing AI images and finished steps, fills only missing colours, and both Retry buttons agree.
- [ ] Transient Stage 1/2 and push errors are retried with backoff; failure messages name the step.
- [ ] AI images never disappear. Crop behaviour unchanged.
- [ ] Tests (minus known failures) and build pass.
- [ ] Committed, pushed to \`github r87-import-push-length-failures\`. STOP and reply "pushed". Do not merge or deploy.
