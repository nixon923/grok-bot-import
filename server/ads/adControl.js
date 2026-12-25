// R113: control ads from the Attribution page: daily budgets and pause / resume, for Google
// campaigns and Meta campaigns / ad sets. Every change is a person's two taps on the page.
//   Google: off unless GOOGLE_ADS_WRITES=1. Budgets go through budgetWrite.js; status is the
//           one other Google Ads write (GOOGLEADS_MUTATE_CAMPAIGNS, field `status` only).
//   Meta:   off unless META_ADS_WRITES=1. Fields `daily_budget` and `status` only.
// Each change reads the live value first, checks the guards, asks the platform to validate,
// writes, reads it back, then logs to pnl_change_log and updates the saved settings.
import { composioTransport, execute, searchGaql } from './composio.js';
import { mcpExecuteTool } from './composioMcp.js';
import { adsToolArgs, digits } from './googleAdsArgs.js';
import {
  BudgetWriteError, LIMITS, budgetWritesEnabled, canWriteBudgets, checkChange, setCampaignBudget,
} from './budgetWrite.js';
import { normStatus } from './campaignSettings.js';
import { dayInZone } from './shopify.js';
import { getAccount } from './sync.js';
import { metaAccess, metaRequest, metaUnit, META_NOT_CONNECTED } from '../meta/access.js';
import { resolveMetaAdAccount } from '../metrics/channels.js';
import { getStoreConfig } from '../pnl/config.js';

export const STATUS_SLUG = 'GOOGLEADS_MUTATE_CAMPAIGNS';
const fail = (m, code, status) => { throw new BudgetWriteError(m, code, status); };
const flag = (v) => ['1', 'true', 'yes'].includes(String(v || '').trim().toLowerCase());
const num = (v) => { if (v == null || v === '') return null; const x = Number(v); return Number.isFinite(x) ? x : null; };
const round2 = (v) => Math.round(v * 100) / 100;

export const metaWritesEnabled = (env = process.env) => flag(env.META_ADS_WRITES);
function metaMaxDaily(env) {
  const n = Number(env.META_ADS_MAX_DAILY_BUDGET);
  return Number.isFinite(n) && n > 0 ? n : LIMITS.defaultMaxDaily;
}

/** What the page may change for a store: '' = allowed, else a short reason. */
export function controlState(db, slug, env = process.env) {
  let google = '';
  if (!canWriteBudgets(db, slug, env)) google = budgetWritesEnabled(env) ? 'No Google login saved for this store' : 'Turn on with GOOGLE_ADS_WRITES=1';
  let meta = '';
  if (!resolveMetaAdAccount(db, slug)) meta = 'No Meta ad account saved for this store';
  else if (!metaAccess(slug)) meta = 'Meta is not connected';
  else if (!metaWritesEnabled(env)) meta = 'Turn on with META_ADS_WRITES=1';
  return { google, meta };
}

function parseTarget(body) {
  const t = {
    slug: String(body.store || '').trim(), channel: String(body.channel || ''), level: String(body.level || 'campaign'), id: String(body.id || '').trim(),
  };
  if (!t.slug) fail('Store is required.', 'bad_request');
  if (!['google', 'meta'].includes(t.channel)) fail('Only Google and Meta can be changed here.', 'bad_request');
  if (!/^\d{1,30}$/.test(t.id)) fail('Campaign id is required.', 'bad_request');
  if (t.level !== 'campaign' && !(t.channel === 'meta' && t.level === 'adset')) fail('Only campaigns and Meta ad sets can be changed here.', 'bad_request');
  return t;
}

function logChange(db, { slug, channel, kind, name, from = null, to = null, note, extId, nowIso }) {
  let tz = 'UTC';
  try { tz = getStoreConfig(slug, db).timezone || 'UTC'; } catch { /* default */ }
  db.prepare(`INSERT INTO pnl_change_log (store_slug, date, channel, kind, campaign, from_value, to_value, note, author, source, ext_id, changed_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'desk', 'desk-live', ?, ?, ?)`)
    .run(slug, dayInZone(nowIso, tz), channel, kind, name, from, to, String(note || 'Attribution').slice(0, 300), extId, nowIso, nowIso);
}

const patchSaved = (db, t, col, value) => db.prepare(
  `UPDATE ads_entity_settings SET ${col === 'budget' ? 'budget' : 'status'} = ? WHERE store_slug = ? AND channel = ? AND level = ? AND entity_id = ?`,
).run(value, t.slug, t.channel, t.level, t.id);

// ── Meta ─────────────────────────────────────────────────────────────────────

function metaTarget(db, slug, env) {
  if (!metaWritesEnabled(env)) fail('Live Meta changes are off. Set META_ADS_WRITES=1 on the server to turn them on.', 'writes_off', 403);
  const adAccount = resolveMetaAdAccount(db, slug);
  if (!adAccount) fail('This store has no Meta ad account saved.', 'no_account');
  const access = metaAccess(slug);
  if (!access) fail('Meta is not connected for this store.', 'not_configured');
  return { adAccount, access };
}

