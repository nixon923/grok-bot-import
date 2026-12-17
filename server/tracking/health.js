// R89: plain-English miss reasons, per-order reconciliation list and all-stores health.
// Everything here is read-only and DB-only (no Google, Shopify or Composio calls).
import { listStores } from '../db.js';
import { ensureTrackingForStore } from './schema.js';
import { getCachedDiscovery } from './discovery.js';
import { ONE_PER_CLICK_BRAID_RE } from './queue.js';

const SKIPPED_TEXT = {
  other_channel: 'Last paid click was Meta and this store uploads attributed-only.',
  expired: 'Click older than 90 days.',
  shop_app_skipped: 'Shop app order without Google evidence.',
  not_in_tracker: 'Order not in the tracker.',
  no_evidence: 'No Google evidence found for this order.',
  pending: 'Waiting in the upload queue.',
  not_live: 'Store is not live, so uploads are validate-only.',
};

function sourcesOf(row) {
  const raw = row?.capture_sources;
  if (Array.isArray(raw)) return raw.map(String);
  try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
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

  if (status === 'accepted') return { category: 'accepted', label: 'Sent', explanation: 'Accepted by Google.', resendable: false };

  if (status === 'no_consent' || (!row && reasonKey === 'no_consent')) {
    return {
      category: 'no_consent', label: 'Held: no cookie consent',
      explanation: 'The shopper declined cookies, or (UK/EEA) left the cookie banner unanswered, so we do not send this order to Google.',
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
      explanation: 'No Google click ID and no Google evidence found, so this order is not sent (correct for organic/direct).',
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
            click_id_type, click_source, capture_sources, error
     FROM tracking_upload_queue
     WHERE store_slug = ? AND event_type = 'conversion' AND status != 'accepted'
       AND date(COALESCE(NULLIF(order_created_at, ''), created_at)) >= ?
     ORDER BY COALESCE(NULLIF(order_created_at, ''), created_at) DESC`,
  ).all(slug, since);

  const orders = [];
  const seenNames = new Set();
  const summary = { accepted: 0, queued: 0, retrying: 0, rejected: 0, no_consent: 0, no_click_id: 0, skipped: 0, one_per_click: 0 };
  for (const r of rows) {
    const c = classifyMissReason(r);
    seenNames.add(String(r.order_name || '').toLowerCase());
    orders.push({
      order_id: r.order_id, order_name: r.order_name,
      order_date: String(r.order_created_at || r.created_at || '').slice(0, 10),
      value: r.value, currency: r.currency, status: r.status,
      click_id_type: r.click_id_type, click_source: r.click_source,
      category: c.category, label: c.label, explanation: c.explanation, resendable: c.resendable,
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
    const counts = {
      accepted: by.accepted || 0, queued: (by.queued || 0) + (by.validated || 0), retrying: by.retrying || 0,
      rejected: by.rejected || 0, no_consent: by.no_consent || 0, no_click_id: by.no_click_id || 0,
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
    stores.push({
      slug: s.slug, name: s.name, market: s.market, mode, capture_pct, counts,
      recon: rr ? { date: rr.date, status: rr.status } : null, one_per_click: one, warnings,
    });
  }
  return { days, stores };
}
