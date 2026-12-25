// R78: Campaign / ad set / ad daily tables for Meta and Google Ads.
// Data layer only — no UI. Every sync returns a result object and never throws.

import { redactToken } from '../meta/routes.js';
import { metaAccess, META_NOT_CONNECTED } from '../meta/access.js';
import { findStoreConfig } from '../pnl/config.js';
import { getAccount } from '../ads/sync.js';
import { adsMockEnabled } from '../ads/mock.js';
import { searchGaql } from '../ads/composio.js';
import { resolveMetaAdAccount, fetchInsightsAll, buildFxMaps } from './channels.js';

const round2 = (n) => Math.round(n * 100) / 100;
const ENTITY_TABLES = new Set(['metrics_meta_entities_daily', 'metrics_google_entities_daily']);

// ── Store info ──────────────────────────────────────────────────────────────

/** { currency, timezone } for any slug. Never throws (unknown slugs get defaults). */
export function getStoreInfo(db, slug) {
  const cfg = findStoreConfig(slug, db);
  let account = null;
  try { account = getAccount(db, slug); } catch { account = null; }
  let storeRow = null;
  try { storeRow = db.prepare('SELECT currency FROM stores WHERE slug = ?').get(slug) || null; } catch { storeRow = null; }
  const timezone = account?.ads_time_zone || cfg?.timezone || 'America/Vancouver';
  const currency = String(cfg?.currency || storeRow?.currency || 'USD').toUpperCase();
  return { currency, timezone };
}

// ── Sync state ──────────────────────────────────────────────────────────────

export function writeSyncState(db, slug, job, { status = '', detail = '', rows = 0 } = {}) {
  try {
    db.prepare(
      `INSERT INTO metrics_sync_state (store_slug, job, status, detail, rows, ran_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(store_slug, job) DO UPDATE SET status=excluded.status, detail=excluded.detail,
         rows=excluded.rows, ran_at=excluded.ran_at`,
    ).run(slug, job, String(status), redactToken(String(detail || '')).slice(0, 300), Number(rows) || 0, new Date().toISOString());
  } catch { /* state is best-effort */ }
}

// ── Date chunks ─────────────────────────────────────────────────────────────

function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function chunkRange(from, to, maxDays) {
  const out = [];
  let start = from;
  while (start <= to) {
    let end = addDays(start, maxDays - 1);
    if (end > to) end = to;
    out.push([start, end]);
    start = addDays(end, 1);
  }
  return out;
}

const shortErr = (err) => redactToken(String(err?.message || err || 'error')).slice(0, 200);

// ── Upsert ──────────────────────────────────────────────────────────────────

