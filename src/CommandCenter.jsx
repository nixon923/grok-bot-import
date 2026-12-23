// R95 Command Center home: quick access → All stores → Per store (square cards) → Google campaigns.
// One DB-only request (/api/command/home, built on the /api/command/summary snapshots).
// Budget moves follow the ROAS rule book in server/metrics/budgetRules.js.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { fmtMoney, timeAgo } from './ads/format.js';
import { Banner, DatePill, Icon, Skeleton } from './ui.jsx';
import { RefreshButton, METRICS_REFRESHED } from './RefreshButton.jsx';
import { Flag, GoogleMark, ServerMark } from './brand.jsx';
import { hasNew, sectionSeenAt } from './route.js';

const RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['3d', '3D'], ['7d', '7D'], ['14d', '14D'], ['30d', '30D'], ['mtd', 'MTD'], ['custom', 'Custom']];
const RANGE_IDS = RANGES.map(([id]) => id);
const QUICK = [
  ['picks', 'AI Picks', 'spark', '#picks'],
  ['imports', 'Import', 'radar', '#imports'],
  ['support', 'Customer Support', 'lines', '#support'],
  ['attribution', 'Attribution', 'chart', '#attribution'],
  ['pnl', 'P&L', 'lines', '#pnl'],
];
const MOVE_ORDER = ['hard_cut', 'trim', 'double', 'scale_hard', 'scale_steady', 'wait', 'hold', 'no_data'];
const MOVE_LABEL = { hard_cut: 'Cut', trim: 'Trim', double: 'Double', scale_hard: 'Scale hard', scale_steady: 'Scale', wait: 'Wait', hold: 'Hold', no_data: 'No data' };
const MOVE_TONE = { hard_cut: 'neg', trim: 'warn', double: 'pos', scale_hard: 'pos', scale_steady: 'pos', wait: 'neutral', hold: 'neutral', no_data: 'muted' };
const ACTIONABLE = new Set(['hard_cut', 'trim', 'double', 'scale_hard', 'scale_steady']);

function readLs(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function writeLs(key, value) {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

const fmtX = (v) => (v == null ? '—' : `${Number(v).toFixed(2)}x`);
const fmtR = (v) => (v == null ? '—' : Number(v).toFixed(2));
const fmtPct = (v) => (v == null ? '—' : `${(Number(v) * 100).toFixed(1)}%`);
// Rule-book bands: ≥2.5 scale · 1.9–2.5 hold · 1.5–1.9 trim zone · <1.5 below break-even.
export function roasBand(v) {
  if (v == null) return 'mut';
  if (v >= 2.5) return 'pos';
  if (v >= 1.9) return '';
  if (v >= 1.5) return 'warn';
  return 'neg';
}
// Whole units from 1,000 up keeps cards compact ($1,435 · £12,040); cents below.
const wholeFormats = new Map();
function money(v, cur) {
  if (v == null || !Number.isFinite(Number(v))) return '—';
  if (Math.abs(v) < 1000) return fmtMoney(v, cur);
  if (!wholeFormats.has(cur)) {
    wholeFormats.set(cur, new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol', maximumFractionDigits: 0, minimumFractionDigits: 0 }));
  }
  return wholeFormats.get(cur).format(Number(v));
}
// Daily budgets in the Ads account currency, whole units, explicit symbol (CA$ 200).
const budFormats = new Map();
function budget(v, cur) {
  if (v == null) return '—';
  if (!budFormats.has(cur)) budFormats.set(cur, new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, currencyDisplay: 'symbol', maximumFractionDigits: 0 }));
  return budFormats.get(cur).format(Number(v));
}
const budNum = (v) => Math.round(Number(v)).toLocaleString('en-US');

/** The store's own clock ("9:14 pm"), so "Today" is never ambiguous across time zones. */
function localTime(tz) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date()).toLowerCase(); } catch { return ''; }
}
function clock(iso, tz) {
  try { return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(iso)).toLowerCase(); } catch { return ''; }
}

function QuickTile({ id, label, icon, href, fresh }) {
  return (
    <a className="ch-tile" href={href} aria-label={fresh ? `${label}, new` : label} data-section={id}>
      <Icon name={icon} size={16} />
      <span>{label}</span>
      {fresh ? <i className="ux-dot ch-new" aria-hidden="true" /> : null}
    </a>
  );
}

