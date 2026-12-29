import { useEffect, useId, useRef, useState } from 'react';
import { sparkPoints, sparkPath } from './spark.js';
import { fmtRoas, roasTone } from './ads/format.js';

export function Field({ label, hint, children, className = '' }) {
  return (
    <label className={`field ${className}`}>
      <span>{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </label>
  );
}

export function Button({ kind = 'solid', type = 'button', children, ...props }) {
  return <button className={`ui-btn ${kind}`} type={type} {...props}>{children}</button>;
}

export function Chip({ pressed, children, onClick }) {
  return <button type="button" className={`ui-chip ${pressed ? 'on' : ''}`} aria-pressed={pressed} onClick={onClick}>{children}</button>;
}

export function Tabs({ label, value, options, onChange }) {
  return (
    <div className="seg" role="tablist" aria-label={label}>
      {options.map(([id, text]) => (
        <button key={id} type="button" role="tab" aria-selected={value === id} className={value === id ? 'on' : ''} onClick={() => onChange(id)}>{text}</button>
      ))}
    </div>
  );
}

export function Banner({ kind = 'bad', children }) {
  if (!children) return null;
  return (
    <div className={`banner ${kind}`} role={kind === 'bad' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

/* ---------- UIUX-V1 primitives ---------- */

const ICONS = {
  radar: 'M8 8m-2.2 0a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0M8 1.6v2.1M8 12.3v2.1M1.6 8h2.1M12.3 8h2.1M3.4 3.4l1.5 1.5M11.1 11.1l1.5 1.5M12.6 3.4l-1.5 1.5M4.9 11.1l-1.5 1.5',
  spark: 'M8 1.8l1.2 3.8L13 6.8l-3.8 1.2L8 11.8l-1.2-3.8L3 6.8l3.8-1.2L8 1.8zM12.2 10.2l.5 1.5 1.5.5-1.5.5-.5 1.5-.5-1.5-1.5-.5 1.5-.5.5-1.5z',
  check: 'M3 8.2l3.2 3.2L13 4.6',
  frame: 'M2.5 5.2V3.2h2M13.5 5.2V3.2h-2M2.5 10.8v2h2M13.5 10.8v2h-2',
  lines: 'M3 4.5h10M3 8h7.5M3 11.5h10',
  home: 'M3 7.2L8 3.2l5 4V13H9.5V9.5h-3V13H3V7.2z',
  mark: 'M8 2.2l1.6 3.4 3.7.4-2.8 2.5.8 3.6L8 10.3 4.7 12.1l.8-3.6L2.7 6l3.7-.4L8 2.2z',
  chart: 'M2.5 13.5h11M4.5 11V8M8 11V4.5M11.5 11V6.5',
  pin: 'M8 2a4 4 0 0 1 4 4c0 3-4 8-4 8S4 9 4 6a4 4 0 0 1 4-4zm0 3a1 1 0 1 0 0 2 1 1 0 0 0 0-2z',
  gear: 'M8 5.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2zM8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M12.5 3.5l-1.1 1.1M4.6 11.4l-1.1 1.1',
  tag: 'M2.5 2.5h5l6 6-5 5-6-6zM5.5 5.5h.01',
  search: 'M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM13.5 13.5l-3-3',
  bolt: 'M9 2L4 9h5l-2 5 7-7H9z',
  bell: 'M4 11.5V7a4 4 0 0 1 8 0v4.5l1 1H3l1-1zM6.5 14h3',
  'chevron-right': 'M6 3.5L10.5 8 6 12.5',
  'chevron-down': 'M3.5 6L8 10.5 12.5 6',
  panel: 'M2.5 3h11v10h-11zM6 3v10',
  menu: 'M2.5 4.5h11M2.5 8h11M2.5 11.5h11',
  close: 'M3.5 3.5l9 9M12.5 3.5l-9 9',
  refresh: 'M13 3.5v3.2H9.8M3 12.5V9.3h3.2M12.6 6.7A5 5 0 0 0 4 5M3.4 9.3A5 5 0 0 0 12 11',
  sync: 'M2.5 8a5.5 5.5 0 0 1 9.4-3.9L13.5 5.5M13.5 2.8v2.7H10.8M13.5 8a5.5 5.5 0 0 1-9.4 3.9L2.5 10.5M2.5 13.2v-2.7h2.7',
  alert: 'M8 2.2l6 10.6H2L8 2.2zM8 6.5v3M8 11.2h.01',
  clock: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3.2l2 1.3',
  expand: 'M3 6l5-3.5L13 6M3 10l5 3.5 5-3.5',
  collapse: 'M3 3.5l5 3.5 5-3.5M3 12.5L8 9l5 3.5',
  calendar: 'M2.5 4h11v9.5h-11zM2.5 7h11M5.5 2.5v3M10.5 2.5v3',
  upload: 'M8 10.5V2.5M4.8 5.7L8 2.5l3.2 3.2M2.5 10.5v3h11v-3',
  copy: 'M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3',
  return: 'M5.5 9.5 2.5 6.5l3-3M2.5 6.5h7a3.5 3.5 0 0 1 0 7h-2',
  shield: 'M8 1.8l5 2v4.1c0 3-2.1 5.4-5 6.3-2.9-.9-5-3.3-5-6.3V3.8l5-2zM5.8 8l1.6 1.6L10.4 6.6',
  image: 'M2.5 3.5h11v9h-11zM2.5 10.5l3-3 2.5 2.5 2-2 3.5 3.5M10.5 6a.8.8 0 1 0 0 .01',
  code: 'M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5M9 3l-2 10',
  plus: 'M8 3v10M3 8h10',
  download: 'M8 2.5v8M4.8 7.3L8 10.5l3.2-3.2M2.5 13.5h11',
  edit: 'M10.5 2.8l2.7 2.7-7.7 7.7H2.8v-2.7l7.7-7.7zM9.2 4.1l2.7 2.7',
  trash: 'M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 9h5.8l.6-9',
  globe: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2zM2 8h12M8 2c1.8 1.7 2.6 3.7 2.6 6S9.8 12.3 8 14C6.2 12.3 5.4 10.3 5.4 8S6.2 3.7 8 2z',
  eye: 'M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8zM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z',
  grip: 'M6 4h.01M10 4h.01M6 8h.01M10 8h.01M6 12h.01M10 12h.01',
  wand: 'M2.5 13.5l8-8M9.5 4.5l2 2M12 1.8v2M13 2.8h-2M4 2.5v1.6M4.8 3.3H3.2M13.4 9.5v1.6M14.2 10.3h-1.6',
  store: 'M2.5 6.5L3.6 3h8.8l1.1 3.5M2.5 6.5h11M2.5 6.5a1.8 1.8 0 0 0 3.7 0 1.8 1.8 0 0 0 3.6 0 1.8 1.8 0 0 0 3.7 0M3.5 8.2V13h9V8.2M6.5 13v-2.8h3V13',
};

export function Icon({ name, size = 16 }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      <path d={ICONS[name] || ICONS.mark} />
    </svg>
  );
}

export function Dot({ kind = 'idle', title }) {
  return <i className={`ux-dot ${kind}`} title={title} aria-hidden="true" />;
}

export function Skeleton({ w, h = 12, style }) {
  return <span className="ux-skel" style={{ width: w, height: h, ...style }} aria-hidden="true" />;
}

export function RoasPill({ value, thresholds }) {
  const tone = roasTone(value, thresholds);
  return <span className={`ux-roas ${tone}`}>{fmtRoas(value)}</span>;
}

export function Delta({ pct, inverse = false, title }) {
  if (pct == null || !Number.isFinite(Number(pct))) return null;
  const v = Number(pct);
  const up = v > 0; const down = v < 0;
  const good = inverse ? down : up;
  const bad = inverse ? up : down;
  const cls = good ? 'ux-tone-pos' : bad ? 'ux-tone-neg' : 'ux-muted';
  return <span className={`ux-delta ${cls}`} title={title}>{up ? '▲' : down ? '▼' : '•'} {Math.abs(v).toFixed(1)}%</span>;
}

export function IconButton({ icon, label, onClick, busy = false, badge, className = '', ...rest }) {
  return (
    <button type="button" className={`ux-btn icon ${className}`} aria-label={label} title={label} onClick={onClick} {...rest}>
      <span className={busy ? 'ux-spin' : ''}><Icon name={icon} /></span>
      {badge ? <span className="ux-badge">{badge}</span> : null}
    </button>
  );
}

export function Disclosure({ title, meta, defaultOpen = false, children }) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <div className="ux-disclosure-wrap">
      <button type="button" className="ux-disclosure" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}>
        <span className="ux-disc-title">{title}</span>
        {meta != null ? <span className="ux-disc-meta">{meta}</span> : null}
        <span className={`ux-chev ${open ? 'open' : ''}`}><Icon name="chevron-right" size={12} /></span>
      </button>
      {open ? <div id={id} className="ux-disc-body">{children}</div> : null}
    </div>
  );
}

