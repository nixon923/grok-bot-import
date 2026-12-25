// Live Google Ads daily-budget changes from the Command Center and Attribution.
// The only budget write to Google Ads, off unless GOOGLE_ADS_WRITES=1. (Pause / resume: adControl.js.)
// One tool is allowed (GOOGLEADS_MUTATE_CAMPAIGN_BUDGETS), one field (amount_micros).
// Every change: reads the live budget first, checks the guards, validates with
// Google (validate_only), then writes, then logs it in pnl_change_log.
import { composioTransport, execute, searchGaql } from './composio.js';
import { mcpExecuteTool, strictComposioGoogleAdsAccount } from './composioMcp.js';
import { adsToolArgs, digits } from './googleAdsArgs.js';
import { getAccount } from './sync.js';
import { dayInZone } from './shopify.js';
import { getStoreConfig } from '../pnl/config.js';

export const WRITE_SLUG = 'GOOGLEADS_MUTATE_CAMPAIGN_BUDGETS';
// Guards: at most double, at most halve, a hard ceiling per day, and no double-taps.
export const LIMITS = Object.freeze({ maxUp: 2, maxDown: 0.5, minDaily: 1, defaultMaxDaily: 1000, repeatMinutes: 10 });

export class BudgetWriteError extends Error {
  constructor(message, code, status = 400) { super(message); this.code = code; this.status = status; }
}
const fail = (m, code, status) => { throw new BudgetWriteError(m, code, status); };

export function budgetWritesEnabled(env = process.env) {
  return ['1', 'true', 'yes'].includes(String(env.GOOGLE_ADS_WRITES || '').trim().toLowerCase());
}
export function maxDailyBudget(env = process.env) {
  const n = Number(env.GOOGLE_ADS_MAX_DAILY_BUDGET);
  return Number.isFinite(n) && n > 0 ? n : LIMITS.defaultMaxDaily;
}

/** Can this store's budgets be changed live? (flag on and a Google login saved for it) */
export function canWriteBudgets(db, slug, env = process.env) {
  if (!budgetWritesEnabled(env)) return false;
  const acct = safeAccount(db, slug);
  return Boolean(acct?.customer_id && acct.enabled && strictComposioGoogleAdsAccount(acct.composio_googleads_account));
}
function safeAccount(db, slug) {
  try { return getAccount(db, slug); } catch { return null; }
}

const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : null; };
const pick = (o, ...keys) => { for (const k of keys) if (o && o[k] != null) return o[k]; return undefined; };

/** Pure: GAQL rows → the campaign's live budget, or null. */
export function readLiveBudget(rows) {
  const r = (rows || [])[0];
  if (!r) return null;
  const c = r.campaign || {};
  const b = r.campaignBudget || r.campaign_budget || {};
  const micros = n(pick(b, 'amountMicros', 'amount_micros'));
  return {
    campaign_id: String(pick(c, 'id') ?? ''),
    name: String(pick(c, 'name') ?? ''),
    status: String(pick(c, 'status') ?? ''),
    resource_name: String(pick(b, 'resourceName', 'resource_name') ?? ''),
    amount: micros == null ? null : micros / 1e6,
    shared: Boolean(pick(b, 'explicitlyShared', 'explicitly_shared')),
    period: String(pick(b, 'period') ?? 'DAILY'),
  };
}

/** Pure guard: throws BudgetWriteError when a change is not allowed. */
export function checkChange(live, to, { maxDaily = LIMITS.defaultMaxDaily, expectFrom = null, platform = 'Google Ads' } = {}) {
  if (!live || !live.resource_name) fail(`This campaign was not found in ${platform}.`, 'not_found', 404);
  if (live.shared) fail('This budget is shared by several campaigns. Change it in Google Ads.', 'shared_budget');
  if (live.period && !/DAILY/i.test(live.period)) fail('Only daily budgets can be changed here.', 'not_daily');
  if (!(live.amount > 0)) fail(`${platform} returned no current budget for this campaign.`, 'no_budget');
  if (!Number.isFinite(to) || to < LIMITS.minDaily) fail(`Enter a daily budget of at least ${LIMITS.minDaily}.`, 'bad_amount');
  if (to > maxDaily) fail(`Above the ${maxDaily}/day ceiling. Change it in ${platform}.`, 'over_ceiling');
  if (to > live.amount * LIMITS.maxUp + 0.005) fail(`At most double in one step (up to ${round2(live.amount * LIMITS.maxUp)}).`, 'too_big');
  if (to < live.amount * LIMITS.maxDown - 0.005) fail(`At most half in one step (down to ${round2(live.amount * LIMITS.maxDown)}). To stop it, pause it.`, 'too_small');
  if (expectFrom != null && Math.abs(expectFrom - live.amount) > Math.max(0.5, live.amount * 0.01)) {
    fail(`The budget in ${platform} is now ${round2(live.amount)}, not ${round2(expectFrom)}. Reload and try again.`, 'stale', 409);
  }
  if (Math.abs(to - live.amount) < 0.005) fail('That is already the budget.', 'no_change');
}
const round2 = (v) => Math.round(v * 100) / 100;