function Metric({ label, children, sub, tone, title }) {
  return (
    <div className="ch-m" title={title}>
      <small>{label}</small>
      <b className={tone || ''}>{children}</b>
      {sub ? <span className="ch-sub">{sub}</span> : null}
    </div>
  );
}

function MoveChip({ id, change, title }) {
  if (!id) return null;
  return (
    <span className={`ch-move ${MOVE_TONE[id] || 'muted'}`} title={title}>
      {MOVE_LABEL[id] || id}{change && change !== '0%' ? <em>{change}</em> : null}
    </span>
  );
}

/** Google + Server ROAS: day / 3D / 7D for one selected day, or the range average for several. */
function RoasGrid({ google, server, mode, compact }) {
  const keys = mode === 'range' ? ['range'] : ['d1', 'd3', 'd7'];
  const heads = mode === 'range' ? ['Avg'] : ['Day', '3D', '7D'];
  return (
    <div className={`ch-roas${compact ? ' compact' : ''}${mode === 'range' ? ' range' : ''}`} role="table" aria-label="ROAS">
      <span className="h" role="columnheader">ROAS</span>
      {heads.map((h) => <span key={h} className="h num" role="columnheader">{h}</span>)}
      <span className="src" role="rowheader"><GoogleMark size={13} /><span>Google</span></span>
      {keys.map((k) => <b key={k} className={`num ${roasBand(google?.[k])}`}>{fmtR(google?.[k])}</b>)}
      <span className="src" role="rowheader"><ServerMark size={13} /><span>Server</span></span>
      {keys.map((k) => <b key={k} className={`num ${roasBand(server?.[k])}`}>{fmtR(server?.[k])}</b>)}
    </div>
  );
}

function Bridge({ t }) {
  const f = (v) => fmtMoney(v, 'USD'); // the bridge reconciles to the cent
  const rows = [
    ['Gross sales', t.gross], ['− Discounts', t.discounts], ['− Refunds', t.refunds], ['− Chargebacks', t.chargebacks],
    ['= Net revenue', t.revenue_net, true],
    [`− COGS${t.cogs_is_estimate ? ' (est.)' : ''}`, t.cogs], [`− Payment fees${t.fees_is_estimate ? ' (est.)' : ''}`, t.fees],
    ['− Google spend', t.google_spend], ['− Meta spend', t.meta_spend], ['− Media buyer fee', t.mb_fee], ['− Chargeback fees', t.chargeback_fees],
    ['= Net profit', t.profit, true],
  ];
  return (
    <dl className="cc-kv ch-bridge">
      {rows.map(([k, v, total]) => (
        <div key={k} className={total ? 'cc-total' : ''}><dt>{k}</dt><dd className={total && v < 0 ? 'cc-neg' : ''}>{f(v)}</dd></div>
      ))}
    </dl>
  );
}

const CPA_TITLE = 'CPA = ad spend ÷ Shopify orders. Blended CAC = ad spend ÷ new customers (tracked new-customer share × all orders).';

function blendedSub(roas) {
  if (!roas || !('today' in roas)) return 'Range avg';
  return <><span>3D {fmtX(roas.p3d)}</span><span>7D {fmtX(roas.p7d)}</span></>;
}
const blendedMain = (roas) => fmtX(roas ? ('today' in roas ? roas.today : roas.range) : null);

function AllStores({ all, bridge, onBridge }) {
  const profitTone = all.profit < 0 ? 'neg' : all.profit > 0 ? 'pos' : '';
  return (
    <section className="ch-all">
      <header>
        <b>All stores</b><span className="ch-cur">USD</span>
        <MoveCounts counts={all.campaign_moves} label="Campaigns" />
      </header>
      <div className="ch-all-body">
        <div className="ch-metrics">
          <Metric label="Revenue" sub={`Refunds ${money(all.refunds, 'USD')} · ${fmtPct(all.refund_pct)}`}>{money(all.revenue_net, 'USD')}</Metric>
          <Metric label="Net Profit" tone={profitTone} sub={`Margin ${fmtPct(all.margin_pct)}`}>
            <button type="button" className="ch-plain" aria-expanded={bridge} title="Profit bridge" onClick={onBridge}>{money(all.profit, 'USD')}</button>
          </Metric>
          <Metric label="Ad Spend" sub={`${fmtPct(all.ad_pct)} of revenue`}>{money(all.ad_cost, 'USD')}</Metric>
          <Metric label="Blended ROAS" sub={blendedSub(all.roas)}>{blendedMain(all.roas)}</Metric>
          <Metric label="CPA" title={CPA_TITLE} sub={`Blended CAC ${money(all.blended_cac, 'USD')}`}>{money(all.cpa, 'USD')}</Metric>
        </div>
        <RoasGrid google={all.google_roas} server={all.server_roas} mode={all.roas_mode} />
      </div>
      {bridge && all.bridge ? <Bridge t={all.bridge} /> : null}
    </section>
  );
}