export function Spark({ values, dates, tone = 'amber', height = 36, format, label = '' }) {
  const [hover, setHover] = useState(null);
  const W = 120; const H = 36;
  const pts = sparkPoints(values, W, H, 3);
  const ok = pts.length >= 2;
  const line = ok ? sparkPath(pts) : '';
  const area = ok ? `${line}L${pts[pts.length - 1].x} ${H}L${pts[0].x} ${H}Z` : '';
  const last = pts[pts.length - 1];
  const fmt = format || ((v) => String(v));
  function move(e) {
    if (!ok) return;
    const r = e.currentTarget.getBoundingClientRect();
    if (!r.width) return;
    const x = ((e.clientX - r.left) / r.width) * W;
    let best = pts[0];
    for (const p of pts) if (Math.abs(p.x - x) < Math.abs(best.x - x)) best = p;
    setHover(best);
  }
  return (
    <div
      className={`ux-spark ${tone}`}
      style={{ height }}
      role="img"
      aria-label={`${label} trend`.trim()}
      onPointerMove={move}
      onPointerDown={move}
      onPointerLeave={() => setHover(null)}
      onPointerCancel={() => setHover(null)}
    >
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" width="100%" height={height} aria-hidden="true">
        {ok ? (
          <>
            <path d={area} className="ux-spark-area" stroke="none" />
            <path d={line} className="ux-spark-line" fill="none" vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
          </>
        ) : (
          <line x1="0" x2={W} y1={H / 2} y2={H / 2} className="ux-spark-base" vectorEffect="non-scaling-stroke" />
        )}
      </svg>
      {ok && last ? <i className="ux-spark-end" style={{ left: `${(last.x / W) * 100}%`, top: `${(last.y / H) * 100}%` }} /> : null}
      {hover ? (
        <>
          <i className="ux-spark-cursor" style={{ left: `${(hover.x / W) * 100}%` }} />
          <span className={`ux-spark-tip ${hover.x > W / 2 ? 'left' : 'right'}`} style={{ left: `${(hover.x / W) * 100}%` }}>
            {dates?.[hover.i] ? `${fmtShort(dates[hover.i])} · ` : ''}{fmt(hover.v)}
          </span>
        </>
      ) : null}
    </div>
  );
}

