// R78: Funnel maintenance — touchpoint reclassify, order campaign backfill,
// daily funnel rollup, and the 120-day raw prune. Data layer only.

import { classifyTouch, deriveAttrFields } from './attribution.js';
import { dayInZone } from '../ads/shopify.js';
import { writeSyncState } from '../metrics/entities.js';
import { getReportingTz } from '../lib/reportingDay.js';
import { getStores } from '../pnl/config.js';

const DAY_MS = 86_400_000;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const shortErr = (err) => String(err?.message || err || 'error').slice(0, 200);

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function markerDone(db, key) {
  try { return !!db.prepare('SELECT 1 FROM metrics_backfill_state WHERE key = ?').get(key); } catch { return false; }
}

function writeMarker(db, key, detail) {
  db.prepare(
    `INSERT INTO metrics_backfill_state (key, done_at, detail) VALUES (?,?,?)
     ON CONFLICT(key) DO UPDATE SET done_at=excluded.done_at, detail=excluded.detail`,
  ).run(key, new Date().toISOString(), String(detail || ''));
}

// ── B5: one-time touchpoint reclassify ──────────────────────────────────────

export async function reclassifyTouchpoints(db, { batch = 2000 } = {}) {
  const KEY = 'r78_touchpoint_channels';
  if (markerDone(db, KEY)) return { skipped: true, scanned: 0, updated: 0 };
  const select = db.prepare(
    `SELECT id, channel, click_type, click_id, utm_source, utm_medium, referrer_host
     FROM tracking_touchpoints WHERE id > ? ORDER BY id LIMIT ?`,
  );
  const update = db.prepare('UPDATE tracking_touchpoints SET channel = ? WHERE id = ?');
  let lastId = 0;
  let scanned = 0;
  let updated = 0;
  for (;;) {
    const rows = select.all(lastId, batch);
    if (!rows.length) break;
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        const ch = classifyTouch(r);
        if (ch !== r.channel) { update.run(ch, r.id); updated++; }
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    scanned += rows.length;
    lastId = rows[rows.length - 1].id;
    await tick();
  }
  writeMarker(db, KEY, JSON.stringify({ scanned, updated }));
  return { skipped: false, scanned, updated };
}

// ── C3: order campaign / ad set / ad backfill ───────────────────────────────

export async function backfillOrderAttribution(db, { slug, batch = 500, limit } = {}) {
  let processed = 0;
  let withCampaign = 0;
  const where = slug ? 'WHERE attr_v = 0 AND store_slug = ?' : 'WHERE attr_v = 0';
  const select = db.prepare(
    `SELECT store_slug, order_id, last_paid_ts, last_paid_channel, last_click_channel, last_touch_json
     FROM tracking_order_attribution ${where} ORDER BY order_ts DESC LIMIT ?`,
  );
  const findTouch = db.prepare(
    `SELECT * FROM tracking_touchpoints WHERE store_slug = ? AND ts = ?
     ORDER BY (channel = ?) DESC, id LIMIT 1`,
  );
  const update = db.prepare(
    `UPDATE tracking_order_attribution SET attr_campaign = ?, attr_adset = ?, attr_ad = ?, attr_v = 1
     WHERE store_slug = ? AND order_id = ?`,
  );
  for (;;) {
    const room = limit != null ? Math.min(batch, limit - processed) : batch;
    if (room <= 0) break;
    const rows = slug ? select.all(slug, room) : select.all(room);
    if (!rows.length) break;
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        let attr = { attr_campaign: '', attr_adset: '', attr_ad: '' };
        if (Number(r.last_paid_ts) > 0) {
          const touch = findTouch.get(r.store_slug, r.last_paid_ts, r.last_paid_channel || '');
          if (touch) attr = deriveAttrFields(touch, r.last_paid_channel);
        } else {
          let json = null;
          try { json = JSON.parse(r.last_touch_json || '{}'); } catch { json = null; }
          if (json && typeof json === 'object') attr = deriveAttrFields(json, r.last_click_channel);
        }
        update.run(attr.attr_campaign || '', attr.attr_adset || '', attr.attr_ad || '', r.store_slug, r.order_id);
        processed++;
        if (attr.attr_campaign) withCampaign++;
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    await tick();
  }
  return { processed, with_campaign: withCampaign };
}