function MoveCounts({ counts, label }) {
  const list = MOVE_ORDER.filter((k) => counts?.[k] && ACTIONABLE.has(k));
  if (!list.length) return null;
  return (
    <a className="ch-movecounts" href="#command" onClick={(e) => { e.preventDefault(); document.getElementById('ch-campaigns')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}>
      <span className="lbl">{label}</span>
      {list.map((k) => <span key={k} className={`ch-move ${MOVE_TONE[k]}`}>{MOVE_LABEL[k]} {counts[k]}</span>)}
    </a>
  );
}

function openAttribution(slug) {
  writeLs('at.store', slug);
  window.location.hash = '#attribution';
}

function StoreCard({ s }) {
  if (s.error) return <section className="ch-card ch-card-err"><header><b>{s.slug}</b></header><p>{s.error}</p></section>;
  const syncBad = s.sync?.status === 'stale' || s.sync?.status === 'error';
  const profitTone = s.profit < 0 ? 'neg' : s.profit > 0 ? 'pos' : '';
  const actions = (s.campaigns || []).filter((c) => ACTIONABLE.has(c.move.id)).length;
  const b = s.budget;
  return (
    <section className="ch-card">
      <header>
        <Flag code={s.market} size={12} />
        <button type="button" className="ch-plain ch-store" onClick={() => openAttribution(s.slug)} title="Open attribution">{s.name}</button>
        <span className="ch-clock" title={`Store day: ${s.timezone}`}>{localTime(s.timezone)}</span>
        {syncBad ? <i className={`ux-dot ch-sync ${s.sync.status}`} title={`Sync ${s.sync.status}${s.sync.last_ran_at ? ` · ${timeAgo(s.sync.last_ran_at)}` : ''}`} /> : null}
        {b ? <span className="ch-card-move"><MoveChip id={b.id} change={b.change} title={`${b.reason}${b.basis ? ` · ${b.basis} ROAS` : ''}`} /></span> : null}
      </header>
      <div className="ch-hero">
        <Metric label="Revenue" sub={`Refunds ${fmtPct(s.refund_pct)}`}>{money(s.revenue_net, s.currency)}</Metric>
        <Metric label="Net Profit" tone={profitTone} sub={`Margin ${fmtPct(s.margin_pct)}`}>{money(s.profit, s.currency)}</Metric>
      </div>
      <div className="ch-small">
        <Metric label="Ad Spend" sub={fmtPct(s.ad_pct)}>{money(s.ad_cost, s.currency)}</Metric>
        <Metric label="Blended ROAS" sub={'today' in (s.roas || {}) ? 'day' : 'avg'}>{blendedMain(s.roas)}</Metric>
        <Metric label="CPA" title={CPA_TITLE} sub={`${s.orders || 0} orders`}>{money(s.cpa, s.currency)}</Metric>
      </div>
      <RoasGrid google={s.google_roas} server={s.server_roas} mode={s.roas_mode} compact />
      {s.live ? (
        <p className="ch-live" title="Paid orders received by Shopify webhook since the last sync. Not yet in the numbers above.">
          <i className="ux-dot" />+{s.live.orders} {s.live.orders === 1 ? 'order' : 'orders'} · +{money(s.live.revenue, s.currency)} since {clock(s.live.since, s.timezone)}
        </p>
      ) : null}
      {s.campaigns?.length ? (
        <button type="button" className="ch-card-foot" onClick={() => document.getElementById('ch-campaigns')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
          <GoogleMark size={12} />
          <span>{s.campaigns.length} {s.campaigns.length === 1 ? 'campaign' : 'campaigns'}</span>
          <span className={actions ? 'act' : 'calm'}>{actions ? `${actions} to change` : 'all hold'}</span>
          <Icon name="chevron-right" size={10} />
        </button>
      ) : null}
    </section>
  );
}

/** Every Google campaign of every store, worst first: one place to apply budget changes. */
function Campaigns({ stores }) {
  const [filter, setFilter] = useState(() => (readLs('cc.camp', 'act') === 'all' ? 'all' : 'act'));
  const rows = useMemo(() => {
    const out = [];
    for (const s of stores) {
      if (s.error) continue;
      for (const c of s.campaigns || []) out.push({ ...c, store: s });
    }
    return out.sort((a, b) => MOVE_ORDER.indexOf(a.move.id) - MOVE_ORDER.indexOf(b.move.id) || (b.spend_7d || 0) - (a.spend_7d || 0));
  }, [stores]);
  const act = rows.filter((r) => ACTIONABLE.has(r.move.id));
  const shown = filter === 'all' ? rows : act;
  const pick = (v) => { setFilter(v); writeLs('cc.camp', v); };
  return (
    <section className="ch-camps" id="ch-campaigns">
      <header>
        <GoogleMark size={14} />
        <b>Google campaigns</b>
        <span className="ch-camps-n">{act.length ? `${act.length} to change` : 'Nothing to change'}</span>
        <div className="ch-seg" role="group" aria-label="Campaign filter">
          <button type="button" className={filter === 'act' ? 'on' : ''} aria-pressed={filter === 'act'} onClick={() => pick('act')}>To change</button>
          <button type="button" className={filter === 'all' ? 'on' : ''} aria-pressed={filter === 'all'} onClick={() => pick('all')}>All {rows.length}</button>
        </div>
      </header>
      {shown.length ? (
        <div className="ch-camp-list" role="table">
          <div className="ch-camp ch-camp-h" role="row">
            <span>Campaign</span><span>Move</span><span className="num">Budget/day</span>
            <span className="num">Day</span><span className="num">3D</span><span className="num">7D</span>
            <span className="num">Spend</span><span className="num">CPC</span>
          </div>
          {shown.map((c) => {
            const bud = c.budget;
            return (
              <div key={`${c.store.slug}:${c.id}`} className="ch-camp" role="row" title={c.move.reason}>
                <span className="who">
                  <Flag code={c.store.market} size={10} />
                  <span className="st">{c.store.name}</span>
                  <span className="nm">{c.name}</span>
                </span>
                <span className="mv"><MoveChip id={c.move.id} change={c.move.change} /></span>
                <span className="num bud">
                  {bud ? (
                    <>
                      {budget(bud.value, bud.currency)}
                      {bud.to ? <em> → {bud.to[0] === bud.to[1] ? budNum(bud.to[0]) : `${budNum(bud.to[0])}–${budNum(bud.to[1])}`}</em> : null}
                    </>
                  ) : <span className="mut" title="No budget change logged yet (P&L change log)">—</span>}
                </span>
                <b className={`num r1 ${roasBand(c.roas.d1)}`}><i>Day </i>{fmtR(c.roas.d1)}</b>
                <b className={`num r3 ${roasBand(c.roas.d3)}`}><i>3D </i>{fmtR(c.roas.d3)}</b>
                <b className={`num r7 ${roasBand(c.roas.d7)}`}><i>7D </i>{fmtR(c.roas.d7)}</b>
                <span className="num sp"><i>Spend </i>{money(c.spend_d1, c.store.currency)}</span>
                <span className="num cpc"><i>CPC </i>{c.cpc_usd == null ? '—' : `$${c.cpc_usd.toFixed(2)}`}</span>
              </div>
            );
          })}
        </div>
      ) : <div className="cc-empty">{rows.length ? 'Every campaign is on hold. Nothing to change.' : 'No Google campaigns with spend in the last 7 days.'}</div>}
      <RuleBook />
    </section>
  );
}

const RULE_ROWS = [
  ['scale_hard', '+50–100%/day', '3D ≥ 3.3 and 7D ≥ 2.5'],
  ['scale_steady', '+20–30% every 2–3 days', '3D 2.5–3.2 and 7D ≥ 2.4'],
  ['hold', 'collect profit', '3D 1.9–2.4 and 7D ≥ 2.0'],
  ['trim', '−25–30%', '3D < 1.8 and 7D < 2.0'],
  ['hard_cut', '−50% or kill', '3D < 1.5, or 7D < 1.2 after 5–7 days'],
  ['double', '+100%', 'Day spend < $150, Day > 3.0, CPC ≤ $0.65 · twice in a row → double again'],
  ['wait', '0%', '3 days between changes unless outlier momentum'],
];

function RuleBook() {
  return (
    <details className="ch-rules">
      <summary>Rule book · campaigns use Google ROAS · store chip uses Server ROAS</summary>
      <ul>
        {RULE_ROWS.map(([id, change, when]) => (
          <li key={id}><MoveChip id={id} /><span className="chg">{change}</span><span className="when">{when}</span></li>
        ))}
      </ul>
    </details>
  );
}

function SkeletonHome() {
  const block = (n) => [...Array(n)].map((_, i) => <div key={i} className="ch-m"><Skeleton w="50%" h={10} /><Skeleton w="70%" h={20} style={{ marginTop: 6 }} /></div>);
  return (
    <>
      <section className="ch-all"><header><b>All stores</b></header><div className="ch-metrics">{block(5)}</div></section>
      <p className="ch-label">Per store</p>
      <div className="ch-grid">{[0, 1, 2, 3].map((i) => <section key={i} className="ch-card"><header><Skeleton w="40%" h={12} /></header><div className="ch-hero">{block(2)}</div></section>)}</div>
    </>
  );
}

export function CommandCenter() {
  const [range, setRange] = useState(() => {
    const v = readLs('cc.range', 'today');
    return RANGE_IDS.includes(v) && v !== 'custom' ? v : 'today';
  });
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [showInactive, setShowInactive] = useState(false);
  const [bridge, setBridge] = useState(false);
  const [, setTick] = useState(0);
  const seq = useRef(0);
  const lastLoad = useRef(0);
  const loadRef = useRef(null);

  // Previous data stays on screen while it reloads.
  const load = useCallback(async () => {
    const id = ++seq.current;
    const qs = new URLSearchParams();
    if (range === 'custom') {
      if (!from || !to) return;
      qs.set('from', from); qs.set('to', to);
    } else qs.set('range', range);
    setLoading(true);
    try {
      const res = await api(`/api/command/home?${qs}`);
      if (id !== seq.current) return;
      setData(res); setError(''); lastLoad.current = Date.now();
    } catch (e) {
      if (id === seq.current) setError(e.message || String(e));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [range, from, to]);
  loadRef.current = load;

  useEffect(() => { load(); }, [load]);

  // No auto-reload loop: labels tick; a stale tab re-reads on focus; any Refresh reloads.
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 30000);
    const onVis = () => {
      if (!document.hidden && Date.now() - lastLoad.current > 5 * 60000) loadRef.current();
    };
    const onRefreshed = () => loadRef.current();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener(METRICS_REFRESHED, onRefreshed);
    return () => {
      clearInterval(iv);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener(METRICS_REFRESHED, onRefreshed);
    };
  }, []);

  const pickRange = (id) => {
    setRange(id);
    if (id !== 'custom') writeLs('cc.range', id);
  };

  const qa = data?.quick_access || {};
  const stores = data?.stores || [];
  const inactive = stores.filter((s) => !s.error && s.inactive);
  const shown = stores.filter((s) => s.error || showInactive || !s.inactive);

  return (
    <div className={`hub-page cc ch${loading && data ? ' cc-updating' : ''}`}>
      <div className="cc-toolbar">
        <div className="cc-tl">
          <DatePill
            value={range}
            presets={RANGES}
            onChange={pickRange}
            custom={{ from, to, onApply: (f, t) => { setFrom(f); setTo(t); setRange('custom'); } }}
          />
        </div>
        <div className="cc-tr">
          {/* R101: the one Refresh, shared by every metrics page; POSTs /api/metrics/refresh for all stores. */}
          <RefreshButton syncedAt={data?.synced_at} onDone={() => loadRef.current()} onError={setError} />
        </div>
      </div>
      {error ? <Banner kind="bad">{error}</Banner> : null}

      <div className="ch-quick" role="navigation" aria-label="Quick access">
        {QUICK.map(([id, label, icon, href]) => (
          <QuickTile key={id} id={id} label={label} icon={icon} href={href} fresh={hasNew(qa[id]?.latest_at, sectionSeenAt(id))} />
        ))}
      </div>

      {!data ? <SkeletonHome /> : (
        <>
          <AllStores all={data.all} bridge={bridge} onBridge={() => setBridge((v) => !v)} />

          <div className="ch-label">
            <span>Per store</span>
            {inactive.length ? (
              <button type="button" className="cc-link" onClick={() => setShowInactive((v) => !v)}>
                {showInactive ? 'Hide inactive' : `Show inactive (${inactive.length})`}
              </button>
            ) : null}
          </div>
          {shown.length ? (
            <div className="ch-grid">{shown.map((s) => <StoreCard key={s.slug} s={s} />)}</div>
          ) : <div className="cc-empty">No store activity in this range.</div>}

          <Campaigns stores={stores} />
        </>
      )}
    </div>
  );
}
