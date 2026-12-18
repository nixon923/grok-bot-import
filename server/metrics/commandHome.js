// R95 Command Center home: one DB-only payload for the home page.
// Every money number comes from buildCommandSummary (metrics_daily_snapshot), so
// the home page can never disagree with Command Center. Zero external calls.
import { dayInZone } from '../ads/shopify.js';
import { buildCommandSummary, parseCommandQuery } from './commandSummary.js';
import { channelRollups } from './channels.js';
import { dateAdd, daysBetween } from './storeDays.js';
import { computeAlerts } from '../tracking/queue.js';
import { computeSla } from '../cs/inbox.js';

const r2 = (n) => (n == null ? null : Math.round(n * 100) / 100);
const r4 = (n) => (n == null ? null : Math.round(n * 10000) / 10000);
const STALE_MS = 3 * 3600 * 1000;

/** Blended ROAS = Σ net revenue ÷ Σ ad spend (Google + Meta). Spend 0 → null. */
export function blendedRoas(block) {
  if (!block || !(block.ad_cost > 0)) return null;
  return r4((block.revenue_net || 0) / block.ad_cost);
}

/** Blended CAC = ad spend ÷ new customers. 0 new customers → null. */
export function blendedCac(adCost, newCustomers) {
  if (!(newCustomers > 0) || adCost == null) return null;
  return r2(adCost / newCustomers);
}

/** New customers (is_returning = 0) in the store-timezone window, bucketed like channelRollups(). */
export function newCustomers(db, slug, from, to, tz) {
  try {
    const lc = channelRollups(db, slug, from, to, tz).last_click;
    return Object.values(lc).reduce((s, b) => s + (b.new || 0), 0);
  } catch { return 0; }
}

function marketOf(db, slug) {
  try { return db.prepare('SELECT market FROM stores WHERE slug = ?').get(slug)?.market || ''; } catch { return ''; }
}

// ── Google campaign suggestions (read-only; never changes a budget) ─────────

export const ACTION_ORDER = { lower: 0, raise: 1, hold: 2 };

/**
 * Raise / Lower / Hold per Google campaign over the last 7 store days.
 * target = store 7-day blended ROAS; aov = store 7-day AOV (both native currency).
 */
