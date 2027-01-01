// R89: plain-English miss reasons, per-order reconciliation list and all-stores health.
// Everything here is read-only and DB-only (no Google, Shopify or Composio calls).
import { listStores } from '../db.js';
import { ensureTrackingForStore } from './schema.js';
import { getCachedDiscovery } from './discovery.js';
import { ONE_PER_CLICK_BRAID_RE } from './queue.js';

const SKIPPED_TEXT = {
  other_channel: 'Last paid click was Meta and this store uploads attributed-only.',
  expired: 'Click older than 90 days.',
  shop_app_skipped: 'Shop app order with no Google click and no email or phone to send.',
  not_in_tracker: 'Order not in the tracker.',
  no_evidence: 'No Google evidence found for this order.',
  pending: 'Waiting in the upload queue.',
  not_live: 'Store is not live, so uploads are validate-only.',
};

// R100: why a no_consent row is held. Old rows without a recorded choice count as unanswered.
export function holdReason(row) {
  return String(row?.consent_decision || '') === 'declined' ? 'declined' : 'unanswered';
}

function sourcesOf(row) {
  const raw = row?.capture_sources;
  if (Array.isArray(raw)) return raw.map(String);
  try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
}

// R103: a conversion row with no Google click that is sent (or queued) as a hashed-only
// enhanced conversion — any channel. Not a "No Google click" miss.
const HASHED_ONLY_SENT = new Set(['accepted', 'queued', 'validated', 'retrying']);
export function isHashedOnlySent(row) {
  if (!row || row.click_id_type || (row.event_type && row.event_type !== 'conversion')) return false;
  // A sent conversion with no click type can only be a hashed-only upload.
  return HASHED_ONLY_SENT.has(String(row.status || ''));
}

// Google Ads books a sale on the day of the ad CLICK, not the order day. Shoppers come back on
// the same link for days, so the first time we saw that click id is the day to look at.
// → Map(queue row id → 'YYYY-MM-DD' in the ads time zone). One query for the whole page.
export function googleClickDays(db, slug, rows, timeZone = 'America/Vancouver') {
  const out = new Map();
  const withClick = (rows || []).filter((r) => r.click_id && (!r.event_type || r.event_type === 'conversion'));
  if (!withClick.length) return out;
  const ids = [...new Set(withClick.map((r) => r.click_id))];
  const first = new Map(db.prepare(
    `SELECT click_id, MIN(ts) AS ts FROM tracking_touchpoints
     WHERE store_slug = ? AND ts > 0 AND click_id IN (${ids.map(() => '?').join(',')}) GROUP BY click_id`,
  ).all(slug, ...ids).map((r) => [r.click_id, Number(r.ts)]));
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  for (const r of withClick) {
    const seen = [first.get(r.click_id), Number(r.click_ts)].filter((t) => Number.isFinite(t) && t > 0);
    if (seen.length) out.set(r.id, fmt.format(new Date(Math.min(...seen))));
  }
  return out;
}

function isBraidRow(row) {
  if (row?.click_id_type === 'gbraid' || row?.click_id_type === 'wbraid') return true;
  return sourcesOf(row).some((s) => /^fallback_from:(gbraid|wbraid)$/.test(s));
}

/**
 * Classify one queue row (or a recon reason when there is no row).
 * Returns { category, label, explanation, resendable }.
 */
