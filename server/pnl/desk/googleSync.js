// R107: the two Google reads the PNL desk adds. Both are single GAQL queries
// per store and run only inside the existing sync (Refresh / daily) or on the
// desk's own Refresh — never on page load.
//   1. Hourly spend → days on another clock than the Ads account's own. Reports use one
//      clock (server/lib/reportingDay.js) and the Ads accounts keep the same zone, so this
//      fills: the store's own day for "Store time" (pnl_ads_shopday), and the reporting
//      day (ads_clock_daily) for an Ads account in a different zone than the reports.
//      Skipped when the zones share offsets.
//   2. change_event → budget / tROAS / status changes into the change log.
import crypto from 'node:crypto';
import { searchGaql } from '../../ads/composio.js';
import { getAccount } from '../../ads/sync.js';
import { dayInZone } from '../../ads/shopify.js';
import { dayOf, getReportingTz } from '../../lib/reportingDay.js';
import { getStoreConfig } from '../config.js';
import { addDays } from './grid.js';

const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] != null) return o[k]; return undefined; };

function offsetMin(tz, ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - ms) / 60000;
}

/** UTC ms of a wall-clock time in `tz` (DST-safe). */
export function zonedToUtc(date, tz, seconds = 0) {
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d) + seconds * 1000;
  let ms = guess - offsetMin(tz, guess) * 60000;
  const again = guess - offsetMin(tz, ms) * 60000;
  if (again !== ms) ms = again;
  return ms;
}

/** True when the shop and Ads zones differ at any point of the year. */
export function zonesDiffer(shopTz, adsTz, nowMs = Date.now()) {
  if (!shopTz || !adsTz || shopTz === adsTz) return false;
  for (let i = 0; i < 12; i++) {
    const ms = nowMs - i * 30 * 86400000;
    try { if (offsetMin(shopTz, ms) !== offsetMin(adsTz, ms)) return true; } catch { return false; }
  }
  return false;
}

/** Pure: hourly rows (Ads day + hour) → Map(day in shopTz → {spend_ads, clicks}). */
export function rebucketHourly(rows, adsTz, shopTz) {
  const out = new Map();
  for (const row of rows || []) {
    const seg = row.segments || {};
    const met = row.metrics || {};
    const date = String(pick(seg, 'date') ?? row.segments_date ?? '');
    const hour = Number(pick(seg, 'hour') ?? row.segments_hour ?? 0);
    if (!date) continue;
    const ms = zonedToUtc(date, adsTz, hour * 3600 + 1800);
    const day = dayInZone(new Date(ms).toISOString(), shopTz);
    const cur = out.get(day) || { spend_ads: 0, clicks: 0 };
    cur.spend_ads += (Number(pick(met, 'costMicros', 'cost_micros')) || 0) / 1e6;
    cur.clicks += Number(pick(met, 'clicks')) || 0;
    out.set(day, cur);
  }
  for (const [d, v] of out) out.set(d, { spend_ads: Math.round(v.spend_ads * 100) / 100, clicks: v.clicks });
  return out;
}

/**
 * Refresh Google spend on every clock that differs from the Ads account's: the store's own
 * days and the reporting days, for the dates [from, to]. One GAQL query for both.
 * A range that ends on the reporting today also covers the store's today.
 * Returns { status, rows, queries }.
 */
export async function refreshAdsShopDays(db, slug, from, to, opts = {}) {
  const account = opts.account ?? getAccount(db, slug);
  if (!account?.customer_id || !account.enabled) return { status: 'skipped', reason: 'no_account', queries: 0 };
  const cfg = getStoreConfig(slug, db);
  const shopTz = cfg.timezone || 'UTC';
  const adsTz = account.ads_time_zone || shopTz;
  const reportTz = getReportingTz(db);
  const wantShop = opts.force || zonesDiffer(shopTz, adsTz);
  const wantReport = Boolean(account.ads_time_zone) && zonesDiffer(reportTz, adsTz);
  if (!wantShop && !wantReport) return { status: 'skipped', reason: 'same_offsets', queries: 0 };
  const impl = opts.searchGaqlImpl || searchGaql;
  const q = 'SELECT segments.date, segments.hour, metrics.cost_micros, metrics.clicks FROM customer '
    + `WHERE segments.date BETWEEN '${addDays(from, -1)}' AND '${addDays(to, 1)}'`;
  const rows = await impl(q, account, opts.fetchImpl || fetch);
  const now = new Date().toISOString();
  const at = opts.nowIso || now;
  const reportToday = dayOf(at, reportTz);
  const cur = String(account.ads_currency || 'CAD');
  const save = (tz, run) => {
    const byDay = rebucketHourly(rows, adsTz, tz);
    const today = dayOf(at, tz);
    const end = to >= reportToday || to > today ? today : to;
    let n = 0;
    for (let d = from; d <= end; d = addDays(d, 1)) {
      const v = byDay.get(d) || { spend_ads: 0, clicks: 0 };
      run(d, v);
      n += 1;
    }
    return n;
  };
  let n = 0;
  if (wantShop) {
    const up = db.prepare(`INSERT OR REPLACE INTO pnl_ads_shopday (store_slug, channel, date, spend_ads, clicks, ads_currency, complete, synced_at)
      VALUES (?, 'google', ?, ?, ?, ?, 1, ?)`);
    n = save(shopTz, (d, v) => up.run(slug, d, v.spend_ads, v.clicks, cur, now));
  }
  if (wantReport) {
    const up = db.prepare(`INSERT OR REPLACE INTO ads_clock_daily (store_slug, channel, tz, date, spend_ads, clicks, ads_currency, synced_at)
      VALUES (?, 'google', ?, ?, ?, ?, ?, ?)`);
    const m = save(reportTz, (d, v) => up.run(slug, reportTz, d, v.spend_ads, v.clicks, cur, now));
    n = Math.max(n, m);
  }
  return { status: 'ok', rows: n, queries: 1 };
}

