# Avoiding Double-Count with Google's Own Tag

"Purchase (Server)" (id `7924482888`) stays **secondary** (`primary_for_goal=false`) next to the primary "Google Shopping App Purchase (1)".

Two primary purchase actions for one goal double-count. Do **not** make both primary at the same time.

## When to switch

1. Run both in parallel for at least 7 days
2. Compare matched order numbers: our server conversions vs Google's app tag
3. When coverage is confirmed (within ~15%), in one sitting:
   - Set "Purchase (Server)" → primary
   - Set "Google Shopping App Purchase (1)" → secondary
4. Never delete either action

## Timing note

Google shows server conversions after ~3–24 hours and attributes them to the **click date**, not the upload date. Compare on matching click-date windows.