export function classifyMissReason(row, { reconReason = '' } = {}) {
  const status = String(row?.status || '');
  const error = String(row?.error || '');
  const recon = String(reconReason || '');
  const reasonKey = recon.split(':')[0].trim();

  if (status === 'accepted' && isHashedOnlySent(row)) {
    const unmatched = String(row?.error || '') === 'accepted_unmatched';
    return {
      category: 'accepted', hashed_only: true, label: 'Sent hashed-only',
      explanation: unmatched
        ? 'Sent by hashed email / phone. Google could not match it to an ad, so it is not attributed (not a failure).'
        : 'Accepted by Google by hashed email / phone (no click). Google credits it only if it matches an ad.',
      resendable: false,
    };
  }
  if (status === 'accepted') return { category: 'accepted', label: 'Sent', explanation: 'Accepted by Google. Google Ads shows it on the day of the ad click, not the order day.', resendable: false };
  if ((status === 'queued' || status === 'validated') && isHashedOnlySent(row)) {
    return {
      category: 'hashed_only', hashed_only: true, label: 'Sending hashed-only',
      explanation: 'No Google click: queued for Google by hashed email / phone. Google credits it only if it matches an ad.',
      resendable: false,
    };
  }

  if (status === 'no_consent' || (!row && reasonKey === 'no_consent')) {
    // R100: declined (shopper chose no / opted out of sale) vs unanswered (banner never answered).
    if (holdReason(row) === 'declined') {
      return {
        category: 'no_consent', hold_reason: 'declined', label: 'Held: declined cookies',
        explanation: 'The shopper declined marketing cookies (or opted out of sale), so this order is never sent to Google.',
        resendable: false,
      };
    }
    return {
      category: 'no_consent', hold_reason: 'unanswered', label: 'Held: cookie banner not answered',
      explanation: 'The shopper did not answer the cookie banner and this store holds those orders. Switch "UK orders without a cookie answer" to Send click only, then run Fix held orders.',
      resendable: false,
    };
  }

  if (row && isBraidRow(row) && ONE_PER_CLICK_BRAID_RE.test(error)) {
    return {
      category: 'one_per_click', label: 'iPhone click refused (one per click)',
      explanation: "Google refused this iPhone click because 'Purchase (Server)' counts One per click. Switch it to Every in Google Ads.",
      resendable: status === 'retrying' || status === 'rejected',
    };
  }

  if (status === 'rejected' || reasonKey === 'rejected') {
    const why = (error || recon.replace(/^rejected:\s*/, '') || 'unknown error').slice(0, 160);
    return { category: 'rejected', label: 'Rejected by Google', explanation: `Google said: ${why}`, resendable: true };
  }

  if (status === 'retrying' || /_retrying$|^retrying$/.test(reasonKey)) {
    return { category: 'retrying', label: 'Retrying', explanation: 'Temporary Google error; we retry automatically.', resendable: true };
  }

  if (status === 'no_click_id' || reasonKey === 'no_click_id') {
    const hasEvidence = sourcesOf(row).some((s) => s.startsWith('evidence:'));
    return {
      category: 'no_click_id', label: 'No Google click',
      explanation: 'No Google click and no hashed email or phone, so there is nothing to send to Google.',
      resendable: hasEvidence,
    };
  }

  const key = status === 'other_channel' || status === 'expired' ? status : reasonKey;
  if (SKIPPED_TEXT[key]) return { category: 'skipped', label: 'Skipped', explanation: SKIPPED_TEXT[key], resendable: false };
  if (status === 'queued' || status === 'validated') {
    return { category: 'skipped', label: 'Skipped', explanation: SKIPPED_TEXT.pending, resendable: false };
  }
  return { category: 'skipped', label: 'Skipped', explanation: recon || status || 'Not sent.', resendable: false };
}

function clampDays(v, def) {
  return Math.min(60, Math.max(1, parseInt(v || String(def), 10) || def));
}

/** Per-order reconciliation: daily recon status + every non-accepted order, classified. */
export function buildReconciliation(db, slug, daysIn = 14) {
  const days = clampDays(daysIn, 14);
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

  const reconRows = db.prepare(
    `SELECT * FROM tracking_recon_daily WHERE store_slug = ? ORDER BY date DESC LIMIT ?`,
  ).all(slug, days);
  const daily = reconRows.map((r) => ({
    date: r.date, status: r.status, shopify_orders: r.shopify_orders,
    with_evidence: r.with_evidence, accepted: r.accepted, missed: r.missed,
  }));

  const rows = db.prepare(
    `SELECT order_id, order_name, order_created_at, conversion_time, created_at, value, currency, status,
            click_id_type, click_source, capture_sources, error, consent_decision, consent_basis, event_type
     FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion' AND status != 'accepted'
       AND date(COALESCE(NULLIF(order_created_at, ''), created_at)) >= ?
     ORDER BY COALESCE(NULLIF(order_created_at, ''), created_at) DESC`,
  ).all(slug, since);

  const orders = [];
  const seenNames = new Set();
  const summary = { accepted: 0, queued: 0, retrying: 0, rejected: 0, no_consent: 0, no_click_id: 0, skipped: 0, one_per_click: 0, hashed_only: 0 };
  for (const r of rows) {
    const c = classifyMissReason(r);
    seenNames.add(String(r.order_name || '').toLowerCase());
    orders.push({
      order_id: r.order_id, order_name: r.order_name,
      order_date: String(r.order_created_at || r.created_at || '').slice(0, 10),
      value: r.value, currency: r.currency, status: r.status,
      click_id_type: r.click_id_type, click_source: r.click_source,
      category: c.category, label: c.label, explanation: c.explanation, resendable: c.resendable,
      hold_reason: c.hold_reason || '', consent_decision: r.consent_decision || '', hashed_only: Boolean(c.hashed_only),
      error: String(r.error || '').slice(0, 300),
    });
    if (r.status === 'queued' || r.status === 'validated') summary.queued += 1;
    if (c.category in summary) summary[c.category] += 1;
  }
  summary.accepted = db.prepare(
    `SELECT COUNT(*) AS n FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'conversion' AND status = 'accepted'
       AND date(COALESCE(NULLIF(order_created_at, ''), created_at)) >= ?`,
  ).get(slug, since).n;

  // Orders named by recon with no queue row.
  for (const r of reconRows) {
    let list = [];
    try { list = JSON.parse(r.missed_json || '[]'); } catch { list = []; }
    for (const m of Array.isArray(list) ? list : []) {
      const name = String(m?.name || '');
      if (!name || seenNames.has(name.toLowerCase())) continue;
      seenNames.add(name.toLowerCase());
      const reason = String(m?.reason || '');
      const c = classifyMissReason(null, { reconReason: reason });
      orders.push({
        order_id: '', order_name: name, order_date: r.date, value: null, currency: '', status: 'none',
        click_id_type: '', click_source: '', category: c.category, label: c.label,
        explanation: c.explanation, resendable: false, error: '',
      });
      if (c.category in summary) summary[c.category] += 1;
    }
  }
  return { store: slug, days, daily, orders, summary };
}

