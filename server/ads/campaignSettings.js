// R113: the current budget and on/off status of every campaign (and Meta ad set), saved so
// the Attribution page can show them without calling an ad platform. Read-only:
// one GAQL read per Google store, one or two Meta reads per Meta store.
import { searchGaql } from './composio.js';
import { adsMockEnabled } from './mock.js';
import { getAccount } from './sync.js';
import { metaAccess, metaList, metaRequest, metaUnit, META_NOT_CONNECTED } from '../meta/access.js';
import { redactToken } from '../meta/routes.js';
import { resolveMetaAdAccount } from '../metrics/channels.js';
import { writeSyncState } from '../metrics/entities.js';

const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] != null) return o[k]; return undefined; };
const num = (v) => { if (v == null || v === '') return null; const x = Number(v); return Number.isFinite(x) ? x : null; };
const shortErr = (e) => redactToken(String(e?.message || e || 'error')).slice(0, 200);

/** Platform status → active | paused | other lower-case word. */
export function normStatus(v) {
  const s = String(v ?? '').toUpperCase();
  if (s === 'ENABLED' || s === 'ACTIVE' || s === '2') return 'active';
  if (s === 'PAUSED' || s === '3') return 'paused';
  return s.toLowerCase();
}

/** Pure: GAQL campaign rows → settings rows. */
export function googleSettings(rows, currency) {
  return (rows || []).filter((r) => r.campaign?.id != null).map((r) => {
    const c = r.campaign;
    const b = r.campaignBudget || r.campaign_budget || {};
    const micros = num(pick(b, 'amountMicros', 'amount_micros'));
    const mcv = pick(c, 'maximizeConversionValue', 'maximize_conversion_value') || {};
    const troas = num(pick(mcv, 'targetRoas', 'target_roas')) ?? num(pick(pick(c, 'targetRoas', 'target_roas') || {}, 'targetRoas', 'target_roas'));
    return {
      level: 'campaign', id: String(c.id), parent: '', name: String(c.name || ''), status: normStatus(c.status),
      budget: micros == null ? null : micros / 1e6,
      budget_kind: /DAILY|^$|^2$/i.test(String(b.period ?? '')) ? 'daily' : 'total',
      shared: Boolean(pick(b, 'explicitlyShared', 'explicitly_shared')), target_roas: troas || null, currency,
    };
  });
}

/** Pure: Meta campaigns (with nested ad sets) → settings rows. Budgets are in minor units. */
export function metaSettings(campaigns, currency) {
  const unit = metaUnit(currency);
  const row = (o, level, parent) => {
    const daily = num(o.daily_budget); const life = num(o.lifetime_budget);
    const minor = daily || life || null;
    return {
      level, id: String(o.id), parent, name: String(o.name || ''), status: normStatus(o.status),
      budget: minor ? minor / unit : null, budget_kind: daily ? 'daily' : (life ? 'lifetime' : ''),
      shared: false, target_roas: null, currency,
    };
  };
  const out = [];
  for (const c of campaigns || []) {
    if (!c?.id) continue;
    out.push(row(c, 'campaign', ''));
    for (const s of c.adsets?.data || []) if (s?.id) out.push(row(s, 'adset', String(c.id)));
  }
  return out;
}

export function saveSettings(db, slug, channel, rows, nowIso = new Date().toISOString(), { replace = false } = {}) {
  const ins = db.prepare(
    `INSERT INTO ads_entity_settings (store_slug, channel, level, entity_id, parent_id, name, status, budget, budget_kind, shared, target_roas, currency, synced_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(store_slug, channel, level, entity_id) DO UPDATE SET parent_id = excluded.parent_id, name = excluded.name,
       status = excluded.status, budget = excluded.budget, budget_kind = excluded.budget_kind, shared = excluded.shared,
       target_roas = excluded.target_roas, currency = excluded.currency, synced_at = excluded.synced_at`,
  );
  db.exec('BEGIN');
  try {
    if (replace) db.prepare('DELETE FROM ads_entity_settings WHERE store_slug = ? AND channel = ?').run(slug, channel);
    for (const r of rows) {
      ins.run(slug, channel, r.level, r.id, r.parent || '', r.name || '', r.status || '', r.budget ?? null, r.budget_kind || '',
        r.shared ? 1 : 0, r.target_roas ?? null, r.currency || '', nowIso);
    }
    db.exec('COMMIT');
  } catch (e) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
  return rows.length;
}

export async function syncGoogleSettings(db, slug, { searchGaqlImpl, fetchImpl, adsMock, nowIso } = {}) {
  let account = null;
  try { account = getAccount(db, slug); } catch { account = null; }
  if (!account?.enabled || !String(account.customer_id || '').trim() || (adsMock ?? adsMockEnabled())) return { ok: false, status: 'skipped' };
  try {
    const rows = await (searchGaqlImpl || searchGaql)(
      'SELECT campaign.id, campaign.name, campaign.status, campaign.maximize_conversion_value.target_roas, campaign.target_roas.target_roas, '
      + "campaign_budget.amount_micros, campaign_budget.explicitly_shared, campaign_budget.period FROM campaign WHERE campaign.status != 'REMOVED'",
      account, fetchImpl || fetch,
    );
    const list = googleSettings(rows, String(account.ads_currency || 'CAD').toUpperCase());
    const n = saveSettings(db, slug, 'google', list, nowIso, { replace: list.length > 0 });
    writeSyncState(db, slug, 'google_settings', { status: 'ok', rows: n });
    return { ok: true, status: 'ok', rows: n };
  } catch (e) {
    writeSyncState(db, slug, 'google_settings', { status: 'error', detail: shortErr(e) });
    return { ok: false, status: 'error', reason: shortErr(e) };
  }
}

const SET_FIELDS = 'id,name,status,daily_budget,lifetime_budget';

export async function syncMetaSettings(db, slug, { fetchImpl, nowIso } = {}) {
  const access = metaAccess(slug);
  const adAccount = resolveMetaAdAccount(db, slug);
  if (!access || !adAccount) return { ok: false, status: 'skipped' };
  try {
    const list = await metaList(access, `/${adAccount}/campaigns`, {
      fields: `${SET_FIELDS},adsets.limit(100){${SET_FIELDS}}`,
      effective_status: JSON.stringify(['ACTIVE', 'PAUSED', 'IN_PROCESS', 'WITH_ISSUES']), limit: '100',
    }, fetchImpl);
    let currency = '';
    try { currency = db.prepare('SELECT currency FROM metrics_meta_entities_daily WHERE store_slug = ? ORDER BY date DESC LIMIT 1').get(slug)?.currency || ''; } catch { /* table missing */ }
    if (!currency) currency = String((await metaRequest(access, `/${adAccount}`, { params: { fields: 'currency' } }, fetchImpl))?.currency || '').toUpperCase();
    if (!currency) throw new Error('Meta did not return the ad account currency.');
    const n = saveSettings(db, slug, 'meta', metaSettings(list, currency), nowIso, { replace: true });
    writeSyncState(db, slug, 'meta_settings', { status: 'ok', rows: n });
    return { ok: true, status: 'ok', rows: n };
  } catch (e) {
    const off = e.code === META_NOT_CONNECTED;
    writeSyncState(db, slug, 'meta_settings', { status: off ? 'skipped' : 'error', detail: shortErr(e) });
    return { ok: false, status: off ? 'skipped' : 'error', reason: shortErr(e) };
  }
}
