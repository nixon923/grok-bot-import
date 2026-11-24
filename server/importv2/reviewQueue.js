/**
 * Review-lane queue order for the product panel filmstrip.
 * Flagged jobs (hard first, then soft) sit ahead of clean ones; otherwise stable.
 */

export function parseJobFlags(job) {
  try {
    const flags = JSON.parse(job?.flags_json || '[]');
    return Array.isArray(flags) ? flags : [];
  } catch {
    return [];
  }
}

export function jobIsFlagged(job) {
  return parseJobFlags(job).length > 0;
}

const REVIEW_LANES = new Set(['check', 'doubt', 'ready']);

/** Same bucket the Review and In Progress lists use. Flagged review jobs are In Progress. */
export function jobTab(job) {
  const lane = String(job?.lane || '');
  if (lane === 'done') return 'done';
  if (REVIEW_LANES.has(lane) && !jobIsFlagged(job)) return 'review';
  return 'progress';
}

function flagRank(job) {
  const flags = parseJobFlags(job);
  if (flags.some((f) => f && f.type === 'hard')) return 0;
  if (flags.length) return 1;
  return 2;
}

export function queueReviewJobs(jobs) {
  const list = Array.isArray(jobs) ? jobs.slice() : [];
  return list
    .map((job, index) => ({ job, index, rank: flagRank(job) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((row) => row.job);
}

export const _test = { parseJobFlags, jobIsFlagged, flagRank, queueReviewJobs };