function oneAction(db, slug) {
  const cached = getCachedDiscovery(db, slug);
  const check = cached?.checks?.find((c) => c.id === 'conversion_actions');
  const action = check?.actions?.find((a) => a.name === 'Purchase (Server)');
  if (action?.counting === 'ONE_PER_CLICK') return { state: 'yes', source: 'discovery' };
  if (action?.counting === 'MANY_PER_CLICK') return { state: 'no', source: 'discovery' };
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
  const errs = db.prepare(
    `SELECT error FROM tracking_upload_queue WHERE store_slug = ? AND error != '' AND date(updated_at) >= ?`,
  ).all(slug, since);
  if (errs.some((e) => ONE_PER_CLICK_BRAID_RE.test(e.error))) return { state: 'yes', source: 'queue' };
  return { state: 'unknown', source: '' };
}

function heldCounts(db, slug, sinceDay) {
  const r = db.prepare(
    `SELECT SUM(CASE WHEN consent_decision = 'declined' THEN 1 ELSE 0 END) AS declined,
            SUM(CASE WHEN consent_decision != 'declined' THEN 1 ELSE 0 END) AS unanswered
     FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'conversion' AND status = 'no_consent'
       AND date(created_at) >= ?`,
  ).get(slug, sinceDay);
  return { declined: r?.declined || 0, unanswered: r?.unanswered || 0 };
}

const SILENT_HOURS = 48;

/**
 * R100: a live store that had orders with a Google click in the last 48 hours but sent
 * nothing to Google in that time. Returns { hours, click_orders, held, message } or null.
 */
export function silentStoreCheck(db, slug, mode, now = Date.now()) {
  if (mode !== 'live') return null;
  const since = new Date(now - SILENT_HOURS * 3_600_000).toISOString();
  const clicks = db.prepare(
    `SELECT COUNT(*) AS n, SUM(CASE WHEN status = 'no_consent' THEN 1 ELSE 0 END) AS held
     FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'conversion' AND click_id != '' AND created_at >= ?`,
  ).get(slug, since);
  if (!clicks?.n) return null;
  const sent = db.prepare(
    `SELECT COUNT(*) AS n FROM tracking_upload_queue WHERE store_slug = ? AND status = 'accepted' AND updated_at >= ?`,
  ).get(slug, since).n;
  if (sent > 0) return null;
  const held = clicks.held || 0;
  return {
    hours: SILENT_HOURS, click_orders: clicks.n, held,
    message: `Nothing sent to Google in ${SILENT_HOURS}h although ${clicks.n} order${clicks.n === 1 ? '' : 's'} had a Google click`
      + (held ? ` (${held} held for cookie consent).` : '.'),
  };
}

function trackingMode(cfg) {
  if (!cfg) return 'off';
  return cfg.kill_switch ? 'kill_switch' : (cfg.live && cfg.enabled) ? 'live' : cfg.enabled ? 'validate' : 'off';
}

/**
 * R100: per-store upload health for the Health tab: uploaded / held (declined) / held
 * (unanswered) / no click id / rejected, the order list with the reason, and the 48h alert.
 * DB only; never returns click ids, hashes or customer data.
 */
