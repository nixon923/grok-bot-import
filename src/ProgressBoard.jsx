import { useCallback, useEffect, useState } from 'react';
import { api } from './api.js';
import { Icon } from './ui.jsx';

const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const shortDay = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

// Active products, last 30 days. Hover a day and the number on the left follows it.
function Chart({ series, hover, onHover, id }) {
  const W = 160;
  const H = 72;
  const vals = series.map((s) => s.active);
  const lo = Math.min(...vals);
  const hi = Math.max(...vals);
  const pad = Math.max(1, (hi - lo) * 0.15);
  const x = (i) => (i / Math.max(1, series.length - 1)) * W;
  const y = (v) => 4 + (H - 8) * (1 - (v - lo + pad) / (hi - lo + pad * 2));
  const line = series.map((s, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(s.active).toFixed(1)}`).join('');
  const area = `${line}L${W},${H}L0,${H}Z`;
  const last = series.length - 1;
  const dot = hover ?? last;
  return (
    <div className="pg-chart">
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Active products, last 30 days"
      onMouseLeave={() => onHover(null)}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        onHover(Math.max(0, Math.min(last, Math.round(((e.clientX - r.left) / r.width) * last))));
      }}
      onTouchMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        onHover(Math.max(0, Math.min(last, Math.round(((e.touches[0].clientX - r.left) / r.width) * last))));
      }}
      onTouchEnd={() => onHover(null)}
    >
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="currentColor" stopOpacity="0.28" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#${id})`} />
      <path d={line} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      {hover != null ? <line x1={x(hover)} x2={x(hover)} y1="0" y2={H} className="pg-cross" vectorEffect="non-scaling-stroke" /> : null}
    </svg>
    <i className="pg-dot" style={{ left: `${(x(dot) / W) * 100}%`, top: `${(y(series[dot].active) / H) * 100}%` }} />
    </div>
  );
}

function StoreTile({ s }) {
  const [hover, setHover] = useState(null);
  if (s.error) {
    return (
      <div className="pg-tile pg-off">
        <p className="pg-name">{s.name}</p>
        <p className="pg-note">{s.error}</p>
      </div>
    );
  }
  const point = hover != null ? s.series[hover] : null;
  const today = point ? point.activated : s.activated_today;
  return (
    <div className="pg-tile">
      <div className="pg-left">
        <p className="pg-name">{s.name}</p>
        <p className="pg-num">{fmt(point ? point.active : s.active)}</p>
        <p className="pg-label">live products</p>
        <p className="pg-note">
          <span className={today ? 'pg-up' : ''}>+{today}</span> {point ? shortDay(point.day) : 'today'}
        </p>
        <p className="pg-note pg-faint" title={point ? '' : `Drafts created in the last ${s.ready_days} days`}>{point ? `${point.imported} drafts imported` : `${fmt(s.ready)} drafts to publish`}</p>
      </div>
      <Chart series={s.series} hover={hover} onHover={setHover} id={`pg-${s.slug}`} />
    </div>
  );
}

export function ProgressBoard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (fresh = false) => {
    setBusy(true);
    try {
      setData(await api(`/api/progress${fresh ? '?fresh=1' : ''}`));
      setError('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    load();
    const onFocus = () => load();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [load]);

  const t = data?.totals;
  return (
    <div className="pg">
      <div className="pg-top">
        <span className="pg-sub" title="Live from Shopify"><i className="pg-live" /><span className="pg-sub-t">Live from Shopify</span></span>
        {t ? (
          <span className="pg-sum">
            <span><b className={t.activated_today ? 'pg-up' : ''}>+{t.activated_today}</b> today</span>
            <span><b>+{t.activated_week}</b> this week</span>
            <span><b>{fmt(t.ready)}</b> drafts to publish</span>
          </span>
        ) : null}
        <button type="button" className="pg-icbtn" aria-label="Refresh" title="Refresh" disabled={busy} onClick={() => load(true)}>
          <span className={busy ? 'ux-spin' : ''}><Icon name="refresh" /></span>
        </button>
      </div>
      {error && !data ? <p className="pg-note" role="alert">{error}</p> : null}
      <div className="pg-grid">
        {data
          ? data.stores.map((s) => <StoreTile key={s.slug} s={s} />)
          : [1, 2].map((i) => <div key={i} className="pg-tile skel" />)}
      </div>
    </div>
  );
}
