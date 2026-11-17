/**
 * Import v2 — Confidence scoring and lane assignment.
 *
 * Confidence = model confidence × code penalties.
 * Lane: ≥ ready_threshold and no flags → Ready; ≥ 0.6 → Check; else or hard flag → Doubt.
 * Failed = error (not from confidence).
 */

/**
 * Code penalty definitions.
 * Each returns a negative adjustment or 0.
 */
const PENALTIES = [
  {
    code: 'weak_keyword_overlap',
    penalty: -0.1,
    check: (ctx) => ctx.keywordOverlapWeak,
  },
  {
    code: 'missing_cost',
    penalty: -0.2,
    check: (ctx) => !ctx.hasCost,
  },
  {
    code: 'no_size_chart_apparel',
    penalty: -0.15,
    check: (ctx) => ctx.isApparel && !ctx.hasSizeChart,
  },
  {
    code: 'variant_image_mismatch',
    penalty: -0.1,
    check: (ctx) => ctx.variantImageMismatch,
  },
  {
    code: 'price_outside_band',
    penalty: -0.1,
    check: (ctx) => ctx.priceOutsideBand,
  },
];

/**
 * Compute final confidence from model confidence and product context.
 * @param {number} modelConfidence — 0–1 from the copy model
 * @param {Object} context
 * @param {boolean} context.hasCost
 * @param {boolean} context.hasSizeChart
 * @param {boolean} context.isApparel — shoes or clothing
 * @param {boolean} context.keywordOverlapWeak — copyRank says keywords are weak
 * @param {boolean} context.variantImageMismatch — a variant has no image
 * @param {boolean} context.priceOutsideBand — price is outside store's normal range
 * @returns {{ confidence: number, penalties: { code: string, amount: number }[] }}
 */
export function computeConfidence(modelConfidence, context = {}) {
  const base = Math.max(0, Math.min(1, Number(modelConfidence) || 0));
  const applied = [];

  for (const def of PENALTIES) {
    if (def.check(context)) {
      applied.push({ code: def.code, amount: def.penalty });
    }
  }

  const total = applied.reduce((sum, p) => sum + p.amount, 0);
  const final = Math.max(0, Math.min(1, base + total));

  return { confidence: Math.round(final * 100) / 100, penalties: applied };
}

/**
 * Assign a lane based on confidence and flags.
 * @param {number} confidence — final confidence (after penalties)
 * @param {Object[]} flags — from image pipeline or other checks
 * @param {number} readyThreshold — from store_rules (default 0.85)
 * @returns {'ready'|'check'|'doubt'}
 */
export function assignLane(confidence, flags = [], readyThreshold = 0.85) {
  const hasHardFlag = flags.some((f) => f.type === 'hard');

  if (hasHardFlag || confidence < 0.6) {
    return 'doubt';
  }
  if (confidence >= readyThreshold && !flags.length) {
    return 'ready';
  }
  return 'check';
}

/**
 * Generate doubt questions from flags (templates, not AI).
 * @param {Object[]} flags
 * @param {Object} context — { costCny, variants }
 * @returns {Object[]} — [{ kind, question, options }]
 */
export function generateDoubts(flags, context = {}) {
  const doubts = [];

  for (const flag of flags) {
    if (flag.type !== 'hard') continue;

    switch (flag.code) {
      case 'few_images':
        doubts.push({
          kind: 'few_images',
          question: 'Only a few images were kept. Continue with limited photos?',
          options: ['Yes, continue', 'Skip this product'],
        });
        break;
      case 'chinese_text':
        doubts.push({
          kind: 'chinese_text',
          question: 'Chinese text was found in the gallery images. Remove those images?',
          options: ['Remove them', 'Keep anyway'],
        });
        break;
      case 'missing_cost':
        doubts.push({
          kind: 'missing_cost',
          question: context.costCny
            ? `Cost missing. Use ¥${context.costCny} from the page?`
            : 'No supplier cost found. Enter one?',
          options: context.costCny ? ['Yes', 'Enter cost'] : ['Enter cost', 'Skip'],
        });
        break;
      case 'no_size_chart_apparel':
        doubts.push({
          kind: 'no_size_chart',
          question: 'No size chart found for this apparel item. Continue without one?',
          options: ['Yes', 'Paste a chart'],
        });
        break;
      default:
        doubts.push({
          kind: flag.code,
          question: flag.message || 'Review needed.',
          options: ['Continue', 'Skip'],
        });
    }
  }

  // Cap at 2 doubts per the spec
  return doubts.slice(0, 2);
}
