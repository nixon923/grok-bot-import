// R95 Command Center home: quick access → All stores → Per store.
// One DB-only request (/api/command/home, built on the /api/command/summary snapshots).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { fmtMoney, timeAgo } from './ads/format.js';
import { Banner, DatePill, Icon, IconButton, Skeleton } from './ui.jsx';
import { flagFor } from './flags.js';
import { hasNew, sectionSeenAt } from './route.js';

const RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['3d', '3D'], ['7d', '7D'], ['14d', '14D'], ['30d', '30D'], ['mtd', 'MTD'], ['custom', 'Custom']];
const RANGE_IDS = RANGES.map(([id]) => id);
const QUICK = [
  ['picks', 'AI Picks', 'spark', '#picks'],
  ['imports', 'Import', 'radar', '#imports'],
  ['support', 'Customer Support', 'lines', '#support'],
  ['attribution', 'Attribution', 'chart', '#attribution'],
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
  return (
    <div className="ch-metrics">
      <Metric label="Revenue" sub={`Refunds ${money(m.refunds, cur)}`}>{money(m.revenue_net, cur)}</Metric>
      <Metric label="Net Profit" tone={profitTone}>
        {onProfit ? <button type="button" className="ch-plain" aria-expanded={profitOpen} title="Profit bridge" onClick={onProfit}>{profit}</button> : profit}
      </Metric>
      <Roas roas={m.roas} />
      <Metric label="Blended CAC">{money(m.blended_cac, cur)}</Metric>
      <Metric label="Ad Spend">{money(m.ad_cost, cur)}</Metric>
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
      </header>
      <Metrics m={s} cur={s.currency} />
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
  const [coolUntil, setCoolUntil] = useState(0);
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

  // No auto-reload loop: the "Synced" label ticks; a stale tab re-reads on focus.
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 30000);
    const onVis = () => {
      if (!document.hidden && Date.now() - lastLoad.current > 5 * 60000) loadRef.current();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  const cooling = coolUntil > Date.now();
  useEffect(() => {
    if (!coolUntil) return undefined;
    const t = setTimeout(() => setCoolUntil(0), Math.max(0, coolUntil - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [coolUntil]);

  const refresh = async () => {
    if (cooling) return;
    setCoolUntil(Date.now() + 60000);
    try {
      const res = await api('/api/metrics/refresh', { method: 'POST', body: {} });
      if (res?.status === 'cooldown') setCoolUntil(Date.now() + (res.retry_after_sec || 60) * 1000);
      else setTimeout(() => loadRef.current(), 3000);
    } catch (e) {
      setError(`Refresh failed: ${e.message || e}`);
      setCoolUntil(0);
    }
  };

  const pickRange = (id) => {
    setRange(id);
    if (id !== 'custom') writeLs('cc.range', id);
  };

  const qa = data?.quick_access || {};
  const stores = data?.stores || [];
  const inactive = stores.filter((s) => !s.error && s.inactive);
  const shown = stores.filter((s) => s.error || showInactive || !s.inactive);
  const synced = data?.synced_at ? `Synced ${timeAgo(data.synced_at)}` : (data ? 'Not synced yet' : '');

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
          <span className="cc-updated">{cooling ? 'Refreshing…' : synced}</span>
          <IconButton icon="refresh" label={cooling ? 'Refreshing…' : 'Refresh'} busy={cooling} onClick={refresh} disabled={cooling} />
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
            <header><b>All stores</b><span className="ch-cur">USD</span></header>
            <Metrics m={data.all} cur="USD" onProfit={() => setBridge((v) => !v)} profitOpen={bridge} />
            {bridge && data.all.bridge ? <Bridge t={data.all.bridge} /> : null}
          </section>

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
        </>
      )}
    </div>
  );
}
