# Claude Code kickoff prompt: Import v2

Paste everything inside the box below into Claude Code as your first message. Run it in `Desktop\MOAR BRANDS\grok-bot-import`.

```text
You are building Import v2 for this repo (MOAR Brands import desk).

1. Read CLAUDE.md, then read docs/IMPORT_V2_SPEC.md completely. The spec is the source of truth. Where it is stricter than CLAUDE.md, follow the spec.
2. Version control. Mandatory:
   - Run: git fetch origin && git switch -c import-v2 origin/main
     If that says the branch already exists: git switch import-v2
     Then, only if origin/import-v2 exists: git pull --rebase origin import-v2
   - Work and commit ONLY on "import-v2". Never commit to, merge into or push main.
   - Never force-push. Never rewrite pushed history.
   - Commit small and often, messages starting "Import v2:". After each milestone: git push -u origin import-v2
3. Safety. Mandatory:
   - Only the existing-file edits listed in spec §10. Everything else in new files. Additive migrations only (spec §0.3).
   - Shopify products are always drafts. Never set a product Active or publish it.
   - Pricing stays in code. Never let a model output a price.
   - Never call Grok Bot from the app. Never print, log or commit secrets. No new runtime npm dependencies.
   - Install Playwright for screenshots with --no-save only.
4. Build milestones M0 to M9 from spec §13, in order. For each milestone:
   - Implement it.
   - Run npm test. Everything green, including all existing tests.
   - Take the screenshots from spec §11 at 390x844 AND 1440x900 and look at them yourself. Fix anything off-style: no blue borders, no hover links, no bottom tab bar, no horizontal scroll at 390px.
   - Update docs/IMPORT_V2_PROGRESS.md.
   - Commit, then push the import-v2 branch.
5. Work in mock mode (IMPORT_V2_MOCK=1 and MOAR_MODEL_MOCK=1) with fixtures you create. You do NOT need API keys. Do not ask me for keys.
6. I am not technical. Don't ask me technical questions. Make a sensible decision, write it under "Decisions for Tony" in docs/IMPORT_V2_PROGRESS.md, and continue.
7. If a session stops or runs out of usage, resume from docs/IMPORT_V2_PROGRESS.md.
8. When everything is finished:
   - Confirm npm test and npm run build pass and git status is clean.
   - Run git push -u origin import-v2
   - Show me the output of: git log --oneline origin/main..import-v2
   - End with exactly this line: DONE: import-v2 branch pushed
9. If the push fails, run: git bundle create import-v2.bundle origin/main..import-v2
   Then tell me the full path of import-v2.bundle.
```

## If Claude Code stops halfway

Open Claude Code again in the same folder and paste:

```text
Continue the Import v2 build. Read docs/IMPORT_V2_PROGRESS.md and docs/IMPORT_V2_SPEC.md, make sure you are on the "import-v2" branch (git switch import-v2), and carry on from the next unfinished milestone with the same rules.
```