/** Friendly text for the errors people can fix. */
function metaFail(e) {
  if (e instanceof BudgetWriteError) throw e;
  if (e.code === META_NOT_CONNECTED) fail('Meta Ads is not connected in Composio yet.', 'not_configured');
  if ([10, 190, 200, 294].includes(Number(e.metaCode))) fail(`Meta refused: ${String(e.message).slice(0, 200)}`, 'meta_permission', 403);
  throw e;
}

async function readMeta(t, { access, adAccount }, fetchImpl) {
  const o = await metaRequest(access, `/${t.id}`, { params: { fields: `id,name,status,daily_budget,lifetime_budget,account_id${t.level === 'adset' ? ',campaign_id' : ''}` } }, fetchImpl);
  if (!o?.id || String(o.id) !== t.id) fail('This was not found in Meta.', 'not_found', 404);
  if (`act_${String(o.account_id || '')}` !== adAccount) fail('This belongs to a different Meta ad account.', 'wrong_account');
  return o;
}

async function writeMeta(t, { access }, fields, fetchImpl) {
  // Meta checks the change first; nothing is written if it would fail.
  await metaRequest(access, `/${t.id}`, { method: 'POST', body: { ...fields, execution_options: ['validate_only'] } }, fetchImpl);
  await metaRequest(access, `/${t.id}`, { method: 'POST', body: fields }, fetchImpl);
}

async function setMetaBudget(db, t, body, deps) {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const nowIso = deps.nowIso || new Date().toISOString();
  const target = metaTarget(db, t.slug, env);
  const to = round2(Number(body.to_value));
  const recent = db.prepare(
    `SELECT changed_at FROM pnl_change_log WHERE store_slug = ? AND channel = 'meta' AND kind = 'budget' AND source = 'desk-live' AND ext_id LIKE ? ORDER BY changed_at DESC LIMIT 1`,
  ).get(t.slug, `desk-budget:${t.id}:%`);
  if (recent?.changed_at && Date.parse(nowIso) - Date.parse(recent.changed_at) < LIMITS.repeatMinutes * 60000) {
    fail('This budget was just changed. Give it a few minutes.', 'too_soon', 429);
  }
  try {
    const live = await readMeta(t, target, fetchImpl);
    const currency = String((await metaRequest(target.access, `/${target.adAccount}`, { params: { fields: 'currency' } }, fetchImpl))?.currency || '').toUpperCase();
    if (!currency) fail('Meta did not return the ad account currency.', 'no_currency');
    const unit = metaUnit(currency);
    const daily = num(live.daily_budget);
    if (!daily && num(live.lifetime_budget)) fail('Only daily budgets can be changed here. This one has a lifetime budget.', 'not_daily');
    if (!daily) fail(t.level === 'campaign' ? 'The budget is on the ad sets. Open the campaign and change it there.' : 'The budget is on the campaign. Change it there.', 'budget_elsewhere');
    const from = daily / unit;
    checkChange({ resource_name: t.id, amount: from, shared: false, period: 'DAILY' }, to, { maxDaily: metaMaxDaily(env), expectFrom: num(body.expect_from), platform: 'Meta' });
    const minor = Math.round(to * unit);
    await writeMeta(t, target, { daily_budget: minor }, fetchImpl);
    logChange(db, { slug: t.slug, channel: 'meta', kind: 'budget', name: live.name || `#${t.id}`, from, to, note: body.note, extId: `desk-budget:${t.id}:${nowIso}`, nowIso });
    // Meta accepted it. Read back so the page shows what Meta now has, not what we asked for.
    let now = null;
    try { now = num((await readMeta(t, target, fetchImpl)).daily_budget); } catch { /* the write itself succeeded */ }
    const value = now ? now / unit : to;
    patchSaved(db, t, 'budget', value);
    return { ok: true, ...pub(t), name: live.name, from_value: from, to_value: value, currency, verified: now === minor };
  } catch (e) { return metaFail(e); }
}

async function setMetaStatus(db, t, want, body, deps) {
  const fetchImpl = deps.fetchImpl || fetch;
  const nowIso = deps.nowIso || new Date().toISOString();
  const target = metaTarget(db, t.slug, deps.env || process.env);
  try {
    const live = await readMeta(t, target, fetchImpl);
    const from = normStatus(live.status);
    if (from === want) { patchSaved(db, t, 'status', from); fail(`It is already ${want}.`, 'no_change'); }
    if (!['active', 'paused'].includes(from)) fail(`It is ${from} in Meta. Change it there.`, 'bad_state');
    await writeMeta(t, target, { status: want === 'active' ? 'ACTIVE' : 'PAUSED' }, fetchImpl);
    logChange(db, { slug: t.slug, channel: 'meta', kind: want === 'active' ? 'enable' : 'pause', name: live.name || `#${t.id}`, note: `${want === 'active' ? 'Resumed' : 'Paused'} · ${body.note || 'Attribution'}`, extId: `desk-status:${t.id}:${nowIso}`, nowIso });
    let now = want; let verified = false;
    try { now = normStatus((await readMeta(t, target, fetchImpl)).status); verified = now === want; } catch { /* the write itself succeeded */ }
    patchSaved(db, t, 'status', now);
    return { ok: true, ...pub(t), name: live.name, from_status: from, status: now, verified };
  } catch (e) { return metaFail(e); }
}

