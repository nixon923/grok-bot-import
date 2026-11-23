# S15 — Gap review vs Product-Import-Employee-v2 (read-only)

Compared against the legacy desk [Product-Import-Employee-v2](https://github.com/nixon923/Product-Import-Employee-v2) (employee import flow). This S15 pass fixed only cheap, safe items in grok-bot-import; the rest stay documented for later.

## Addressed in S15 (this branch)

| Area | Change |
| --- | --- |
| Duplicate / reimport | Fresh `intake_jobs` row per import; `import_registry` keeps store + url_key + Shopify id after push; plugin `import-check` per store |
| Post-push lifecycle | Successful verify deletes job + local pipeline/generated media; no `done` lane on active lists |
| SEO / listing prompts | v2 pipeline uses desk `copy_prompts` via `loadCopyPromptsForV2`; S12/S14 blocks appended to customized rows (migration + runtime) |
| GMC length | Sentence-aware trim ≤750 chars server-side |
| Variant thumbs | Generated `/m/` URLs accepted in `set_variant_image`; auto-thumb all `_cleanedColours` |
| Grouped variant pricing | Shopify push reads `variant_pricing.groups` prices/costs by `sku_id` |
| Imports default filter | API/UI default lane = **All** |
| Imports banner | Transient `fetch` failures no longer surface the red “desk API is not reachable” banner |

## Still missing vs v2 employee desk (no change this pass)

| Safeguard | Legacy v2 (typical) | grok-bot-import today |
| --- | --- | --- |
| Global duplicate guard | Strong offer/url dedup across channels | Per-store `url_key` + registry; no cross-store dedup |
| Rate limits | Throttled supplier + model calls | Kie/Gemini pools only; no per-offer throttle |
| Push retries | Queued retry with backoff | Manual retry + Shopify queue; no exponential backoff on GQL |
| Pre-push validation checklist | Hard gates before Shopify | Confidence/lane + verify; no explicit checklist UI |
| Per-country rule packs | Separate UK/US copy/pricing tables | `store_rules` + markets; not full rule packs |
| Audit trail | Long-lived job history | Registry stub only after push; no full audit log |
| Compare-at / COGS batch QA | Spreadsheet-style review | Per-product Review panel only |
| Plugin offline queue | Local queue when API down | Hub mode fails closed |
| Image CDN lifecycle | Often retained for re-edit | Deleted after successful push by design |
| Employee permissions | Role-based actions | Single admin password |

## Cheap follow-ups (not done here)

1. Plugin `import-check` response: list all stores that already have registry rows for an offer (multi-store badge).
2. Block reimport while `lane=pushing` with a clear API error instead of `deduped: true`.
3. Log `import_registry` hits to analytics for “reimport rate”.