export function campaignActions(db, slug, today, { target, aov }) {
  const from = dateAdd(today, -6);
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT entity_id, date, name, COALESCE(spend_store, spend) AS spend, platform_conv AS conv,
              COALESCE(platform_value_store, platform_value) AS value
       FROM metrics_google_entities_daily
       WHERE store_slug = ? AND level = 'campaign' AND date BETWEEN ? AND ?
       ORDER BY date`,
    ).all(slug, from, today);
  } catch { rows = []; }
  const byId = new Map();
  for (const r of rows) {
    const c = byId.get(r.entity_id) || { id: r.entity_id, name: '', spend: 0, conv: 0, value: 0 };
    c.spend += r.spend || 0;
    c.conv += r.conv || 0;
    c.value += r.value || 0;
    if (r.name) c.name = r.name;
    byId.set(r.entity_id, c);
  }
  const firstSpend = db.prepare(
    `SELECT MIN(date) d FROM metrics_google_entities_daily
     WHERE store_slug = ? AND level = 'campaign' AND entity_id = ? AND COALESCE(spend_store, spend) > 0`,
  );
  const campaigns = [];
  for (const c of byId.values()) {
    if (!(c.spend > 0)) continue;
    const roas = r4(c.value / c.spend);
    let action = 'hold';
    let reason = 'near target';
    const first = firstSpend.get(slug, c.id)?.d || today;
    if (target == null) reason = 'not enough data';
    else if (daysBetween(first, today) <= 3) reason = 'learning';
    // A campaign that spent a full order's worth with no conversions is never "Raise".
    else if (aov > 0 && c.spend >= aov && c.conv <= 0) { action = 'lower'; reason = 'spend ≥ AOV, no conversions'; }
    else if (roas >= 1.2 * target) { action = 'raise'; reason = 'ROAS above target'; }
    else if (roas < 0.8 * target) { action = 'lower'; reason = 'ROAS below target'; }
    campaigns.push({ id: c.id, name: c.name || c.id, action, roas_7d: roas, spend_7d: r2(c.spend), reason });
  }
  campaigns.sort((a, b) => (ACTION_ORDER[a.action] - ACTION_ORDER[b.action]) || (b.spend_7d - a.spend_7d));
  const count = (k) => campaigns.filter((c) => c.action === k).length;
  return { raise: count('raise'), lower: count('lower'), hold: count('hold'), target_roas_7d: target, campaigns };
}

// ── Quick-access "new stuff" timestamps ─────────────────────────────────────

const safe = (fn) => { try { return fn() || null; } catch { return null; } };
const maxIso = (list) => list.filter(Boolean).sort().pop() || null;

export function quickAccess(db, { stores = [], nowMs = Date.now() } = {}) {
  const picks = safe(() => db.prepare(`SELECT MAX(created_at) m FROM pick_items WHERE status = 'open'`).get()?.m);
  const imports = safe(() => db.prepare(
    `SELECT MAX(COALESCE(NULLIF(updated_at, ''), created_at)) m FROM intake_jobs WHERE lane IN ('check', 'doubt', 'ready')`,
  ).get()?.m);
  const support = safe(() => {
    const human = db.prepare(
      `SELECT MAX(MAX(COALESCE(updated_at, ''), COALESCE(last_inbound_at, ''))) m FROM cs_tickets
       WHERE status IN ('drafted', 'needs_info', 'qa_hold', 'escalated')`,
    ).get()?.m || null;
    const open = db.prepare(
      `SELECT t.status, t.sla_due_at, t.last_inbound_at, s.sla_hours FROM cs_tickets t
       LEFT JOIN cs_stores s ON s.store_slug = t.store_slug WHERE t.status NOT IN ('sent', 'closed', 'spam')`,
    ).all();
    const overdue = open
      .filter((r) => computeSla({ status: r.status, due_at: r.sla_due_at, last_inbound_at: r.last_inbound_at }, r.sla_hours, nowMs).state === 'overdue')
      .map((r) => r.sla_due_at || r.last_inbound_at);
    return maxIso([human, ...overdue]);
  });
  // Attribution: stale / failing sync, or a tracking alert in warn (alerts are daily → start of today UTC).
  const attr = [];
  for (const st of stores) {
    const sync = st.sync;
    if (sync?.status === 'error') {
      attr.push(maxIso((sync.jobs || []).filter((j) => j.status === 'error').map((j) => j.ran_at)) || sync.last_ran_at);
    } else if (sync?.status === 'stale' && sync.last_ran_at) {
      attr.push(new Date(new Date(sync.last_ran_at).getTime() + STALE_MS).toISOString());
    }
    const warn = safe(() => computeAlerts(db, st.slug).some((a) => a.state === 'warn'));
    if (warn) attr.push(`${new Date(nowMs).toISOString().slice(0, 10)}T00:00:00.000Z`);
  }
  return {
    picks: { latest_at: picks },
    imports: { latest_at: imports },
    support: { latest_at: support },
    attribution: { latest_at: maxIso(attr) },
  };
}

// ── Payload ─────────────────────────────────────────────────────────────────

function metricBlock(t, roas, cac) {
  return {
    revenue_net: t?.revenue_net ?? 0,
    refunds: t?.refunds ?? 0,
    profit: t?.profit ?? 0,
    ad_cost: t?.ad_cost ?? 0,
    orders: t?.orders ?? 0,
    blended_cac: cac,
    roas,
  };
}

export async function buildCommandHome(db, query = {}, deps = {}) {
  const q = parseCommandQuery(query, db); // validates (400 on bad input)
  const nowIso = typeof deps.nowIso === 'function' ? deps.nowIso() : (deps.nowIso || new Date().toISOString());
  const d = { ...deps, nowIso, buildStoreDays: undefined };
  const base = query.stores ? { stores: query.stores } : {};
  const isToday = q.preset === 'today';
  const main = await buildCommandSummary(db, { ...query, nocache: '1' }, d);
  const p7 = q.preset === '7d' ? main : await buildCommandSummary(db, { ...base, range: '7d', nocache: '1' }, d);
  const p3 = isToday ? await buildCommandSummary(db, { ...base, range: '3d', nocache: '1' }, d) : null;
  const by = (sum) => new Map((sum?.stores || []).filter((s) => !s.error).map((s) => [s.slug, s]));
  const m7 = by(p7);
  const m3 = by(p3);

  const stores = [];
  const newAll = { main: 0, ok: true };
  for (const st of main.stores) {
    if (st.error) { stores.push({ slug: st.slug, error: st.error }); continue; }
    const tz = st.timezone || 'UTC';
    const nat = st.totals.native;
    const s7 = m7.get(st.slug);
    const roas = isToday
      ? { today: blendedRoas(nat), p3d: blendedRoas(m3.get(st.slug)?.totals.native), p7d: blendedRoas(s7?.totals.native) }
      : { range: blendedRoas(nat) };
    const nc = newCustomers(db, st.slug, st.range.from, st.range.to, tz);
    if (main.all.stores_included.includes(st.slug)) newAll.main += nc;
    const today = st.range.today || dayInZone(nowIso, tz);
    const blended7 = blendedRoas(s7?.totals.native);
    const target = blended7 > 0 ? blended7 : null; // no 7-day revenue/spend → not enough data
    const actions = campaignActions(db, st.slug, today, { target, aov: s7?.totals.native?.aov ?? null });
    stores.push({
      slug: st.slug,
      name: st.name,
      currency: st.currency,
      market: marketOf(db, st.slug),
      range: st.range,
      inactive: !((nat.orders || 0) > 0 || (nat.ad_cost || 0) > 0),
      sync: { status: st.sync?.status || 'never', last_ran_at: st.sync?.last_ran_at || null },
      new_customers: nc,
      ...metricBlock(nat, roas, blendedCac(nat.ad_cost, nc)),
      actions,
    });
  }

  const at = main.all.totals;
  const allRoas = isToday
    ? { today: blendedRoas(at), p3d: blendedRoas(p3?.all.totals), p7d: blendedRoas(p7?.all.totals) }
    : { range: blendedRoas(at) };

  return {
    generated_at: nowIso,
    synced_at: main.synced_at,
    range: main.range,
    warnings: main.warnings,
    all: {
      currency: 'USD',
      ...metricBlock(at, allRoas, blendedCac(at.ad_cost, newAll.main)),
      new_customers: newAll.main,
      stores_included: main.all.stores_included,
      bridge: at,
    },
    stores,
    quick_access: quickAccess(db, { stores: main.stores.filter((s) => !s.error), nowMs: new Date(nowIso).getTime() }),
  };
}
