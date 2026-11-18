// Pure deterministic performance label computation. No I/O.
// Order of precedence: new -> zombie -> champion -> waster -> potential -> sleeper

export const PERF_TIERS = ['new', 'zombie', 'champion', 'waster', 'potential', 'sleeper'];
export const SEASON_VALUES = ['Evergreen', 'Summer', 'Winter'];

// Fix 5: quality rank (higher = better). 'new' is neutral (3, same as sleeper).
const QUALITY_RANKS = {
  champion: 5,
  potential: 4,
  sleeper: 3,
  new: 3, // neutral — transitioning from 'new' to anything is not sticky
  waster: 2,
  zombie: 1,
};

export function qualityRank(label) {
  return QUALITY_RANKS[label] ?? 3;
}

/**
 * Compute a performance label for one item.
 *
 * @param {object} stats  { impr, clicks, cost, conv, value, roas? }
 *   cost and value must be in the same currency units (not micros).
 *   roas is accepted pre-computed; if absent, derived from value/cost.
 * @param {object} params { target_roas, breakeven_roas, aov, new_days, new_impr, zombie_days }
 * @param {string} firstSeenAt  ISO date string (variant created_at)
 * @returns {string}  one of PERF_TIERS
 */
export function computePerfLabel(stats, params, firstSeenAt) {
  const { target_roas, breakeven_roas, aov, new_days, new_impr, zombie_days } = params;
  const ageDays = (Date.now() - new Date(firstSeenAt).getTime()) / 86400000;

  const impr = Number(stats?.impr) || 0;
  const conv = Number(stats?.conv) || 0;
  const cost = Number(stats?.cost) || 0;
  const value = Number(stats?.value) || 0;
  const roas = stats?.roas != null ? Number(stats.roas) : (cost > 0 ? value / cost : 0);

  // new: (age < new_days OR impr < new_impr) AND age < zombie_days
  if (ageDays < zombie_days && (ageDays < new_days || impr < new_impr)) return 'new';

  // zombie: age >= zombie_days AND impr < new_impr
  if (ageDays >= zombie_days && impr < new_impr) return 'zombie';

  const targetCpa = Number(aov) / Number(target_roas);

  // champion: 2+ conversions AND roas >= target
  if (conv >= 2 && roas >= target_roas) return 'champion';

  // waster: cost >= 1.5x target CPA AND roas below breakeven
  if (cost >= 1.5 * targetCpa && roas < breakeven_roas) return 'waster';

  // potential: 0.5+ conversions OR roas >= breakeven
  if (conv >= 0.5 || roas >= breakeven_roas) return 'potential';

  return 'sleeper';
}

/**
 * Aggregate stats across multiple variant entries for a parent-level computation.
 * age = oldest variant's firstSeenAt.
 *
 * @param {Array<{ stats: object, firstSeenAt: string }>} variants
 * @returns {{ stats: object, firstSeenAt: string }}
 */
export function aggregateVariantStats(variants) {
  if (!variants.length) {
    return {
      stats: { impr: 0, clicks: 0, cost: 0, conv: 0, value: 0, roas: 0 },
      firstSeenAt: new Date().toISOString(),
    };
  }
  let impr = 0, clicks = 0, cost = 0, conv = 0, value = 0;
  let oldestMs = Infinity;
  for (const v of variants) {
    impr += Number(v.stats?.impr) || 0;
    clicks += Number(v.stats?.clicks) || 0;
    cost += Number(v.stats?.cost) || 0;
    conv += Number(v.stats?.conv) || 0;
    value += Number(v.stats?.value) || 0;
    const ms = new Date(v.firstSeenAt).getTime();
    if (ms < oldestMs) oldestMs = ms;
  }
  const roas = cost > 0 ? value / cost : 0;
  return {
    stats: { impr, clicks, cost, conv, value, roas },
    firstSeenAt: new Date(oldestMs === Infinity ? Date.now() : oldestMs).toISOString(),
  };
}

/**
 * Apply sticky downgrade logic.
 * Upgrades happen immediately. Downgrades stick for sticky_days consecutive days.
 *
 * @param {string} currentLabel existing label (or '')
 * @param {string} newLabel      newly computed label
 * @param {string|null} downgradeStartedAt  ISO string when this downgrade streak began
 * @param {number} sticky_days
 * @param {string} [now]  ISO string (defaults to now)
 * @returns {{ label: string, downgradeStartedAt: string|null }}
 */
export function applySticky(currentLabel, newLabel, downgradeStartedAt, sticky_days, now = new Date().toISOString()) {
  if (!currentLabel || currentLabel === newLabel) {
    return { label: newLabel, downgradeStartedAt: null };
  }

  // Fix 5: 'new' transitioning to anything is not sticky (neutral label)
  if (currentLabel === 'new') {
    return { label: newLabel, downgradeStartedAt: null };
  }

  const currentQ = qualityRank(currentLabel);
  const newQ = qualityRank(newLabel);

  // Unknown labels: apply immediately
  if (!(currentLabel in QUALITY_RANKS) || !(newLabel in QUALITY_RANKS)) {
    return { label: newLabel, downgradeStartedAt: null };
  }

  // Upgrade (higher quality rank): apply immediately
  if (newQ > currentQ) {
    return { label: newLabel, downgradeStartedAt: null };
  }

  // Same rank: apply immediately (no stickiness needed)
  if (newQ === currentQ) {
    return { label: newLabel, downgradeStartedAt: null };
  }

  // Downgrade (lower quality rank): sticky
  const started = downgradeStartedAt || now;
  const daysSince = (new Date(now).getTime() - new Date(started).getTime()) / 86400000;

  if (daysSince >= sticky_days) {
    return { label: newLabel, downgradeStartedAt: null };
  }

  return { label: currentLabel, downgradeStartedAt: started };
}

/**
 * Decide if a variant should inherit its parent's performance label.
 * Inheritance applies when the variant is new/zombie AND the parent has real data.
 *
 * @param {string} variantLabel  computed label for the variant
 * @param {string} parentLabel   computed label for the parent
 * @returns {boolean}
 */
export function shouldInherit(variantLabel, parentLabel) {
  if (variantLabel !== 'new' && variantLabel !== 'zombie') return false;
  if (!parentLabel || parentLabel === 'new' || parentLabel === 'zombie') return false;
  return true;
}

/**
 * Determine the effective season for a variant.
 * Returns season_override if set, otherwise the parent's season.
 *
 * @param {string|null} seasonOverride
 * @param {string} parentSeason
 * @returns {string}
 */
export function effectiveSeason(seasonOverride, parentSeason) {
  return seasonOverride ?? parentSeason ?? 'Evergreen';
}
