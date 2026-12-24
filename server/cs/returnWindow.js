// v5: the return window, from the delivery date. 30 days (store setting) after delivery,
// returns close. When Shopify can't follow the carrier (YunExpress, 4PX…) there is no
// delivery date, so it is estimated from the ship date + typical transit and marked as such.
const DAY = 86400000;
export const TRANSIT_ESTIMATE_DAYS = 14;

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

// -> { status: 'open'|'closed'|'not_delivered'|'unknown', window_days, delivered_on, estimated, closes_on, days_left, days_over }
export function returnWindow(facts, store, now = Date.now()) {
  const windowDays = Number(store?.return_window_days ?? 30) || 30;
  if (!facts?.found) return { status: 'unknown', window_days: windowDays };
  let deliveredMs = Date.parse(facts.delivered_at || '');
  let estimated = false;
  if (!Number.isFinite(deliveredMs)) {
    const shipped = Date.parse(facts.tracking?.shipped_at || '');
    if (!Number.isFinite(shipped)) return { status: 'not_delivered', window_days: windowDays };
    deliveredMs = shipped + TRANSIT_ESTIMATE_DAYS * DAY;
    estimated = true;
    if (deliveredMs > now) return { status: 'not_delivered', window_days: windowDays, estimated: true, delivered_on: dayOf(deliveredMs) };
  }
  const closesMs = deliveredMs + windowDays * DAY;
  const left = Math.ceil((closesMs - now) / DAY);
  return {
    status: left >= 0 ? 'open' : 'closed',
    window_days: windowDays,
    delivered_on: dayOf(deliveredMs),
    estimated,
    closes_on: dayOf(closesMs),
    days_left: Math.max(0, left),
    days_over: left < 0 ? -left : 0,
  };
}

// Plain line for the desk and the model.
export function returnWindowText(win) {
  if (!win || win.status === 'unknown') return '';
  if (win.status === 'not_delivered') return 'Not delivered yet: the return window starts on delivery.';
  const when = win.estimated ? `about ${win.delivered_on} (estimated from the ship date)` : win.delivered_on;
  if (win.status === 'open') return `Return window open: delivered ${when}, ${win.days_left} day${win.days_left === 1 ? '' : 's'} left (closes ${win.closes_on}).`;
  return `Return window closed: delivered ${when}, ${win.window_days} days passed ${win.days_over} day${win.days_over === 1 ? '' : 's'} ago. No returns.`;
}
