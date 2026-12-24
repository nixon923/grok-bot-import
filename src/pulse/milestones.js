// Pure milestone logic for the Pulse board (unit-tested in test/pulse.test.js).

/** Revenue milestones: 1-2-5 steps (100, 200, 500, 1k, 2k, 5k, …) up to `max`. */
export function revenueSteps(max = 1e8) {
  const out = [];
  for (let base = 100; base <= max; base *= 10) for (const m of [1, 2.5, 5]) if (base * m <= max) out.push(base * m);
  return out;
}

export const ORDER_STEPS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

/**
 * Milestones crossed going from `before` to `after`, not yet in `fired`.
 * Returns [{ key, kind, value }]; keys look like "rev:5000" / "orders:100".
 */
export function crossed({ revBefore, revAfter, ordersBefore, ordersAfter, fired = [] }) {
  const done = new Set(fired);
  const out = [];
  for (const v of revenueSteps()) {
    if (revBefore < v && revAfter >= v && !done.has(`rev:${v}`)) out.push({ key: `rev:${v}`, kind: 'revenue', value: v });
  }
  for (const v of ORDER_STEPS) {
    if (ordersBefore < v && ordersAfter >= v && !done.has(`orders:${v}`)) out.push({ key: `orders:${v}`, kind: 'orders', value: v });
  }
  return out;
}

/** Ids in `next` that were not in `prev` (new orders), oldest first. */
export function newOrders(prevIds, next) {
  const seen = new Set(prevIds);
  return next.filter((o) => !seen.has(o.id)).reverse();
}
