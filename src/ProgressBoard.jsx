import { useCallback, useEffect, useState } from 'react';
import { api } from './api.js';
import { IconButton } from './ui.jsx';

const fmt = (n) => Number(n || 0).toLocaleString('en-US');

function shortDay(day) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

// 30 days: line = active products, bars = activated that day. One series per chart, one axis.
function Trend({ series }) {
  const [hover, setHover] = useState(null);
  const W = 300;
  const H = 64;
  const n = series.length;
  const step = W / n;
  const lo = Math.min(...series.map((s) => s.active));
  const hi = Math.max(...series.map((s) => s.active));
  const span = Math.max(1, hi - lo);
  const y = (v) => 6 + (H - 22) * (1 - (v - lo) / span);
  const maxBar = Math.max(1, ...series.map((s) => s.activated));
  const points = series.map((s, i) => `${(i + 0.5) * step},${y(s.active)}`).join(' ');
  const h = hover != null ? series[hover] : null;
  return (
    <div className="pg-trend">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Active products, last 30 days" onMouseLeave={() => setHover(null)}>
        {series.map((s, i) => {
          const bh = s.activated ? Math.max(2, (s.activated / maxBar) * 14) : 0;
          return <rect key={s.day} className="pg-bar" x={i * step + 1} y={H - bh} width={Math.max(1, step - 2)} height={bh} rx="1" />;
        })}
        <polyline className="pg-line" points={points} fill="none" vectorEffect="non-scaling-stroke" />
        {h ? <line className="pg-cross" x1={(hover + 0.5) * step} x2={(hover + 0.5) * step} y1="0" y2={H} vectorEffect="non-scaling-stroke" /> : null}
        {series.map((s, i) => (
          <rect key={`hit-${s.day}`} x={i * step} y="0" width={step} height={H} fill="transparent" onMouseEnter={() => setHover(i)} onTouchStart={() => setHover(i)} />
        ))}
      </svg>
      <p className="pg-tip">
        {h ? <><b>{shortDay(h.day)}</b> · {fmt(h.active)} active · +{h.activated} activated · {h.imported} imported</> : <>30 days · line = active · bars = activated</>}
      </p>
    </div>
  );
}

function StoreCard({ s }) {
  if (s.error) {
    return (
      <div className="pg-card">
        <p className="pg-name">{s.name}</p>
        <p className="pg-err subtle">{s.error}</p>
      </div>
    );
  }
  const record = s.activated_today > 0 && s.activated_today > s.best_day;
  return (
    <div className="pg-card">
      <div className="pg-top">
        <p className="pg-name">{s.name}</p>
        {s.streak > 1 ? <span className="pg-streak" title="Days in a row with an activation">🔥 {s.streak}</span> : null}
      </div>
      <p className="pg-big">{fmt(s.active)}<span> / {fmt(s.goal)} active</span></p>
      <div className="pg-meter" aria-label={`${s.pct}% of ${s.goal}`}><i style={{ width: `${s.pct}%` }} /></div>
      <div className="pg-stats">
        <span><b className={s.activated_today ? 'pos' : ''}>+{s.activated_today}</b>today</span>
        <span><b>+{s.activated_week}</b>this week</span>
        <span><b>{fmt(s.draft)}</b>drafts</span>
        <span><b>{s.imported_week}</b>imported wk</span>
      </div>
      <Trend series={s.series} />
      <p className="pg-foot subtle">
        {record ? '🏆 Best day this month · ' : ''}
        {s.left === 0 ? '1,400 reached 🎉' : s.days_to_goal ? `~${s.days_to_goal} days to ${fmt(s.goal)} at ${s.pace_per_day}/day` : `Next: ${fmt(s.next_milestone)}`}
      </p>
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

  if (error && !data) return <p className="pg-err subtle" role="alert">{error}</p>;
  if (!data) return <div className="pg-board"><div className="pg-cards">{[1, 2].map((i) => <div key={i} className="pg-card skel" style={{ height: 230 }} />)}</div></div>;

  const t = data.totals;
  return (
    <div className="pg-board">
      <div className="pg-hero">
        <p className="pg-today"><b className={t.activated_today ? 'pos' : ''}>+{t.activated_today}</b> activated today</p>
        <span className="pg-chip">+{t.activated_week} this week</span>
        <span className="pg-chip">{t.imported_today} imported today</span>
        {t.streak > 0 ? <span className="pg-chip">🔥 {t.streak}-day streak</span> : null}
        <IconButton icon="refresh" label="Refresh from Shopify" busy={busy} onClick={() => load(true)} disabled={busy} />
      </div>
      <div className="pg-cards">
        {data.stores.map((s) => <StoreCard key={s.slug} s={s} />)}
      </div>
    </div>
  );
}