export function upsertEntityRows(db, table, rows) {
  if (!ENTITY_TABLES.has(table)) throw new Error(`unknown entity table ${table}`);
  if (!rows?.length) return 0;
  const stmt = db.prepare(
    `INSERT INTO ${table}
       (store_slug, date, level, entity_id, parent_id, name, spend, clicks, impressions,
        platform_conv, platform_value, currency, spend_store, store_currency, platform_value_store, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(store_slug, date, level, entity_id) DO UPDATE SET
       parent_id=excluded.parent_id, name=excluded.name, spend=excluded.spend, clicks=excluded.clicks,
       impressions=excluded.impressions, platform_conv=excluded.platform_conv,
       platform_value=excluded.platform_value, currency=excluded.currency,
       spend_store=excluded.spend_store, store_currency=excluded.store_currency,
       platform_value_store=excluded.platform_value_store, updated_at=excluded.updated_at`,
  );
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      stmt.run(
        r.store_slug, r.date, r.level, String(r.entity_id), String(r.parent_id || ''), String(r.name || '').slice(0, 300),
        Number(r.spend) || 0, Math.round(Number(r.clicks) || 0), Math.round(Number(r.impressions) || 0),
        Number(r.platform_conv) || 0, Number(r.platform_value) || 0, String(r.currency || ''),
        r.spend_store ?? null, String(r.store_currency || ''), r.platform_value_store ?? null, now,
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
  return rows.length;
}

function applyFx(rows, fxMaps) {
  for (const r of rows) {
    const fx = fxMaps.get(r.currency)?.get(r.date);
    if (fx && fx.rate != null) {
      r.spend_store = round2(r.spend * fx.rate);
      r.platform_value_store = round2(r.platform_value * fx.rate);
    } else {
      r.spend_store = null;
      r.platform_value_store = null;
    }
  }
}

// ── Meta ────────────────────────────────────────────────────────────────────

const META_PURCHASE_TYPES = ['omni_purchase', 'purchase', 'offsite_conversion.fb_pixel_purchase'];

function findAction(list, type) {
  if (!Array.isArray(list)) return null;
  return list.find((a) => a && a.action_type === type) || null;
}

/** Purchases + value from a Meta insights row. First type present wins; never sums types. */
export function metaPurchaseStats(row) {
  const r = row || {};
  const spend = Number.parseFloat(r.spend || 0) || 0;
  let conv = 0;
  for (const type of META_PURCHASE_TYPES) {
    const a = findAction(r.actions, type);
    if (a) { conv = Number.parseFloat(a.value) || 0; break; }
  }
  let value = 0;
  let valueFound = false;
  for (const type of META_PURCHASE_TYPES) {
    const a = findAction(r.action_values, type);
    if (a) { value = Number.parseFloat(a.value) || 0; valueFound = true; break; }
  }
  if (!valueFound) {
    for (const type of META_PURCHASE_TYPES) {
      const a = findAction(r.purchase_roas, type);
      if (a) { value = round2((Number.parseFloat(a.value) || 0) * spend); break; }
    }
  }
  return { conv, value };
}

const META_LEVELS = [
  {
    level: 'campaign',
    fields: 'campaign_id,campaign_name,spend,clicks,impressions,actions,action_values,purchase_roas,account_currency',
    id: (r) => r.campaign_id, parent: () => '', name: (r) => r.campaign_name,
  },
  {
    level: 'adset',
    fields: 'adset_id,adset_name,campaign_id,spend,clicks,impressions,actions,action_values,purchase_roas,account_currency',
    id: (r) => r.adset_id, parent: (r) => r.campaign_id, name: (r) => r.adset_name,
  },
  {
    level: 'ad',
    fields: 'ad_id,ad_name,adset_id,campaign_id,spend,clicks,impressions,actions,action_values,purchase_roas,account_currency',
    id: (r) => r.ad_id, parent: (r) => r.adset_id, name: (r) => r.ad_name,
  },
];

export async function syncMetaEntities(db, slug, from, to, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const fxFetchImpl = opts.fxFetchImpl || fetchImpl;
  const levels = {};
  try {
    const token = metaAccess(slug);
    if (!token) {
      writeSyncState(db, slug, 'meta_entities', { status: 'skipped', detail: 'no_token' });
      return { ok: false, status: 'skipped', reason: 'no_token', rows: 0, levels };
    }
    const adAccountId = resolveMetaAdAccount(db, slug);
    if (!adAccountId) {
      writeSyncState(db, slug, 'meta_entities', { status: 'skipped', detail: 'no_ad_account' });
      return { ok: false, status: 'skipped', reason: 'no_ad_account', rows: 0, levels };
    }
    const { currency: storeCurrency } = getStoreInfo(db, slug);
    const chunks = chunkRange(from, to, 7);
    let total = 0;

    const wantLevels = Array.isArray(opts.levels) && opts.levels.length ? opts.levels : null;
    for (const def of META_LEVELS) {
      if (wantLevels && !wantLevels.includes(def.level)) continue;
      levels[def.level] = { rows: 0 };
      try {
        const rows = [];
        for (const [since, until] of chunks) {
          const raw = await fetchInsightsAll(
            '/' + adAccountId + '/insights',
            {
              level: def.level,
              time_increment: '1',
              fields: def.fields,
              time_range: JSON.stringify({ since, until }),
              limit: '500',
            },
            token,
            fetchImpl,
          );
          for (const r of raw) {
            const date = String(r.date_start || '');
            const id = String(def.id(r) ?? '').trim();
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !id) continue;
            const { conv, value } = metaPurchaseStats(r);
            rows.push({
              store_slug: slug, date, level: def.level, entity_id: id,
              parent_id: String(def.parent(r) ?? ''), name: String(def.name(r) ?? ''),
              spend: Number.parseFloat(r.spend || 0) || 0,
              clicks: Number.parseInt(r.clicks || 0, 10) || 0,
              impressions: Number.parseInt(r.impressions || 0, 10) || 0,
              platform_conv: conv, platform_value: value,
              currency: String(r.account_currency || 'USD').toUpperCase(),
              store_currency: storeCurrency,
            });
          }
        }
        const currencies = [...new Set(rows.map((r) => r.currency))];
        const fxMaps = await buildFxMaps(db, currencies, storeCurrency, from, to, fxFetchImpl);
        applyFx(rows, fxMaps);
        levels[def.level].rows = upsertEntityRows(db, 'metrics_meta_entities_daily', rows);
        total += levels[def.level].rows;
      } catch (err) {
        if (err.code === META_NOT_CONNECTED) {
          writeSyncState(db, slug, 'meta_entities', { status: 'skipped', detail: META_NOT_CONNECTED });
          return { ok: false, status: 'skipped', reason: META_NOT_CONNECTED, rows: 0, levels: {} };
        }
        levels[def.level].error = shortErr(err);
        console.warn(`[metrics-sync] ${slug} meta ${def.level}: ${levels[def.level].error}`);
      }
    }
    return finishEntitySync(db, slug, 'meta_entities', total, levels);
  } catch (err) {
    const detail = shortErr(err);
    writeSyncState(db, slug, 'meta_entities', { status: 'error', detail });
    return { ok: false, status: 'error', reason: detail, rows: 0, levels };
  }
}

