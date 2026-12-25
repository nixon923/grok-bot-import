// Command Center ROAS rule book: one budget move per store (code only, no AI).
// Read-only advice. It never changes a budget.
//
//   Scale hard    +50% to +100%/day   3d ≥ 3.3 and 7d ≥ 2.5
//   Scale steady  +20% to +30%        3d 2.5–3.2 and 7d ≥ 2.4 (every 2–3 days)
//   Hold          collect profit      3d 1.9–2.4 and 7d ≥ 2.0 (never cut profitable scale)
//   Trim          −25% to −30%        3d < 1.8 and 7d < 2.0
//   Hard cut      −50% or kill        3d < 1.5, or 7d < 1.2 after 5–7 days of testing
//
// Low-spend momentum (day spend under $150 USD): a day above 3.0 with a healthy
// CPC (≤ $0.65 USD) → double; a second day in a row above 3.0 → double again.
// Outside that, a change waits 3 days after the last budget change unless the
// momentum is an outlier (day ROAS ≥ 4 with 3d ≥ 3.3).

// Campaigns averaging under this per day (USD, 7 days) get too few clicks for the
// ROAS bands to mean anything (a $3–5/day booster): they are labelled, never moved.
export const BOOSTER_DAILY_USD = 10;

export const RULES = Object.freeze({
  lowSpendUsd: 150,
  momentumRoas: 3,
  healthyCpcUsd: 0.65,
  waitDays: 3,
  testDays: 5,
  outlierDay: 4,
});

export const MOVES = Object.freeze({
  double: { label: 'Double', change: '+100%', tone: 'pos', rank: 1 },
  scale_hard: { label: 'Scale hard', change: '+50–100%', tone: 'pos', rank: 2 },
  scale_steady: { label: 'Scale', change: '+20–30%', tone: 'pos', rank: 3 },
  hold: { label: 'Hold', change: '0%', tone: 'neutral', rank: 5 },
  wait: { label: 'Wait', change: '0%', tone: 'neutral', rank: 6 },
  trim: { label: 'Trim', change: '−25–30%', tone: 'warn', rank: 4 },
  hard_cut: { label: 'Cut', change: '−50% / kill', tone: 'neg', rank: 0 },
  no_data: { label: 'No data', change: '', tone: 'muted', rank: 7 },
  booster: { label: 'Booster', change: '', tone: 'muted', rank: 8 },
});

const fx = (v) => (v == null ? '—' : Number(v).toFixed(2));
const ok = (v) => v != null && Number.isFinite(Number(v));

function move(id, reason, extra = {}) {
  return { id, ...MOVES[id], reason, ...extra };
}

/** The five ROAS bands, in priority order. */
export function bandMove(d3, d7, testingDays = 0) {
  if (!ok(d3) || !ok(d7)) return move('no_data', 'Need 3d and 7d ROAS');
  if (d3 < 1.5) return move('hard_cut', `3d ${fx(d3)} < 1.5 (below break-even)`);
  if (d7 < 1.2 && testingDays >= RULES.testDays) return move('hard_cut', `7d ${fx(d7)} < 1.2 after ${testingDays} days`);
  if (d3 < 1.8 && d7 < 2.0) return move('trim', `3d ${fx(d3)} < 1.8 and 7d ${fx(d7)} < 2.0`);
  if (d3 >= 3.3 && d7 >= 2.5) return move('scale_hard', `3d ${fx(d3)} ≥ 3.3 and 7d ${fx(d7)} ≥ 2.5`);
  if (d3 >= 2.5 && d7 >= 2.4) return move('scale_steady', `3d ${fx(d3)} ≥ 2.5 and 7d ${fx(d7)} ≥ 2.4`);
  if (d3 >= 1.9 && d7 >= 2.0) return move('hold', `3d ${fx(d3)}, 7d ${fx(d7)}: profitable, collect profit`);
  return move('hold', `3d ${fx(d3)}, 7d ${fx(d7)}: between bands, watch`);
}

/**
 * input: { d1, d3, d7, prevD1, spendD1Usd, cpcUsd, prevCpcUsd, testingDays, daysSinceChange }
 * ROAS values are Server ROAS (server-tracked value ÷ Google spend), never Google-reported ROAS.
 */
export function budgetMove(input = {}) {
  const { d1, d3, d7, prevD1, spendD1Usd, cpcUsd, prevCpcUsd, testingDays = 0, daysSinceChange = null } = input;
  if (!(spendD1Usd > 0) && !ok(d3)) return move('no_data', 'No Google spend');

  const low = spendD1Usd > 0 && spendD1Usd < RULES.lowSpendUsd;
  const cpcOk = (v) => ok(v) && v > 0 && v <= RULES.healthyCpcUsd;
  if (low && ok(d1) && d1 > RULES.momentumRoas && cpcOk(cpcUsd)) {
    const again = ok(prevD1) && prevD1 > RULES.momentumRoas && cpcOk(prevCpcUsd);
    return move('double', `${again ? '2nd day' : 'Day'} ${fx(d1)} > 3 at low spend, CPC $${Number(cpcUsd).toFixed(2)}`, { step: again ? 2 : 1, momentum: true });
  }

  const band = bandMove(d3, d7, testingDays);
  const changes = ['scale_hard', 'scale_steady', 'trim'];
  const outlier = ok(d1) && d1 >= RULES.outlierDay && ok(d3) && d3 >= 3.3;
  if (changes.includes(band.id) && daysSinceChange != null && daysSinceChange < RULES.waitDays && !outlier) {
    const left = RULES.waitDays - daysSinceChange;
    return move('wait', `Changed ${daysSinceChange === 0 ? 'today' : `${daysSinceChange}d ago`}; ${MOVES[band.id].label.toLowerCase()} in ${left}d`, { next: band.id });
  }
  return band;
}