// ── Google status ────────────────────────────────────────────────────────────

function runGoogleStatus(args, account, fetchImpl) {
  const full = adsToolArgs(args, account);
  if (composioTransport() !== 'mcp') return execute(STATUS_SLUG, full, account, fetchImpl);
  return mcpExecuteTool(STATUS_SLUG, full, {
    fetchImpl, account: account.composio_connected_account_id || undefined, googleadsAccount: account.composio_googleads_account || undefined,
    thought: 'MOAR Attribution: pause or resume one campaign (approved by the operator)',
  });
}

async function setGoogleStatus(db, t, want, body, deps) {
  const env = deps.env || process.env;
  const fetchImpl = deps.fetchImpl || fetch;
  const nowIso = deps.nowIso || new Date().toISOString();
  if (!budgetWritesEnabled(env)) fail('Live Google changes are off. Set GOOGLE_ADS_WRITES=1 on the server to turn them on.', 'writes_off', 403);
  if (!canWriteBudgets(db, t.slug, env)) fail('This store has no Google Ads login saved. Pick it in Ads settings first.', 'not_configured');
  const account = getAccount(db, t.slug);
  const read = async () => {
    const rows = await (deps.searchGaqlImpl || searchGaql)(
      `SELECT campaign.id, campaign.name, campaign.status, campaign.resource_name FROM campaign WHERE campaign.id = ${t.id} LIMIT 1`, account, fetchImpl,
    );
    return rows?.[0]?.campaign || null;
  };
  const live = await read();
  if (!live) fail('This campaign was not found in Google Ads.', 'not_found', 404);
  const from = normStatus(live.status);
  if (from === want) { patchSaved(db, t, 'status', from); fail(`It is already ${want}.`, 'no_change'); }
  if (!['active', 'paused'].includes(from)) fail(`It is ${from} in Google Ads. Change it there.`, 'bad_state');
  const resource = `customers/${digits(account.customer_id)}/campaigns/${t.id}`;
  const args = {
    customer_id: digits(account.customer_id),
    operations: [{ operation_type: 'update', update: { resource_name: resource, status: want === 'active' ? 'enabled' : 'paused' } }],
  };
  const mutate = deps.mutateStatusImpl || ((a) => runGoogleStatus(a, account, fetchImpl));
  await mutate({ ...args, validate_only: true });
  await mutate({ ...args, validate_only: false });
  logChange(db, { slug: t.slug, channel: 'google', kind: want === 'active' ? 'enable' : 'pause', name: live.name || `#${t.id}`, note: `${want === 'active' ? 'Resumed' : 'Paused'} · ${body.note || 'Attribution'}`, extId: `desk-status:${t.id}:${nowIso}`, nowIso });
  let now = want; let verified = false;
  try { now = normStatus((await read())?.status) || want; verified = now === want; } catch { /* the write itself succeeded */ }
  patchSaved(db, t, 'status', now);
  return { ok: true, ...pub(t), name: live.name, from_status: from, status: now, verified };
}

const pub = (t) => ({ store: t.slug, channel: t.channel, level: t.level, id: t.id });

// ── Public ───────────────────────────────────────────────────────────────────

/** body: { store, channel, level?, id, to_value, expect_from?, note? } */
export async function setAdBudget(db, body = {}, deps = {}) {
  const t = parseTarget(body);
  if (t.channel === 'meta') return setMetaBudget(db, t, body, deps);
  const out = await setCampaignBudget(db, {
    store: t.slug, campaign_id: t.id, to_value: body.to_value, expect_from: body.expect_from, note: body.note || 'Attribution',
  }, deps);
  patchSaved(db, t, 'budget', out.to_value);
  return { ...out, ...pub(t), name: out.campaign };
}

/** body: { store, channel, level?, id, status (active or paused), note? } */
export async function setAdStatus(db, body = {}, deps = {}) {
  const t = parseTarget(body);
  const want = String(body.status || '');
  if (want !== 'active' && want !== 'paused') fail('Status must be active or paused.', 'bad_request');
  return t.channel === 'meta' ? setMetaStatus(db, t, want, body, deps) : setGoogleStatus(db, t, want, body, deps);
}