function finishEntitySync(db, slug, job, total, levels) {
  const names = Object.keys(levels);
  const failed = names.filter((l) => levels[l].error);
  const warned = names.filter((l) => levels[l].warning);
  const status = names.length && failed.length === names.length ? 'error' : 'ok';
  const detailParts = [];
  if (failed.length) detailParts.push(`errors: ${failed.map((l) => `${l}=${levels[l].error}`).join('; ')}`);
  if (warned.length) detailParts.push(`warnings: ${warned.map((l) => `${l}=${levels[l].warning}`).join('; ')}`);
  writeSyncState(db, slug, job, { status, detail: detailParts.join(' | '), rows: total });
  return { ok: status === 'ok', status, rows: total, levels };
}

// ── Google ──────────────────────────────────────────────────────────────────

const pick = (obj, ...keys) => {
  for (const k of keys) {
    if (obj && obj[k] != null) return obj[k];
  }
  return undefined;
};

const GOOGLE_LEVELS = [
  {
    level: 'campaign',
    from: 'campaign',
    spendSelect: 'campaign.id, campaign.name',
    purchaseSelect: 'campaign.id',
    read(row) {
      const c = row.campaign || {};
      const id = pick(c, 'id');
      return { id, parent: '', name: pick(c, 'name') || '' };
    },
  },
  {
    level: 'adset',
    from: 'ad_group',
    spendSelect: 'ad_group.id, ad_group.name, campaign.id',
    purchaseSelect: 'ad_group.id, campaign.id',
    read(row) {
      const g = pick(row, 'adGroup', 'ad_group') || {};
      const c = row.campaign || {};
      return { id: pick(g, 'id'), parent: pick(c, 'id') ?? '', name: pick(g, 'name') || '' };
    },
  },
  {
    level: 'ad',
    from: 'ad_group_ad',
    spendSelect: 'ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group.id, campaign.id',
    purchaseSelect: 'ad_group_ad.ad.id, ad_group.id, campaign.id',
    read(row) {
      const aga = pick(row, 'adGroupAd', 'ad_group_ad') || {};
      const ad = aga.ad || {};
      const g = pick(row, 'adGroup', 'ad_group') || {};
      const id = pick(ad, 'id');
      return { id, parent: pick(g, 'id') ?? '', name: pick(ad, 'name') || (id != null ? `Ad ${id}` : '') };
    },
  },
];

function rowDate(row) {
  const seg = row.segments || {};
  return String(pick(seg, 'date') ?? row.segments_date ?? '');
}

