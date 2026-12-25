// R108: Composio call meter. The free plan allows about 10,000 calls a month, so every
// Composio request (MCP or REST, any feature) is counted here, per month and source.
// The meter never throws and never blocks a call. Budget: COMPOSIO_MONTHLY_BUDGET (default 10000).

let meterDb = null;

export function setComposioMeterDb(db) {
  meterDb = db || null;
}

export function composioBudget() {
  const n = Number(process.env.COMPOSIO_MONTHLY_BUDGET);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 10000;
}

export function monthKey(date = new Date()) {
  return date.toISOString().slice(0, 7);
}

// Source = the tool slug family, e.g. GOOGLEADS_UPLOAD_CLICK_CONVERSIONS → tracking_upload.
export function sourceForSlug(slug = '') {
  const s = String(slug || '').toUpperCase();
  if (s === 'GOOGLEADS_UPLOAD_CLICK_CONVERSIONS') return 'tracking_upload';
  if (s === 'GOOGLEADS_UPLOAD_CONVERSION_ADJUSTMENTS') return 'tracking_refunds';
  if (s.startsWith('GOOGLEADS_MUTATE')) return 'tracking_setup';
  if (s.startsWith('GOOGLEADS')) return 'google_ads_reports';
  if (s === 'COMPOSIO_PROXY_EXECUTE') return 'meta_ads'; // R113: the only proxied app
  if (s.startsWith('GOOGLE_MERCHANT')) return 'merchant_center';
  if (s.startsWith('COMPOSIO_REMOTE') || s.includes('WORKBENCH')) return 'workbench';
  if (s.startsWith('COMPOSIO_SEARCH')) return 'search';
  return s ? s.toLowerCase().slice(0, 40) : 'other';
}

export function countComposioCall(source = 'other', n = 1, db = meterDb) {
  if (!db) return;
  try {
    db.prepare(
      `INSERT INTO composio_call_log (month, source, calls, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(month, source) DO UPDATE SET calls = calls + excluded.calls, updated_at = excluded.updated_at`,
    ).run(monthKey(), String(source || 'other'), n, new Date().toISOString());
  } catch { /* table missing (tests without schema): ignore */ }
}

// { month, budget, used, left, pct, projected, by_source: { source: calls } }
export function composioUsage(db = meterDb, now = new Date()) {
  const month = monthKey(now);
  let rows = [];
  try {
    rows = db ? db.prepare('SELECT source, calls FROM composio_call_log WHERE month = ? ORDER BY calls DESC').all(month) : [];
  } catch { rows = []; }
  const bySource = Object.fromEntries(rows.map((r) => [r.source, r.calls]));
  const used = rows.reduce((a, r) => a + Number(r.calls || 0), 0);
  const budget = composioBudget();
  const day = now.getUTCDate();
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const projected = day > 0 ? Math.round((used / day) * daysInMonth) : used;
  return {
    month,
    budget,
    used,
    left: Math.max(0, budget - used),
    pct: budget ? Math.round((used / budget) * 1000) / 10 : 0,
    projected,
    by_source: bySource,
  };
}

// True when this month's calls are at or past `share` of the budget (default 90%).
export function composioNearBudget(db = meterDb, share = 0.9) {
  const u = composioUsage(db);
  return u.used >= u.budget * share;
}
