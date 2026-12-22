// R97: Tracking health + attribution coverage, per store (= per market).
//
// One place that answers "how much of our revenue can we actually attribute, and if not,
// why?": share of orders with no source (direct), how orders were matched (click id, UTM,
// referrer, identity), whether the theme snippet and the pixel reached each order, consent
// losses, the Shopify capture check, Meta-reported vs server purchases, and survey recovery.

import { PAID_CHANNELS } from './attribution.js';
import { surveyReport } from './survey.js';
import { buildUploadHealth } from './health.js';

const DAY_MS = 86_400_000;
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Alert thresholds (kept here so tests and the UI agree).
export const THRESHOLDS = {
  min_orders: 10,        // no coverage alerts below this many orders
  snippet_pct: 80,       // theme snippet reached < 80% of orders → re-paste
  pixel_pct: 80,         // pixel matched < 80% of orders → re-paste / reconnect
  direct_pct: 30,        // more than 30% of orders with no source
  capture_pct: 95,       // tracker saw < 95% of Shopify orders
  meta_gap_pct: 40,      // Meta reports 40%+ more purchases than the server credits Meta
};

function parseSignals(text) {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

function isoDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Pure aggregation over attribution rows (exported for tests). */
export function summarizeOrders(rows) {
  const out = {
    orders: rows.length,
    revenue: 0,
    by_channel: {},
    by_rule: {},
    paid: { orders: 0, revenue: 0 },
    direct: { orders: 0, revenue: 0 },
    organic: { orders: 0, revenue: 0 },
    install: { measured: 0, snippet: 0, pixel: 0 },
    consent: { granted: 0, denied: 0, unanswered: 0, unknown: 0, sale_opted_out: 0 },
  };
  for (const r of rows) {
    const value = Number(r.value) || 0;
    out.revenue += value;
    const ch = r.last_paid_channel || 'direct';
    const b = out.by_channel[ch] || (out.by_channel[ch] = { orders: 0, revenue: 0 });
    b.orders++;
    b.revenue += value;
    const rule = r.rule || 'unknown';
    out.by_rule[rule] = (out.by_rule[rule] || 0) + 1;
    if (PAID_CHANNELS.has(ch)) { out.paid.orders++; out.paid.revenue += value; }
    if (ch === 'direct') { out.direct.orders++; out.direct.revenue += value; }
    if (ch === 'organic') { out.organic.orders++; out.organic.revenue += value; }

    const sig = parseSignals(r.signals_json);
    if (sig) {
      out.install.measured++;
      if (sig.snippet) out.install.snippet++;
      if (sig.pixel) out.install.pixel++;
      if (sig.consent === 'granted') out.consent.granted++;
      else if (sig.consent === 'denied') out.consent.denied++;
      else if (sig.consent === 'unanswered') out.consent.unanswered++;
      else out.consent.unknown++;
      if (sig.sale_of_data === 'opted_out') out.consent.sale_opted_out++;
    }
  }
  out.revenue = round2(out.revenue);
  for (const k of ['paid', 'direct', 'organic']) out[k].revenue = round2(out[k].revenue);
  for (const b of Object.values(out.by_channel)) {
    b.revenue = round2(b.revenue);
    b.share_pct = pct(b.orders, rows.length);
  }
  out.paid.share_pct = pct(out.paid.orders, rows.length);
  out.direct.share_pct = pct(out.direct.orders, rows.length);
  out.organic.share_pct = pct(out.organic.orders, rows.length);
  // Attributed = any known source (paid, email, organic). Unattributed = direct.
  out.attributed_pct = rows.length ? round2(100 - (out.direct.share_pct || 0)) : null;
  out.install.snippet_pct = pct(out.install.snippet, out.install.measured);
  out.install.pixel_pct = pct(out.install.pixel, out.install.measured);
  out.consent.denied_pct = pct(out.consent.denied, out.install.measured);
  out.consent.unanswered_pct = pct(out.consent.unanswered, out.install.measured);
  return out;
}

/** Pure: alert list from a diagnostics object. */
export function diagnosticsAlerts(d, { market = '' } = {}) {
  const alerts = [];
  const t = THRESHOLDS;
  const s = d.orders_summary;
  const enough = s.orders >= t.min_orders;
  const enoughMeasured = s.install.measured >= t.min_orders;
  if (enoughMeasured && s.install.snippet_pct != null && s.install.snippet_pct < t.snippet_pct) {
    alerts.push({
      level: 'error', code: 'snippet_missing',
      message: `Theme snippet reached ${s.install.snippet_pct}% of orders. Re-paste moar-click-capture and check theme.liquid renders it.`,
    });
  }
  if (enoughMeasured && s.install.pixel_pct != null && s.install.pixel_pct < t.pixel_pct) {
    alerts.push({
      level: 'error', code: 'pixel_missing',
      message: `Pixel matched ${s.install.pixel_pct}% of orders. Re-paste the pixel in Customer events and click Connect.`,
    });
  }
  if (enough && s.direct.share_pct != null && s.direct.share_pct > t.direct_pct) {
    alerts.push({
      level: 'warn', code: 'direct_high',
      message: `${s.direct.share_pct}% of orders have no source. Check UTMs on every ad and email, and turn on the survey.`,
    });
  }
  if (d.capture && d.capture.capture_pct != null && d.capture.shopify_orders >= t.min_orders && d.capture.capture_pct < t.capture_pct) {
    alerts.push({
      level: 'error', code: 'capture_low',
      message: `Tracker saw ${d.capture.capture_pct}% of Shopify orders. Check webhooks, then run Repair.`,
    });
  }
  const m = d.meta_check;
  if (m && m.reported_purchases != null && m.server_orders >= t.min_orders && m.gap_pct != null && m.gap_pct > t.meta_gap_pct) {
    alerts.push({
      level: 'warn', code: 'meta_overreport',
      message: `Meta reports ${m.reported_purchases} purchases; the server credits Meta with ${m.server_orders}. Meta counts view-through and its own window — judge Meta on server numbers.`,
    });
  }
  const eea = market === 'UK' || market === 'DE' || market === 'EU';
  if (d.uploads?.silent) {
    alerts.push({ level: 'error', code: 'nothing_sent_48h', message: d.uploads.silent.message });
  }
  if (eea && enoughMeasured && s.consent.denied_pct != null && s.consent.denied_pct > 40) {
    alerts.push({
      level: 'info', code: 'consent_loss',
      message: `${s.consent.denied_pct}% of orders declined marketing cookies (old pixel: or left the banner unanswered). Declined orders are not sent to Google or Meta (UK GDPR).`,
    });
  }
  if (!d.survey?.enabled) {
    alerts.push({ level: 'info', code: 'survey_off', message: 'Post-purchase survey is off. It recovers sources clicks cannot see (TikTok, influencers, word of mouth).' });
  }
  return alerts;
}

function captureSummary(db, slug, sinceDay, untilDay) {
  try {
    const r = db.prepare(
      `SELECT COALESCE(SUM(shopify_orders),0) AS shopify_orders, COALESCE(SUM(tracker_orders),0) AS tracker_orders,
              COALESCE(SUM(missing_from_tracker),0) AS missing, COUNT(*) AS days
       FROM tracking_recon_daily WHERE store_slug = ? AND date >= ? AND date < ?`,
    ).get(slug, sinceDay, untilDay);
    if (!r || !r.days) return null;
    return {
      days: r.days,
      shopify_orders: r.shopify_orders,
      tracker_orders: r.tracker_orders,
      missing: r.missing,
      capture_pct: pct(Math.min(r.tracker_orders, r.shopify_orders), r.shopify_orders),
    };
  } catch { return null; }
}

function metaCheck(db, slug, sinceDay, untilDay, summary) {
  const server = summary.by_channel.meta || { orders: 0, revenue: 0 };
  let rep = null;
  try {
    rep = db.prepare(
      `SELECT COUNT(reported_purchases) AS days, SUM(reported_purchases) AS purchases,
              SUM(reported_value_store) AS value_store
       FROM metrics_meta_spend_daily WHERE store_slug = ? AND date >= ? AND date < ?`,
    ).get(slug, sinceDay, untilDay);
  } catch { rep = null; }
  const has = rep && rep.days > 0;
  const reported = has ? Number(rep.purchases) || 0 : null;
  return {
    reported_purchases: reported,
    reported_value: has && rep.value_store != null ? round2(rep.value_store) : null,
    server_orders: server.orders,
    server_value: round2(server.revenue),
    gap_pct: has && server.orders ? Math.round(((reported - server.orders) / server.orders) * 1000) / 10 : null,
    note: has ? '' : 'No Meta-reported data yet. It fills on the next Meta spend sync.',
  };
}

/** Full diagnostics for one store over the last `days` days. */
export function trackingDiagnostics(db, store, { days = 7, nowMs = Date.now() } = {}) {
  const slug = store.slug;
  const d = Math.min(Math.max(Number(days) || 7, 1), 90);
  const sinceMs = nowMs - d * DAY_MS;
  const rows = db.prepare(
    `SELECT order_id, value, last_paid_channel, last_click_channel, rule, signals_json
     FROM tracking_order_attribution WHERE store_slug = ? AND order_ts >= ? AND order_ts < ?`,
  ).all(slug, sinceMs, nowMs);
  const summary = summarizeOrders(rows);
  const sinceDay = isoDay(sinceMs);
  const untilDay = isoDay(nowMs);
  let surveyEnabled = false;
  try {
    surveyEnabled = !!db.prepare('SELECT survey_enabled FROM tracking_config WHERE store_slug = ?').get(slug)?.survey_enabled;
  } catch { surveyEnabled = false; }
  const survey = { enabled: surveyEnabled, ...surveyReport(db, slug, sinceMs, nowMs) };
  delete survey.options;

  const out = {
    store: slug,
    market: store.market || '',
    days: d,
    since: sinceDay,
    orders_summary: summary,
    capture: captureSummary(db, slug, sinceDay, untilDay),
    meta_check: metaCheck(db, slug, sinceDay, untilDay, summary),
    survey,
    // Direct orders the survey could explain → attributed share including survey answers.
    attributed_with_survey_pct: summary.orders
      ? round2(Math.min(100, (summary.attributed_pct || 0) + (pct(Math.min(survey.recovered_direct || 0, summary.direct.orders), summary.orders) || 0)))
      : null,
    thresholds: THRESHOLDS,
  };
  // R100: uploaded / held (declined) / held (unanswered) / no click / rejected + the 48h alert.
  try { out.uploads = buildUploadHealth(db, slug, d, nowMs); } catch { out.uploads = null; }
  out.alerts = diagnosticsAlerts(out, { market: out.market });
  return out;
}