export async function syncGoogleEntities(db, slug, from, to, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const fxFetchImpl = opts.fxFetchImpl || fetchImpl;
  const searchGaqlImpl = opts.searchGaqlImpl || searchGaql;
  const levels = {};
  try {
    const mock = opts.adsMock ?? adsMockEnabled();
    let account = null;
    try { account = getAccount(db, slug); } catch { account = null; }
    let reason = '';
    if (!account) reason = 'no_account';
    else if (!account.enabled) reason = 'disabled';
    else if (!String(account.customer_id || '').trim()) reason = 'no_customer_id';
    else if (mock) reason = 'ads_mock';
    if (reason) {
      writeSyncState(db, slug, 'google_entities', { status: 'skipped', detail: reason });
      return { ok: false, status: 'skipped', reason, rows: 0, levels };
    }

    const accountCurrency = String(account.ads_currency || 'CAD').toUpperCase();
    const { currency: storeCurrency } = getStoreInfo(db, slug);
    const chunks = chunkRange(from, to, 31);
    let fxMaps = null;
    let total = 0;
    let queries = 0;
    // R101: campaign spend rows also give the account's daily spend (sum of all
    // campaigns = customer total), so the snapshot writer needs no extra query.
    const wantLevels = Array.isArray(opts.levels) && opts.levels.length ? opts.levels : null;
    let dailySpend = null;

    for (const def of GOOGLE_LEVELS) {
      if (wantLevels && !wantLevels.includes(def.level)) continue;
      levels[def.level] = { rows: 0 };
      const daySpend = def.level === 'campaign' ? new Map() : null;
      try {
        const byKey = new Map();
        for (const [since, until] of chunks) {
          const where = `WHERE segments.date BETWEEN '${since}' AND '${until}'`;
          const spendQ = `SELECT segments.date, ${def.spendSelect}, metrics.cost_micros, metrics.clicks, metrics.impressions FROM ${def.from} ${where}`;
          queries += 1;
          const spendRows = await searchGaqlImpl(spendQ, account, fetchImpl);
          for (const row of spendRows || []) {
            if (daySpend) {
              const d = rowDate(row);
              const m = row.metrics || {};
              if (d) {
                const cur = daySpend.get(d) || { spend_cad: 0, clicks: 0, impressions: 0 };
                cur.spend_cad += (Number(pick(m, 'costMicros', 'cost_micros')) || 0) / 1e6;
                cur.clicks += Number(pick(m, 'clicks')) || 0;
                cur.impressions += Number(pick(m, 'impressions')) || 0;
                daySpend.set(d, cur);
              }
            }
            const date = rowDate(row);
            const ent = def.read(row);
            if (!date || ent.id == null || ent.id === '') continue;
            const met = row.metrics || {};
            const key = `${date}|${ent.id}`;
            const cur = byKey.get(key) || {
              store_slug: slug, date, level: def.level, entity_id: String(ent.id),
              parent_id: String(ent.parent ?? ''), name: String(ent.name || ''),
              spend: 0, clicks: 0, impressions: 0, platform_conv: 0, platform_value: 0,
              currency: accountCurrency, store_currency: storeCurrency,
            };
            cur.spend += (Number(pick(met, 'costMicros', 'cost_micros')) || 0) / 1e6;
            cur.clicks += Number(pick(met, 'clicks')) || 0;
            cur.impressions += Number(pick(met, 'impressions')) || 0;
            byKey.set(key, cur);
          }

          const purchQ = `SELECT segments.date, ${def.purchaseSelect}, segments.conversion_action_category, metrics.conversions, metrics.conversions_value FROM ${def.from} ${where}`;
          try {
            queries += 1;
            const pRows = await searchGaqlImpl(purchQ, account, fetchImpl);
            for (const row of pRows || []) {
              const seg = row.segments || {};
              const cat = String(pick(seg, 'conversionActionCategory', 'conversion_action_category') || '').toUpperCase();
              if (cat !== 'PURCHASE') continue;
              const date = rowDate(row);
              const ent = def.read(row);
              if (!date || ent.id == null || ent.id === '') continue;
              const met = row.metrics || {};
              const key = `${date}|${ent.id}`;
              const cur = byKey.get(key) || {
                store_slug: slug, date, level: def.level, entity_id: String(ent.id),
                parent_id: String(ent.parent ?? ''), name: String(ent.name || ''),
                spend: 0, clicks: 0, impressions: 0, platform_conv: 0, platform_value: 0,
                currency: accountCurrency, store_currency: storeCurrency,
              };
              cur.platform_conv += Number(pick(met, 'conversions')) || 0;
              cur.platform_value += Number(pick(met, 'conversionsValue', 'conversions_value')) || 0;
              byKey.set(key, cur);
            }
          } catch (err) {
            levels[def.level].warning = 'purchases_unavailable';
            console.warn(`[metrics-sync] ${slug} google ${def.level} purchases: ${shortErr(err)}`);
          }
        }
        const rows = [...byKey.values()]
          .filter((r) => r.spend > 0 || r.clicks > 0 || r.impressions > 0 || r.platform_conv > 0)
          .map((r) => ({
            ...r,
            spend: round2(r.spend),
            platform_conv: Math.round(r.platform_conv * 100) / 100,
            platform_value: round2(r.platform_value),
          }));
        if (daySpend) {
          dailySpend = new Map();
          for (const [d, v] of daySpend) dailySpend.set(d, { ...v, spend_cad: Math.round(v.spend_cad * 100) / 100 });
        }
        if (rows.length && !fxMaps) fxMaps = await buildFxMaps(db, [accountCurrency], storeCurrency, from, to, fxFetchImpl);
        if (rows.length) applyFx(rows, fxMaps);
        levels[def.level].rows = upsertEntityRows(db, 'metrics_google_entities_daily', rows);
        total += levels[def.level].rows;
      } catch (err) {
        levels[def.level].error = shortErr(err);
        console.warn(`[metrics-sync] ${slug} google ${def.level}: ${levels[def.level].error}`);
      }
    }
    const done = finishEntitySync(db, slug, 'google_entities', total, levels);
    return {
      ...done,
      queries,
      ...(dailySpend ? { dailySpend: { from, to, accountCurrency, spendByDay: dailySpend } } : {}),
    };
  } catch (err) {
    const detail = shortErr(err);
    writeSyncState(db, slug, 'google_entities', { status: 'error', detail });
    return { ok: false, status: 'error', reason: detail, rows: 0, levels };
  }
}