function campaignNames(db, slug) {
  const m = new Map();
  try {
    for (const r of db.prepare("SELECT entity_id, name FROM metrics_google_entities_daily WHERE store_slug = ? AND level = 'campaign' AND name != '' GROUP BY entity_id").all(slug)) m.set(String(r.entity_id), r.name);
  } catch { /* none */ }
  return m;
}

/** Pure: one change_event row → change-log entry (or null when it is noise). */
export function parseChangeEvent(row, { names = new Map(), adsTz = 'UTC', shopTz = 'UTC' } = {}) {
  const ev = row.changeEvent || row.change_event || {};
  const when = String(pick(ev, 'changeDateTime', 'change_date_time') || '');
  if (!when) return null;
  const type = String(pick(ev, 'changeResourceType', 'change_resource_type') || '');
  const fields = String(pick(ev, 'changedFields', 'changed_fields') || '');
  const oldR = pick(ev, 'oldResource', 'old_resource') || {};
  const newR = pick(ev, 'newResource', 'new_resource') || {};
  const campRes = String(pick(ev, 'campaign') || '');
  const campId = campRes.split('/').pop();
  const campaign = names.get(campId) || (campId ? `#${campId}` : '');
  const [d, t = '00:00:00'] = when.split(' ');
  const [hh, mm, ss] = t.split(':').map((x) => Number.parseFloat(x) || 0);
  const ms = zonedToUtc(d, adsTz, (hh * 60 + mm) * 60 + Math.floor(ss));
  const date = dayInZone(new Date(ms).toISOString(), shopTz);
  const user = String(pick(ev, 'userEmail', 'user_email') || '');
  const base = { date, campaign, changed_at: new Date(ms).toISOString(), author: user ? user.split('@')[0] : 'google', channel: 'google', source: 'google' };
  const extId = crypto.createHash('sha1').update(`${when}|${type}|${campRes}|${fields}|${JSON.stringify(newR)}`).digest('hex').slice(0, 20);
  if (/BUDGET/.test(type)) {
    const o = oldR.campaignBudget || oldR.campaign_budget || {};
    const n = newR.campaignBudget || newR.campaign_budget || {};
    const a = Number(pick(o, 'amountMicros', 'amount_micros'));
    const b = Number(pick(n, 'amountMicros', 'amount_micros'));
    if (!Number.isFinite(b) || a === b) return null;
    return { ...base, kind: 'budget', from_value: Number.isFinite(a) ? a / 1e6 : null, to_value: b / 1e6, note: '', ext_id: extId };
  }
  if (type === 'CAMPAIGN') {
    const o = oldR.campaign || {};
    const n = newR.campaign || {};
    if (/status/.test(fields) && n.status && o.status !== n.status) {
      return { ...base, kind: n.status === 'PAUSED' ? 'pause' : n.status === 'ENABLED' ? 'enable' : 'note', note: String(n.status), ext_id: extId };
    }
    const tr = (x) => Number(pick(x.maximizeConversionValue || {}, 'targetRoas') ?? pick(x.targetRoas || {}, 'targetRoas'));
    if (/target_?roas|targetRoas/i.test(fields) && Number.isFinite(tr(n))) {
      return { ...base, kind: 'troas', from_value: Number.isFinite(tr(o)) ? tr(o) : null, to_value: tr(n), note: '', ext_id: extId };
    }
    if (fields) return { ...base, kind: 'note', note: `edit: ${fields.split(',').slice(0, 3).join(', ')}`.slice(0, 120), ext_id: extId };
  }
  return null;
}

/** Sync Google change_event (≤ 30 days back) into pnl_change_log. One GAQL query. */
export async function syncGoogleChanges(db, slug, from, to, opts = {}) {
  const account = opts.account ?? getAccount(db, slug);
  if (!account?.customer_id || !account.enabled) return { status: 'skipped', reason: 'no_account', queries: 0 };
  const cfg = getStoreConfig(slug, db);
  const adsTz = account.ads_time_zone || cfg.timezone || 'UTC';
  const impl = opts.searchGaqlImpl || searchGaql;
  const q = 'SELECT change_event.change_date_time, change_event.change_resource_type, change_event.changed_fields, '
    + 'change_event.old_resource, change_event.new_resource, change_event.campaign, change_event.user_email '
    + `FROM change_event WHERE change_event.change_date_time >= '${addDays(from, -1)} 00:00:00' `
    + `AND change_event.change_date_time <= '${addDays(to, 1)} 23:59:59' `
    + "AND change_event.change_resource_type IN ('CAMPAIGN_BUDGET', 'CAMPAIGN') "
    + 'ORDER BY change_event.change_date_time DESC LIMIT 500';
  const rows = await impl(q, account, opts.fetchImpl || fetch);
  const names = campaignNames(db, slug);
  const now = new Date().toISOString();
  const ins = db.prepare(`INSERT OR IGNORE INTO pnl_change_log (store_slug, date, channel, kind, campaign, from_value, to_value, note, author, source, ext_id, changed_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  let added = 0;
  for (const row of rows || []) {
    const e = parseChangeEvent(row, { names, adsTz, shopTz: getReportingTz(db) });
    if (!e || e.date < from || e.date > to) continue;
    const info = ins.run(slug, e.date, e.channel, e.kind, e.campaign, e.from_value ?? null, e.to_value ?? null, e.note, e.author, e.source, e.ext_id, e.changed_at, now);
    added += Number(info.changes || 0);
  }
  return { status: 'ok', added, seen: (rows || []).length, queries: 1 };
}