export function buildUploadHealth(db, slug, daysIn = 7, now = Date.now()) {
  const days = Math.min(90, Math.max(1, parseInt(daysIn, 10) || 7));
  const since = new Date(now - days * 86_400_000).toISOString().slice(0, 10);
  const rows = db.prepare(
    `SELECT order_id, order_name, order_created_at, created_at, value, currency, status, error,
            click_id_type, consent_decision, consent_source, consent_basis, capture_sources
     FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion'
       AND date(COALESCE(NULLIF(order_created_at, ''), created_at)) >= ?
     ORDER BY COALESCE(NULLIF(order_created_at, ''), created_at) DESC LIMIT 500`,
  ).all(slug, since);
  const counts = { uploaded: 0, click_only: 0, hashed_only: 0, queued: 0, held_declined: 0, held_unanswered: 0, no_click_id: 0, rejected: 0, other: 0 };
  const orders = rows.map((r) => {
    let key;
    if (r.status === 'accepted') key = 'uploaded';
    else if (r.status === 'no_consent') key = holdReason(r) === 'declined' ? 'held_declined' : 'held_unanswered';
    else if (r.status === 'no_click_id') key = 'no_click_id';
    else if (r.status === 'rejected') key = 'rejected';
    else if (r.status === 'queued' || r.status === 'validated' || r.status === 'retrying') key = 'queued';
    else key = 'other';
    counts[key] += 1;
    if (r.consent_basis === 'click_only' && (r.status === 'accepted' || key === 'queued')) counts.click_only += 1;
    const hashedOnly = isHashedOnlySent(r);
    if (hashedOnly) counts.hashed_only += 1;
    const c = classifyMissReason(r);
    return {
      order_id: r.order_id, order_name: r.order_name,
      order_date: String(r.order_created_at || r.created_at || '').slice(0, 10),
      value: r.value, currency: r.currency, status: r.status, group: key,
      click_id_type: r.click_id_type || '', consent_decision: r.consent_decision || '',
      consent_source: r.consent_source || '', click_only: r.consent_basis === 'click_only', hashed_only: hashedOnly,
      label: r.consent_basis === 'click_only' && key !== 'rejected' ? `${c.label} · click only` : c.label,
      explanation: c.explanation,
    };
  });
  const cfg = db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get(slug);
  const silent = silentStoreCheck(db, slug, trackingMode(cfg), now);
  return { store: slug, days, counts, orders, silent };
}

export function buildHealth(db, daysIn = 7) {
  const days = clampDays(daysIn, 7);
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const stores = [];
  for (const s of listStores(db)) {
    let cfg = db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get(s.slug);
    if (!cfg) { ensureTrackingForStore(db, s.slug); cfg = db.prepare('SELECT * FROM tracking_config WHERE store_slug = ?').get(s.slug); }
    if (!cfg) continue;
    const by = Object.fromEntries(db.prepare(
      `SELECT status, COUNT(*) AS n FROM tracking_upload_queue
       WHERE store_slug = ? AND event_type = 'conversion' AND date(created_at) >= ? GROUP BY status`,
    ).all(s.slug, since).map((r) => [r.status, r.n]));
    const held = heldCounts(db, s.slug, since);
    const counts = {
      accepted: by.accepted || 0, queued: (by.queued || 0) + (by.validated || 0), retrying: by.retrying || 0,
      rejected: by.rejected || 0, no_consent: by.no_consent || 0, no_click_id: by.no_click_id || 0,
      held_declined: held.declined, held_unanswered: held.unanswered,
    };
    const pl = db.prepare(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN click_id != '' THEN 1 ELSE 0 END) AS with_click
       FROM tracking_upload_queue WHERE store_slug = ? AND event_type = 'conversion' AND paid_likely = 1 AND date(created_at) >= ?`,
    ).get(s.slug, since);
    const capture_pct = pl.total ? Math.round(((pl.with_click || 0) / pl.total) * 1000) / 10 : null;
    const mode = cfg.kill_switch ? 'kill_switch' : (cfg.live && cfg.enabled) ? 'live' : cfg.enabled ? 'validate' : 'off';
    const rr = db.prepare('SELECT date, status FROM tracking_recon_daily WHERE store_slug = ? ORDER BY date DESC LIMIT 1').get(s.slug);
    const one = oneAction(db, s.slug);
    const warnings = [];
    if (rr?.status === 'warn') warnings.push('recon_warn');
    if (one.state === 'yes') warnings.push('one_per_click');
    if (counts.rejected > 0) warnings.push('rejected');
    if (counts.retrying > 0) warnings.push('retrying');
    if (mode === 'validate') warnings.push('not_live');
    if (mode === 'kill_switch') warnings.push('kill_switch');
    const silent = silentStoreCheck(db, s.slug, mode);
    if (silent) warnings.push('nothing_sent_48h');
    stores.push({
      slug: s.slug, name: s.name, market: s.market, mode, capture_pct, counts,
      recon: rr ? { date: rr.date, status: rr.status } : null, one_per_click: one, warnings,
      silent,
    });
  }
  return { days, stores };
}