// ── R80: first-click / last-click campaign backfill ─────────────────────────

function parseJsonObject(text) {
  try {
    const v = JSON.parse(text || '{}');
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

function hasTouchSignal(json) {
  if (!json) return false;
  const u = (json.utm && typeof json.utm === 'object') ? json.utm : {};
  return !!(json.click_id || json.referrer_host || u.source || u.medium || u.campaign || u.content || u.term || u.id);
}

export async function backfillOrderAttributionV2(db, { slug, batch = 500, limit } = {}) {
  let processed = 0;
  const where = slug ? 'WHERE attr_v2 = 0 AND store_slug = ?' : 'WHERE attr_v2 = 0';
  const select = db.prepare(
    `SELECT store_slug, order_id, path_json, last_click_channel, first_touch_json, last_touch_json
     FROM tracking_order_attribution ${where} ORDER BY order_ts DESC LIMIT ?`,
  );
  const findTouch = db.prepare(
    `SELECT * FROM tracking_touchpoints WHERE store_slug = ? AND ts = ?
     ORDER BY (channel = ?) DESC, id LIMIT 1`,
  );
  const update = db.prepare(
    `UPDATE tracking_order_attribution SET
       last_click_campaign = ?, last_click_adset = ?, last_click_ad = ?,
       first_click_channel = ?, first_click_ts = ?,
       first_click_campaign = ?, first_click_adset = ?, first_click_ad = ?, attr_v2 = 1
     WHERE store_slug = ? AND order_id = ?`,
  );
  const empty = { attr_campaign: '', attr_adset: '', attr_ad: '' };
  const resolve = (storeSlug, item) => {
    if (!item) return empty;
    const touch = findTouch.get(storeSlug, item.ts, item.channel || '');
    return touch ? deriveAttrFields(touch, item.channel) : empty;
  };
  for (;;) {
    const room = limit != null ? Math.min(batch, limit - processed) : batch;
    if (room <= 0) break;
    const rows = slug ? select.all(slug, room) : select.all(room);
    if (!rows.length) break;
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        let path = [];
        try { const p = JSON.parse(r.path_json || '[]'); if (Array.isArray(p)) path = p; } catch { /* ignore */ }
        let last; let first; let firstChannel; let firstTs = 0;
        if (path.length > 0) {
          last = resolve(r.store_slug, path[path.length - 1]);
          first = resolve(r.store_slug, path[0]);
          firstChannel = path[0].channel || 'direct';
          firstTs = Number(path[0].ts) || 0;
        } else {
          const lastJson = parseJsonObject(r.last_touch_json);
          last = lastJson ? deriveAttrFields(lastJson, r.last_click_channel) : empty;
          const firstJson = parseJsonObject(r.first_touch_json);
          if (hasTouchSignal(firstJson)) {
            const u = (firstJson.utm && typeof firstJson.utm === 'object') ? firstJson.utm : {};
            firstChannel = classifyTouch({
              click_type: firstJson.click_type, click_id: firstJson.click_id,
              utm_source: u.source, utm_medium: u.medium, referrer_host: firstJson.referrer_host,
            });
            first = deriveAttrFields(firstJson, firstChannel);
            firstTs = Number(firstJson.ts) || 0;
          } else {
            firstChannel = r.last_click_channel || 'direct';
            first = last;
          }
        }
        update.run(
          last.attr_campaign || '', last.attr_adset || '', last.attr_ad || '',
          firstChannel, firstTs,
          first.attr_campaign || '', first.attr_adset || '', first.attr_ad || '',
          r.store_slug, r.order_id,
        );
        processed++;
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    await tick();
  }
  return { processed };
}

// ── E2: daily rollup ────────────────────────────────────────────────────────

// ── R92: fill missing campaigns for click-ID / path orders ──────────────────

/**
 * Additive and idempotent. For paid (google/meta) orders whose attr_campaign is still empty,
 * look for a campaign on (a) the order's touch JSON, (b) any path touch's touchpoint row, or
 * (c) another touchpoint that carries the same click id (gclid/gbraid/wbraid). Only fills blanks.
 */
export function backfillMissingCampaigns(db, slug = null) {
  const rows = db.prepare(
    `SELECT store_slug, order_id, last_paid_channel, last_click_channel, path_json, last_touch_json,
            attr_campaign, last_click_campaign, last_paid_click_id
     FROM tracking_order_attribution
     WHERE (attr_campaign = '' OR last_click_campaign = '')
       AND (last_paid_channel IN ('google','meta') OR last_click_channel IN ('google','meta'))
       ${slug ? 'AND store_slug = ?' : ''}`,
  ).all(...(slug ? [slug] : []));
  const byTs = db.prepare('SELECT * FROM tracking_touchpoints WHERE store_slug = ? AND ts = ? ORDER BY id LIMIT 1');
  const byClick = db.prepare(
    `SELECT * FROM tracking_touchpoints WHERE store_slug = ? AND click_id = ? AND (utm_campaign != '' OR utm_id != '')
     ORDER BY ts DESC LIMIT 1`,
  );
  const update = db.prepare(
    `UPDATE tracking_order_attribution SET
       attr_campaign = CASE WHEN attr_campaign = '' AND last_paid_channel = ?9 THEN ?1 ELSE attr_campaign END,
       attr_adset = CASE WHEN attr_campaign = '' AND last_paid_channel = ?9 THEN ?2 ELSE attr_adset END,
       attr_ad = CASE WHEN attr_campaign = '' AND last_paid_channel = ?9 THEN ?3 ELSE attr_ad END,
       last_click_campaign = CASE WHEN last_click_campaign = '' AND last_click_channel = ?9 THEN ?4 ELSE last_click_campaign END,
       last_click_adset = CASE WHEN last_click_campaign = '' AND last_click_channel = ?9 THEN ?5 ELSE last_click_adset END,
       last_click_ad = CASE WHEN last_click_campaign = '' AND last_click_channel = ?9 THEN ?6 ELSE last_click_ad END
     WHERE store_slug = ?7 AND order_id = ?8`,
  );
  let updated = 0;
  for (const r of rows) {
    const channel = r.last_paid_channel === 'google' || r.last_paid_channel === 'meta' ? r.last_paid_channel : r.last_click_channel;
    const candidates = [];
    const lastJson = parseJsonObject(r.last_touch_json);
    if (lastJson) candidates.push(lastJson);
    let path = [];
    try { const p = JSON.parse(r.path_json || '[]'); if (Array.isArray(p)) path = p; } catch { /* ignore */ }
    for (const item of [...path].reverse()) {
      if (item?.channel && item.channel !== channel) continue;
      const t = byTs.get(r.store_slug, Number(item?.ts) || 0);
      if (t) candidates.push(t);
    }
    // R113: the full click ID (the saved path only keeps its last 6 characters).
    const clickId = r.last_paid_click_id || lastJson?.click_id;
    if (clickId) {
      const t = byClick.get(r.store_slug, String(clickId));
      if (t) candidates.push(t);
    }
    let attr = null;
    for (const c of candidates) {
      const a = deriveAttrFields(c, channel);
      if (a.attr_campaign) { attr = a; break; }
    }
    if (!attr) continue;
    update.run(
      attr.attr_campaign, attr.attr_adset || '', attr.attr_ad || '',
      attr.attr_campaign, attr.attr_adset || '', attr.attr_ad || '',
      r.store_slug, r.order_id, channel,
    );
    updated++;
  }
  return { scanned: rows.length, updated };
}

/** SQL: a visit's campaign = utm_campaign, else utm_id / gad_campaignid, else Google's click log. */
export const EFFECTIVE_CAMPAIGN = (t) => `COALESCE(NULLIF(${t}.utm_campaign, ''), NULLIF(${t}.utm_id, ''),
  (SELECT k.campaign_id FROM tracking_click_campaigns k WHERE k.store_slug = ${t}.store_slug AND k.click_id = ${t}.click_id AND k.status = 'found'), '')`;

export function rollupFunnelDaily(db, slug, from, to) {
  try {
    const timezone = getReportingTz(db); // visits by day, for the reports only
    const startMs = new Date(`${from}T00:00:00Z`).getTime() - DAY_MS;
    const endMs = new Date(`${to}T00:00:00Z`).getTime() + 2 * DAY_MS;
    const touches = db.prepare(
      `SELECT ts, channel, ${EFFECTIVE_CAMPAIGN('tracking_touchpoints')} utm_campaign, utm_term, utm_content FROM tracking_touchpoints
       WHERE store_slug = ? AND ts >= ? AND ts < ?`,
    ).all(slug, startMs, endMs);
    const events = db.prepare(
      `SELECT ts, event, channel, ${EFFECTIVE_CAMPAIGN('tracking_funnel_events')} utm_campaign, utm_term, utm_content, value FROM tracking_funnel_events
       WHERE store_slug = ? AND ts >= ? AND ts < ?`,
    ).all(slug, startMs, endMs);

    const buckets = new Map();
    const bucketFor = (r) => {
      const date = dayInZone(new Date(Number(r.ts)).toISOString(), timezone);
      if (date < from || date > to) return null;
      const k = [date, r.channel || '', r.utm_campaign || '', r.utm_term || '', r.utm_content || ''];
      const key = k.join('\u0001');
      let b = buckets.get(key);
      if (!b) {
        b = { date, channel: k[1], utm_campaign: k[2], utm_term: k[3], utm_content: k[4], sessions: 0, atc: 0, ic: 0, atc_value: 0, ic_value: 0 };
        buckets.set(key, b);
      }
      return b;
    };
    for (const t of touches) {
      const b = bucketFor(t);
      if (b) b.sessions++;
    }
    for (const e of events) {
      const b = bucketFor(e);
      if (!b) continue;
      if (e.event === 'atc') { b.atc++; b.atc_value += Number(e.value) || 0; }
      else if (e.event === 'ic') { b.ic++; b.ic_value += Number(e.value) || 0; }
    }

    const now = new Date().toISOString();
    const insert = db.prepare(
      `INSERT INTO tracking_funnel_daily
         (store_slug, date, channel, utm_campaign, utm_term, utm_content, sessions, atc, ic, atc_value, ic_value, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM tracking_funnel_daily WHERE store_slug = ? AND date BETWEEN ? AND ?').run(slug, from, to);
      for (const b of buckets.values()) {
        insert.run(slug, b.date, b.channel, b.utm_campaign, b.utm_term, b.utm_content,
          b.sessions, b.atc, b.ic, Math.round(b.atc_value * 100) / 100, Math.round(b.ic_value * 100) / 100, now);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    const days = new Set([...buckets.values()].map((b) => b.date)).size;
    writeSyncState(db, slug, 'funnel_rollup', { status: 'ok', detail: `${from}..${to}`, rows: buckets.size });
    return { days, rows: buckets.size };
  } catch (err) {
    writeSyncState(db, slug, 'funnel_rollup', { status: 'error', detail: shortErr(err) });
    throw err;
  }
}

/** Stores that have any raw funnel data (touchpoints or funnel events). */
export function listFunnelStores(db) {
  const slugs = new Set();
  for (const table of ['tracking_touchpoints', 'tracking_funnel_events', 'tracking_pixel_events']) {
    try {
      for (const r of db.prepare(`SELECT DISTINCT store_slug FROM ${table}`).all()) {
        if (r.store_slug) slugs.add(r.store_slug);
      }
    } catch { /* table missing */ }
  }
  return [...slugs];
}

// ── E3: 120-day prune ───────────────────────────────────────────────────────

export function pruneRawFunnel(db, { retentionDays = 120, now = Date.now(), rollupImpl = rollupFunnelDaily } = {}) {
  const cutoff = now - retentionDays * DAY_MS;
  const results = {};
  for (const slug of listFunnelStores(db)) {
    // R108: raw pixel rows past the window were never pruned (the DB only grew). Orders
    // already copied what they need onto tracking_upload_queue; click recovery looks back 90 days.
    let deletedPixel = 0;
    try {
      deletedPixel = Number(db.prepare('DELETE FROM tracking_pixel_events WHERE store_slug = ? AND received_at < ?')
        .run(slug, new Date(cutoff).toISOString()).changes || 0);
    } catch { /* table missing */ }
    if (deletedPixel) console.log(`[tracking] pruned ${deletedPixel} pixel rows older than ${retentionDays}d for ${slug}`);
    try {
      const span = db.prepare(
        `SELECT MIN(ts) AS min_ts, MAX(ts) AS max_ts FROM (
           SELECT ts FROM tracking_touchpoints WHERE store_slug = ? AND ts < ?
           UNION ALL
           SELECT ts FROM tracking_funnel_events WHERE store_slug = ? AND ts < ?
         )`,
      ).get(slug, cutoff, slug, cutoff);
      if (span?.min_ts == null) {
        results[slug] = { rolled: false, deletedTouchpoints: 0, deletedEvents: 0 };
        continue;
      }
      const timezone = getReportingTz(db);
      const from = addDays(dayInZone(new Date(Number(span.min_ts)).toISOString(), timezone), -1);
      // +1 day margin; the cutoff day itself is re-rolled so its remaining rows stay counted
      const to = addDays(dayInZone(new Date(Number(cutoff)).toISOString(), timezone), 1);
      try {
        rollupImpl(db, slug, from, to);
      } catch (err) {
        results[slug] = { rolled: false, deletedTouchpoints: 0, deletedEvents: 0, error: shortErr(err) };
        writeSyncState(db, slug, 'funnel_prune', { status: 'error', detail: `rollup failed: ${shortErr(err)}` });
        continue;
      }
      let deletedTouchpoints = 0;
      let deletedEvents = 0;
      db.exec('BEGIN');
      try {
        deletedTouchpoints = Number(db.prepare('DELETE FROM tracking_touchpoints WHERE store_slug = ? AND ts < ?').run(slug, cutoff).changes || 0);
        deletedEvents = Number(db.prepare('DELETE FROM tracking_funnel_events WHERE store_slug = ? AND ts < ?').run(slug, cutoff).changes || 0);
        db.exec('COMMIT');
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw err;
      }
      results[slug] = { rolled: true, deletedTouchpoints, deletedEvents };
      writeSyncState(db, slug, 'funnel_prune', { status: 'ok', detail: `cutoff ${new Date(cutoff).toISOString().slice(0, 10)}`, rows: deletedTouchpoints + deletedEvents });
    } catch (err) {
      results[slug] = { rolled: false, deletedTouchpoints: 0, deletedEvents: 0, error: shortErr(err) };
      writeSyncState(db, slug, 'funnel_prune', { status: 'error', detail: shortErr(err) });
    }
  }
  return results;
}

// ── E4: job ─────────────────────────────────────────────────────────────────

function maintenanceStores(db) {
  return [...new Set([...getStores(db).map((s) => s.slug), ...listFunnelStores(db)])];
}

export async function runFunnelBoot(db) {
  const out = {};
  try { out.reclassify = await reclassifyTouchpoints(db); } catch (err) {
    out.reclassify = { error: shortErr(err) };
    console.warn(`[funnel] reclassify failed: ${out.reclassify.error}`);
  }
  try {
    let total = 0;
    for (;;) {
      const r = await backfillOrderAttribution(db, { batch: 500, limit: 500 });
      total += r.processed;
      if (!r.processed) break;
    }
    out.backfill = { processed: total };
  } catch (err) {
    out.backfill = { error: shortErr(err) };
    console.warn(`[funnel] order backfill failed: ${out.backfill.error}`);
  }
  try {
    let total = 0;
    for (;;) {
      const r = await backfillOrderAttributionV2(db, { batch: 500, limit: 500 });
      total += r.processed;
      if (!r.processed) break;
    }
    out.backfillV2 = { processed: total };
    try { out.backfillCampaigns = backfillMissingCampaigns(db); } catch (err) { out.backfillCampaigns = { error: shortErr(err) }; }
  } catch (err) {
    out.backfillV2 = { error: shortErr(err) };
    console.warn(`[funnel] order backfill v2 failed: ${out.backfillV2.error}`);
  }
  out.rollup = {};
  for (const slug of listFunnelStores(db)) {
    try {
      const timezone = getReportingTz(db);
      const today = dayInZone(new Date().toISOString(), timezone);
      // today-119 is the oldest day the 120-day prune can never have cut into,
      // so re-rolling never overwrites a pruned day with partial counts.
      out.rollup[slug] = rollupFunnelDaily(db, slug, addDays(today, -119), today);
    } catch (err) {
      out.rollup[slug] = { error: shortErr(err) };
      console.warn(`[funnel] ${slug} rollup failed: ${out.rollup[slug].error}`);
    }
    await tick();
  }
  return out;
}

export async function runFunnelHourly(db, state = {}) {
  const out = { rollup: {} };
  // R113: later visits and Google's click log can name a campaign the order did not have.
  try { out.campaigns = backfillMissingCampaigns(db); } catch (err) { out.campaigns = { error: shortErr(err) }; }
  for (const slug of maintenanceStores(db)) {
    try {
      const timezone = getReportingTz(db);
      const today = dayInZone(new Date().toISOString(), timezone);
      out.rollup[slug] = rollupFunnelDaily(db, slug, addDays(today, -2), today);
    } catch (err) {
      out.rollup[slug] = { error: shortErr(err) };
      console.warn(`[funnel] ${slug} rollup failed: ${out.rollup[slug].error}`);
    }
  }
  // Prune once per local day after 03:00 (owner tz of the first PNL store).
  try {
    const tz = getStores(db)[0]?.timezone || 'America/Vancouver';
    const nowIso = new Date().toISOString();
    const today = dayInZone(nowIso, tz);
    const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
    if (hour >= 3 && state.lastPruneDay !== today) {
      out.prune = pruneRawFunnel(db);
      state.lastPruneDay = today;
    }
  } catch (err) {
    out.prune = { error: shortErr(err) };
    console.warn(`[funnel] prune failed: ${out.prune.error}`);
  }
  return out;
}

export function startFunnelMaintenanceJob(db) {
  if (process.env.NODE_ENV === 'test') return { stop() {} };
  if ((process.env.FUNNEL_MAINTENANCE_CRON || '').trim() === '0') return { stop() {} };
  const state = { lastPruneDay: '', running: false, booted: false };
  async function run(fn) {
    if (state.running) return;
    state.running = true;
    try { await fn(); } catch (err) {
      console.warn(`[funnel] maintenance tick failed: ${shortErr(err)}`);
    } finally { state.running = false; }
  }
  const boot = setTimeout(() => run(async () => {
    await runFunnelBoot(db);
    state.booted = true;
  }), 60_000);
  boot.unref?.();
  const timer = setInterval(() => run(() => runFunnelHourly(db, state)), 60 * 60 * 1000);
  timer.unref?.();
  return {
    stop() {
      clearTimeout(boot);
      clearInterval(timer);
    },
  };
}