export function fmtShort(date) {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return String(date);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

export function KpiCard({ label, value, sub, delta, values, dates, tone, title, format, valueTone }) {
  return (
    <section className="ux-kpi" title={title}>
      <div className="ux-kpi-row">
        <span className="ux-kpi-label">{label}</span>
        {sub ? <span className="ux-kpi-sub">{sub}</span> : null}
      </div>
      <b className={`ux-kpi-value ${valueTone || ''}`}>{value}</b>
      <div className="ux-kpi-delta">{delta}</div>
      <div className="ux-kpi-spark"><Spark values={values} dates={dates} tone={tone} format={format} label={label} /></div>
    </section>
  );
}

export function DatePill({ value, onChange, custom, presets, placeholder = 'Range', className = '' }) {
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [from, setFrom] = useState(custom?.from || '');
  const [to, setTo] = useState(custom?.to || '');
  const ref = useRef(null);
  const items = presets;
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } };
    document.addEventListener('pointerdown', onDoc);
    document.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('pointerdown', onDoc); document.removeEventListener('keydown', onKey, true); };
  }, [open]);
  const active = items.find(([id]) => id === value);
  const text = value === 'custom' && custom?.from && custom?.to ? `${fmtShort(custom.from)} – ${fmtShort(custom.to)}` : active?.[1] || placeholder;
  function pick(id) {
    onChange(id);
    if (id !== 'custom') setOpen(false);
  }
  function onKeyDown(e) {
    if (e.key === 'ArrowDown') { e.preventDefault(); if (!open) setOpen(true); else setCursor((c) => Math.min(items.length - 1, c + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setCursor((c) => Math.max(0, c - 1)); }
    else if (e.key === 'Enter' && open && e.target.tagName !== 'INPUT') { e.preventDefault(); pick(items[cursor][0]); }
  }
  return (
    <div className={`ux-datepill${active ? ' on' : ''}${className ? ` ${className}` : ''}`} ref={ref} onKeyDown={onKeyDown}>
      <button type="button" className="ux-pill" aria-haspopup="listbox" aria-expanded={open} onClick={() => { setOpen((v) => !v); setCursor(Math.max(0, items.findIndex(([id]) => id === value))); }}>
        <Icon name="calendar" size={13} />
        <span>{text}</span>
        <Icon name="chevron-down" size={11} />
      </button>
      {open ? (
        <div className="ux-menu" role="listbox" aria-label="Date range">
          {items.map(([id, label], i) => (
            <button key={id} type="button" role="option" aria-selected={id === value} className={`ux-menu-row${i === cursor ? ' cur' : ''}`} onMouseEnter={() => setCursor(i)} onClick={() => pick(id)}>
              <span>{label}</span>
              {id === value ? <Icon name="check" size={13} /> : null}
            </button>
          ))}
          {value === 'custom' && custom ? (
            <div className="ux-menu-custom">
              <input type="date" className="ux-input" aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} />
              <input type="date" className="ux-input" aria-label="To" value={to} onChange={(e) => setTo(e.target.value)} />
              <button type="button" className="ux-btn" disabled={!from || !to || from > to} onClick={() => { custom.onApply(from, to); setOpen(false); }}>Apply</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function AlertStrip({ issues }) {
  const [open, setOpen] = useState(false);
  if (!issues.length) return null;
  const many = issues.length > 1;
  return (
    <div className="ux-alert cc-alert" role="status">
      <div className="ux-alert-row">
        <Icon name="alert" size={14} />
        <span>{many ? `${issues.length} issues` : issues[0]}</span>
        {many ? (
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? 'Hide' : 'Details'}<Icon name={open ? 'chevron-down' : 'chevron-right'} size={11} />
          </button>
        ) : null}
      </div>
      {many && open ? <ul>{issues.map((t) => <li key={t}>{t}</li>)}</ul> : null}
    </div>
  );
}