function runWrite(args, account, fetchImpl) {
  const full = adsToolArgs(args, account);
  if (composioTransport() === 'mcp') {
    return mcpExecuteTool(WRITE_SLUG, full, {
      fetchImpl,
      account: account.composio_connected_account_id || undefined,
      googleadsAccount: account.composio_googleads_account || undefined,
      thought: 'MOAR Command Center: change one campaign daily budget (approved by the operator)',
    });
  }
  return execute(WRITE_SLUG, full, account, fetchImpl);
}

/**
 * Change one campaign's daily budget in Google Ads.
 * body: { store, campaign_id, to_value, expect_from?, note? }
 * deps: { searchGaqlImpl, mutateImpl, fetchImpl, env, nowIso }
 */
export async function setCampaignBudget(db, body = {}, deps = {}) {
  const env = deps.env || process.env;
  if (!budgetWritesEnabled(env)) fail('Live budget changes are off. Set GOOGLE_ADS_WRITES=1 on the server to turn them on.', 'writes_off', 403);
  const slug = String(body.store || '').trim();
  const campaignId = digits(body.campaign_id);
  const to = round2(Number(body.to_value));
  if (!slug) fail('Store is required.', 'bad_request');
  if (!campaignId) fail('Campaign id is required.', 'bad_request');

  const account = safeAccount(db, slug);
  if (!account?.customer_id || !account.enabled) fail('This store has no Google Ads account set up.', 'no_account');
  if (!strictComposioGoogleAdsAccount(account.composio_googleads_account)) {
    fail('This store has no Google login saved. Pick it in Ads settings first.', 'not_configured');
  }

  // Double-tap guard: the same campaign changed from the desk a few minutes ago.
  const recent = db.prepare(
    `SELECT changed_at FROM pnl_change_log WHERE store_slug = ? AND channel = 'google' AND kind = 'budget' AND source = 'desk-live' AND ext_id LIKE ? ORDER BY changed_at DESC LIMIT 1`,
  ).get(slug, `desk-budget:${campaignId}:%`);
  const nowIso = deps.nowIso || new Date().toISOString();
  if (recent?.changed_at && Date.parse(nowIso) - Date.parse(recent.changed_at) < LIMITS.repeatMinutes * 60000) {
    fail('This budget was just changed. Give it a few minutes.', 'too_soon', 429);
  }

  const gaql = deps.searchGaqlImpl || searchGaql;
  const rows = await gaql(
    'SELECT campaign.id, campaign.name, campaign.status, campaign_budget.resource_name, campaign_budget.amount_micros, '
    + `campaign_budget.explicitly_shared, campaign_budget.period FROM campaign WHERE campaign.id = ${campaignId} LIMIT 1`,
    account, deps.fetchImpl || fetch,
  );
  const live = readLiveBudget(rows);
  checkChange(live, to, { maxDaily: maxDailyBudget(env), expectFrom: n(body.expect_from) });

  const resource = live.resource_name;
  if (!new RegExp(`^customers/${digits(account.customer_id)}/campaignBudgets/\\d+$`).test(resource)) {
    fail('The budget belongs to a different Ads account.', 'wrong_account');
  }
  const args = {
    customer_id: digits(account.customer_id),
    operations: [{ update: { resource_name: resource, amount_micros: Math.round(to * 1e6) }, update_mask: 'amount_micros' }],
  };
  const mutate = deps.mutateImpl || ((a, opts) => runWrite(a, account, opts.fetchImpl));
  // Google checks the change first; nothing is written if it would fail.
  await mutate({ ...args, validate_only: true }, { fetchImpl: deps.fetchImpl || fetch });
  await mutate({ ...args, validate_only: false }, { fetchImpl: deps.fetchImpl || fetch });

  let tz = 'UTC';
  try { tz = getStoreConfig(slug, db).timezone || 'UTC'; } catch { /* default */ }
  const date = dayInZone(nowIso, tz);
  const note = String(body.note || 'Command Center').slice(0, 300);
  db.prepare(`INSERT INTO pnl_change_log (store_slug, date, channel, kind, campaign, from_value, to_value, note, author, source, ext_id, changed_at, created_at)
    VALUES (?, ?, 'google', 'budget', ?, ?, ?, ?, 'desk', 'desk-live', ?, ?, ?)`)
    .run(slug, date, live.name || `#${campaignId}`, live.amount, to, note, `desk-budget:${campaignId}:${nowIso}`, nowIso, nowIso);

  return {
    ok: true, store: slug, campaign_id: campaignId, campaign: live.name,
    from_value: live.amount, to_value: to, currency: account.ads_currency || 'CAD', date,
  };
}
