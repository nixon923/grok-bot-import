// R95 Command Center home: quick access → All stores → Decisions (table) / Per store (cards).
// ROAS rule book (server/metrics/budgetRules.js): one budget move per store.
// One DB-only request (/api/command/home, built on the /api/command/summary snapshots).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { fmtMoney, timeAgo } from './ads/format.js';
import { Banner, DatePill, Icon, Skeleton } from './ui.jsx';
import { RefreshButton, METRICS_REFRESHED } from './RefreshButton.jsx';
import { flagFor } from './flags.js';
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
const ACTION_TEXT = { raise: 'Raise', lower: 'Lower', hold: 'Hold' };
const MAX_CAMPAIGNS = 5;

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
const fmtDay = (iso) => {
  const d = new Date(`${iso}T12:00:00Z`);
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
};
const MOVE_ORDER = ['hard_cut', 'trim', 'double', 'scale_hard', 'scale_steady', 'wait', 'hold', 'no_data'];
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

function QuickTile({ id, label, icon, href, fresh }) {
  return (
    <a className="ch-tile" href={href} aria-label={fresh ? `${label}, new` : label} data-section={id}>
      <Icon name={icon} size={16} />
      <span>{label}</span>
      {fresh ? <i className="ux-dot ch-new" aria-hidden="true" /> : null}
    </a>
  );
}

function Metric({ label, children, sub, tone }) {
  return (
    <div className="ch-m">
      <small>{label}</small>
      <b className={tone || ''}>{children}</b>
      {sub ? <span className="ch-sub">{sub}</span> : null}
    </div>
  );
}

function Roas({ roas }) {
  if (!roas) return <Metric label="Blended ROAS">—</Metric>;
  if (!('today' in roas)) return <Metric label="Blended ROAS">{fmtX(roas.range)}</Metric>;
  return (
    <Metric label="Blended ROAS" sub={<><span>3D {fmtX(roas.p3d)}</span><span>7D {fmtX(roas.p7d)}</span></>}>
      {fmtX(roas.today)}
    </Metric>
  );
}

function Metrics({ m, cur, onProfit, profitOpen }) {
  const profitTone = m.profit < 0 ? 'neg' : m.profit > 0 ? 'pos' : '';
  const profit = money(m.profit, cur);
  const cacTitle = 'CPA = ad spend ÷ Shopify orders. CAC = ad spend ÷ new customers (tracked new-customer share × orders).';
  return (
    <div className="ch-metrics">
      <Metric label="Revenue" sub={`Refunds ${money(m.refunds, cur)} · ${fmtPct(m.refund_pct)}`}>{money(m.revenue_net, cur)}</Metric>
      <Metric label="Net Profit" tone={profitTone} sub={`Margin ${fmtPct(m.margin_pct)}`}>
        {onProfit ? <button type="button" className="ch-plain" aria-expanded={profitOpen} title="Profit bridge" onClick={onProfit}>{profit}</button> : profit}
      </Metric>
      <Roas roas={m.roas} />
      <div className="ch-m" title={cacTitle}>
        <small>CPA</small>
        <b>{money(m.cpa, cur)}</b>
        <span className="ch-sub">Blended CAC {money(m.blended_cac, cur)} · {m.orders || 0} orders</span>
      </div>
      <Metric label="Ad Spend" sub={`${fmtPct(m.ad_pct)} of revenue`}>{money(m.ad_cost, cur)}</Metric>
    </div>
  );
}

function MoveChip({ b, full }) {
  if (!b) return null;
  return (
    <span className={`ch-move ${b.tone}`} title={`${b.label} ${b.change} · ${b.reason}${b.basis ? ` · basis ${b.basis} ROAS` : ''}`}>
      {b.label}{full && b.change && b.change !== '0%' ? <em>{b.change}</em> : null}
    </span>
  );
}

function RoasTriple({ w }) {
  return (
    <>
      {['d1', 'd3', 'd7'].map((k) => <td key={k} className={`num ${roasBand(w?.[k])}`}>{fmtR(w?.[k])}</td>)}
    </>
  );
}

/** Two rows, Google and Server ROAS × 1D / 3D / 7D (today's windows). */
function RoasStrip({ g, sv, cpc }) {
  return (
    <table className="ch-strip">
      <thead><tr><th /><th>1D</th><th>3D</th><th>7D</th></tr></thead>
      <tbody>
        <tr><th>Google</th><RoasTriple w={g} /></tr>
        <tr><th>Server</th><RoasTriple w={sv} /></tr>
      </tbody>
      {cpc != null ? <caption>CPC ${Number(cpc).toFixed(2)}</caption> : null}
    </table>
  );
}

