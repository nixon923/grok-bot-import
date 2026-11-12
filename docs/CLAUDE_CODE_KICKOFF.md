# Claude Code kickoff prompt

Paste everything inside the box below into Claude Code as your first message. Do this in the `moar-dashboard` folder.

```text
You are building the Ads Performance dashboard for this repo (MOAR Brands import desk).

1. Read CLAUDE.md, then read docs/DASHBOARD_SPEC.md completely. The spec is the source of truth. Where it is stricter than CLAUDE.md, follow the spec.
2. Version control. These rules are mandatory:
   - Run: git fetch origin && git switch -c dashboard origin/main
     If the branch already exists, run instead: git switch dashboard && git pull --rebase origin dashboard
   - Work and commit ONLY on the branch "dashboard". Never commit to, merge into or push main.
   - Never force-push. Never rewrite pushed history.
   - Commit small and often, with messages starting "Ads:". After each milestone, run: git push -u origin dashboard
3. Safety. These rules are mandatory:
   - Make only the existing-file edits listed in spec §3.1. All other work goes in new files. Use additive migrations only.
   - Never set a Shopify product to Active. Never delete products or metafields. Make no Google Ads writes.
   - Never print, log or commit secrets. Add no new npm dependencies.
   - Install Playwright for screenshots with --no-save only.
4. Build milestones M0 to M7 from spec §13, in order. For each milestone:
   - Implement it.
   - Run npm test. Everything must be green, including all existing tests.
   - Take the screenshots listed in spec §11 and look at them yourself. Fix anything off-style: no blue borders, no hover links, no horizontal scroll at 390px.
   - Update docs/DASHBOARD_PROGRESS.md.
   - Commit, then push the dashboard branch.
5. Everything runs in mock mode (ADS_MOCK=1) with the synthetic fixtures you create. You do NOT need any API keys. Do not ask me for keys.
6. I am not technical. Don't ask me technical questions. Make a sensible decision, write it under "Decisions for Tony" in docs/DASHBOARD_PROGRESS.md, and continue.
7. If a session stops or runs out of usage, resume from docs/DASHBOARD_PROGRESS.md.
8. When everything is finished:
   - Confirm that npm test and npm run build pass.
   - Confirm that git status is clean.
   - Run git push -u origin dashboard
   - Show me the output of: git log --oneline origin/main..dashboard
   - End with exactly this line: DONE: dashboard branch pushed
9. If the push fails, run: git bundle create dashboard.bundle origin/main..dashboard
   Then tell me the full path of dashboard.bundle.
```

## If Claude Code stops halfway

Open Claude Code again in the same folder and paste this:

```text
Continue the dashboard build. Read docs/DASHBOARD_PROGRESS.md and docs/DASHBOARD_SPEC.md, make sure you are on the "dashboard" branch (git switch dashboard), and carry on from the next unfinished milestone with the same rules.
```