/** Every day: spend, CPC, Google + Server ROAS for that day, 3d and 7d, profit. */
function DaysTable({ days, cur }) {
  if (!days?.length) return <p className="ch-days-empty">No days yet.</p>;
  return (
    <div className="ch-days-wrap">
      <table className="ch-days">
        <thead>
          <tr><th rowSpan={2}>Day</th><th rowSpan={2} className="num">Spend</th><th rowSpan={2} className="num">CPC $</th><th colSpan={3} className="grp">Google ROAS</th><th colSpan={3} className="grp">Server ROAS</th><th rowSpan={2} className="num">Profit</th><th rowSpan={2} className="num">Margin</th></tr>
          <tr><th className="num">1D</th><th className="num">3D</th><th className="num">7D</th><th className="num">1D</th><th className="num">3D</th><th className="num">7D</th></tr>
        </thead>
        <tbody>
          {days.map((d) => (
            <tr key={d.date} className={d.has_data ? '' : 'mut'}>
              <td>{fmtDay(d.date)}{d.provisional ? <i className="ch-prov" title="Provisional — today or still settling">·</i> : null}</td>
              <td className="num">{money(d.google_spend, cur)}</td>
              <td className="num">{d.cpc_usd == null ? '—' : d.cpc_usd.toFixed(2)}</td>
              <RoasTriple w={d.google} />
              <RoasTriple w={d.server} />
              <td className={`num ${d.profit < 0 ? 'neg' : d.profit > 0 ? 'pos' : ''}`}>{money(d.profit, cur)}</td>
              <td className="num">{fmtPct(d.margin_pct)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const RULE_ROWS = [
  ['pos', 'Scale hard', '+50–100%/day', '3D ≥ 3.3 and 7D ≥ 2.5'],
  ['pos', 'Scale', '+20–30% every 2–3 days', '3D 2.5–3.2 and 7D ≥ 2.4'],
  ['neutral', 'Hold', 'collect profit', '3D 1.9–2.4 and 7D ≥ 2.0'],
  ['warn', 'Trim', '−25–30%', '3D < 1.8 and 7D < 2.0'],
  ['neg', 'Cut', '−50% or kill', '3D < 1.5, or 7D < 1.2 after 5–7 days'],
  ['pos', 'Double', '+100%', 'Day spend < $150, 1D > 3.0, CPC ≤ $0.65; twice in a row → double again'],
  ['neutral', 'Wait', '0%', '3 days between changes unless outlier momentum'],
];

function RuleBook() {
  return (
    <details className="ch-rules">
      <summary>Rule book · Server ROAS (Google ROAS when server is missing)</summary>
      <ul>
        {RULE_ROWS.map(([tone, label, change, when]) => (
          <li key={label}><span className={`ch-move ${tone}`}>{label}</span><span className="chg">{change}</span><span className="when">{when}</span></li>
        ))}
      </ul>
    </details>
  );
}

function MoveCounts({ moves }) {
  const list = MOVE_ORDER.filter((k) => moves?.[k]);
  if (!list.length) return null;
  const LABEL = { hard_cut: 'Cut', trim: 'Trim', double: 'Double', scale_hard: 'Scale hard', scale_steady: 'Scale', wait: 'Wait', hold: 'Hold', no_data: 'No data' };
  const TONE = { hard_cut: 'neg', trim: 'warn', double: 'pos', scale_hard: 'pos', scale_steady: 'pos', wait: 'neutral', hold: 'neutral', no_data: 'muted' };
  return (
    <span className="ch-movecounts" aria-label="Budget moves">
      {list.map((k) => <span key={k} className={`ch-move ${TONE[k]}`}>{LABEL[k]} {moves[k]}</span>)}
    </span>
  );
}

/** CFO table: one row per store, worst moves first. Click a row for every day. */
function DecisionTable({ stores }) {
  const [open, setOpen] = useState(() => new Set());
  const toggle = (slug) => setOpen((prev) => { const n = new Set(prev); if (n.has(slug)) n.delete(slug); else n.add(slug); return n; });
  const rank = (s) => (s.error ? -1 : MOVE_ORDER.indexOf(s.budget?.id ?? 'no_data'));
  const rows = [...stores].sort((a, b) => rank(a) - rank(b) || (b.ad_cost || 0) - (a.ad_cost || 0));
  return (
    <div className="ch-table-wrap">
      <table className="ch-table">
        <thead>
          <tr>
            <th rowSpan={2}>Store</th><th rowSpan={2}>Move</th>
            <th rowSpan={2} className="num">Revenue</th><th rowSpan={2} className="num">Profit</th><th rowSpan={2} className="num">Margin</th>
            <th rowSpan={2} className="num">Spend</th><th rowSpan={2} className="num">CPA</th>
            <th colSpan={3} className="grp">Google ROAS</th><th colSpan={3} className="grp">Server ROAS</th>
            <th rowSpan={2} className="num">CPC $</th>
          </tr>
          <tr><th className="num">1D</th><th className="num">3D</th><th className="num">7D</th><th className="num">1D</th><th className="num">3D</th><th className="num">7D</th></tr>
        </thead>
        <tbody>
          {rows.map((s) => {
            if (s.error) return <tr key={s.slug} className="err"><td>{s.slug}</td><td colSpan={14}>{s.error}</td></tr>;
            const isOpen = open.has(s.slug);
            const flag = flagFor(s.market);
            const syncBad = s.sync?.status === 'stale' || s.sync?.status === 'error';
            return [
              <tr key={s.slug} className={`ch-tr${isOpen ? ' open' : ''}`} onClick={() => toggle(s.slug)} aria-expanded={isOpen}>
                <td className="store"><span className="cell">
                  <span className={`sb-chev${isOpen ? ' open' : ''}`}><Icon name="chevron-right" size={10} /></span>
                  {flag ? <span className="ch-flag" aria-label={s.market} title={s.market}>{flag}</span> : null}
                  <span className="nm">{s.name}</span>
                  <span className="ch-cur">{s.currency}</span>
                  {syncBad ? <i className={`ux-dot ch-sync ${s.sync.status}`} title={`Sync ${s.sync.status}`} /> : null}
                </span></td>
                <td><MoveChip b={s.budget} full /></td>
                <td className="num">{money(s.revenue_net, s.currency)}</td>
                <td className={`num ${s.profit < 0 ? 'neg' : s.profit > 0 ? 'pos' : ''}`}>{money(s.profit, s.currency)}</td>
                <td className="num">{fmtPct(s.margin_pct)}</td>
                <td className="num">{money(s.ad_cost, s.currency)}</td>
                <td className="num">{money(s.cpa, s.currency)}</td>
                <RoasTriple w={s.google_roas} />
                <RoasTriple w={s.server_roas} />
                <td className="num">{s.cpc_usd == null ? '—' : s.cpc_usd.toFixed(2)}</td>
              </tr>,
              isOpen ? (
                <tr key={`${s.slug}:d`} className="detail">
                  <td colSpan={15}>
                    {s.budget ? <p className="ch-why"><MoveChip b={s.budget} full /> {s.budget.reason}{s.budget.basis ? ` · ${s.budget.basis} ROAS` : ''}</p> : null}
                    <DaysTable days={s.days} cur={s.currency} />
                    <button type="button" className="cc-link" onClick={(e) => { e.stopPropagation(); openAttribution(s.slug); }}>Open attribution →</button>
                  </td>
                </tr>
              ) : null,
            ];
          })}
        </tbody>
      </table>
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

function Actions({ actions }) {
  const [open, setOpen] = useState(false);
  if (!actions?.campaigns?.length) return null;
  const list = actions.campaigns.slice(0, MAX_CAMPAIGNS);
  const more = actions.campaigns.length - list.length;
  return (
    <div className="ch-actions">
      <button type="button" className="ch-act-sum" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="ch-act-label">Suggestions</span>
        <span className="ch-act-counts">
          {actions.raise ? <span className="raise">Raise {actions.raise}</span> : null}
          {actions.lower ? <span className="lower">Lower {actions.lower}</span> : null}
          {actions.hold ? <span className="hold">Hold {actions.hold}</span> : null}
        </span>
        <span className={`sb-chev${open ? ' open' : ''}`}><Icon name="chevron-right" size={10} /></span>
      </button>
      {open ? (
        <ul className="ch-act-list">
          {list.map((c) => (
            <li key={c.id} title={c.reason}>
              <span className="ch-act-name">{c.name}</span>
              <span className={`ch-chip ${c.action}`}>{ACTION_TEXT[c.action]}{c.action === 'hold' ? null : <span className="ch-chip-x"> budget</span>}</span>
              <span className="ch-act-roas">7d {fmtX(c.roas_7d)}</span>
            </li>
          ))}
          {more > 0 ? <li className="ch-act-more">＋{more} more</li> : null}
        </ul>
      ) : null}
    </div>
  );
}

function openAttribution(slug) {
  writeLs('at.store', slug);
  window.location.hash = '#attribution';
}

function StoreCard({ s }) {
  if (s.error) return <section className="ch-card ch-card-err"><header><b>{s.slug}</b></header><p>{s.error}</p></section>;
  const flag = flagFor(s.market);
  const syncBad = s.sync?.status === 'stale' || s.sync?.status === 'error';
  return (
    <section className="ch-card">
      <header>
        {flag ? <span className="ch-flag" aria-label={s.market}>{flag}</span> : null}
        <button type="button" className="ch-plain ch-store" onClick={() => openAttribution(s.slug)}>{s.name}</button>
        {syncBad ? <i className={`ux-dot ch-sync ${s.sync.status}`} title={`Sync ${s.sync.status}${s.sync.last_ran_at ? ` · ${timeAgo(s.sync.last_ran_at)}` : ''}`} /> : null}
        <span className="ch-card-move"><MoveChip b={s.budget} full /></span>
      </header>
      <Metrics m={s} cur={s.currency} />
      <RoasStrip g={s.google_roas} sv={s.server_roas} cpc={s.cpc_usd} />
      <details className="ch-card-days">
        <summary>Every day</summary>
        <DaysTable days={s.days} cur={s.currency} />
      </details>
      <Actions actions={s.actions} />
    </section>
  );
}

function SkeletonHome() {
  const block = (n) => [...Array(n)].map((_, i) => <div key={i} className="ch-m"><Skeleton w="50%" h={10} /><Skeleton w="70%" h={20} style={{ marginTop: 6 }} /></div>);
  return (
    <>
      <section className="ch-all"><header><b>All stores</b></header><div className="ch-metrics">{block(5)}</div></section>
      <p className="ch-label">Per store</p>
      <div className="ch-grid">{[0, 1, 2, 3].map((i) => <section key={i} className="ch-card"><header><Skeleton w="40%" h={12} /></header><div className="ch-metrics">{block(5)}</div></section>)}</div>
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
  const [view, setView] = useState(() => (readLs('cc.view', 'table') === 'cards' ? 'cards' : 'table'));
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

  // No auto-reload loop: the "Synced" label ticks; a stale tab re-reads on focus.
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 30000);
    const onVis = () => {
      if (!document.hidden && Date.now() - lastLoad.current > 5 * 60000) loadRef.current();
    };
    // Any Refresh (this page, Attribution, the notifications bell) reloads this page.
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
          <div className="ch-seg" role="group" aria-label="View">
            {[['table', 'Table'], ['cards', 'Cards']].map(([id, label]) => (
              <button key={id} type="button" aria-pressed={view === id} className={view === id ? 'on' : ''} onClick={() => { setView(id); writeLs('cc.view', id); }}>{label}</button>
            ))}
          </div>
          {/* R101: shared with Attribution; POSTs /api/metrics/refresh for all stores. */}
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
          <section className="ch-all">
            <header><b>All stores</b><span className="ch-cur">USD</span><MoveCounts moves={data.all.moves} /></header>
            <Metrics m={data.all} cur="USD" onProfit={() => setBridge((v) => !v)} profitOpen={bridge} />
            {bridge && data.all.bridge ? <Bridge t={data.all.bridge} /> : null}
            <RuleBook />
          </section>

          <div className="ch-label">
            <span>{view === 'table' ? 'Decisions' : 'Per store'}</span>
            {inactive.length ? (
              <button type="button" className="cc-link" onClick={() => setShowInactive((v) => !v)}>
                {showInactive ? 'Hide inactive' : `Show inactive (${inactive.length})`}
              </button>
            ) : null}
          </div>
          {shown.length ? (
            view === 'table'
              ? <DecisionTable stores={shown} />
              : <div className="ch-grid">{shown.map((s) => <StoreCard key={s.slug} s={s} />)}</div>
          ) : <div className="cc-empty">No store activity in this range.</div>}
        </>
      )}
    </div>
  );
}
