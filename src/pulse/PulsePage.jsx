import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { Globe } from './Globe.jsx';
import { Fireworks } from './Fireworks.jsx';
import { playChaChing, playFanfare, soundReady, unlockSound } from './sound.js';
import { crossed, newOrders } from './milestones.js';
import './pulse.css';

const POLL_MS = 10000;
const WINDOWS = [['today', 'Today'], ['24h', '24h'], ['48h', '48h']];
const CCYS = ['USD', 'EUR'];

function useStored(key, initial) {
  const [v, setV] = useState(() => {
    try { const s = localStorage.getItem(key); return s == null ? initial : JSON.parse(s); } catch { return initial; }
  });
  const set = useCallback((next) => {
    setV(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* private mode */ }
  }, [key]);
  return [v, set];
}

function money(v, ccy, digits = 0) {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: ccy, maximumFractionDigits: digits, minimumFractionDigits: digits }).format(v || 0);
  } catch { return `${Math.round(v || 0)}`; }
}

function symbol(ccy) {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: ccy, currencyDisplay: 'narrowSymbol' }).formatToParts(0).find((p) => p.type === 'currency')?.value || ccy;
  } catch { return ccy; }
}

const int = (v) => new Intl.NumberFormat().format(Math.round(v || 0));

function ago(iso, now) {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

function flag(cc) {
  if (!/^[A-Z]{2}$/.test(cc || '')) return '';
  return String.fromCodePoint(...[...cc].map((c) => 0x1f1a5 + c.charCodeAt(0)));
}

/** Smoothly counts toward `target`. */
function useCountUp(target, ms = 1200) {
  const [shown, setShown] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    const start = performance.now();
    const a = from.current;
    let raf = 0;
    const step = (t) => {
      const k = Math.min(1, (t - start) / ms);
      const e = 1 - (1 - k) ** 3;
      const v = a + (target - a) * e;
      setShown(v);
      from.current = v;
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return shown;
}

function PaceChart({ pace, ccy }) {
  if (!pace) return null;
  const W = 320;
  const H = 110;
  const pad = 4;
  const max = Math.max(1, ...pace.now.map((p) => p[1]), ...pace.prev.map((p) => p[1]));
  const xy = ([x, y]) => [pad + x * (W - pad * 2), H - pad - (y / max) * (H - pad * 2 - 8)];
  const line = (pts) => pts.map((p, i) => `${i ? 'L' : 'M'}${xy(p).map((n) => n.toFixed(1)).join(',')}`).join('');
  const nowPts = pace.now;
  const end = nowPts.length ? xy(nowPts[nowPts.length - 1]) : null;
  const area = nowPts.length ? `${line(nowPts)}L${end[0].toFixed(1)},${H - pad}L${pad},${H - pad}Z` : '';
  const from = new Date(pace.axis.from).getTime();
  const span = new Date(pace.axis.to).getTime() - from;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((k) => [k, new Date(from + span * k).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })]);
  return (
    <div className="pl-chart">
      <div className="pl-plot">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Revenue pace, max ${money(max, ccy)}`}>
        <defs>
          <linearGradient id="plArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#ffc23d" stopOpacity="0.45" />
            <stop offset="1" stopColor="#ffc23d" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={line(pace.prev)} fill="none" stroke="rgba(255,255,255,0.45)" strokeWidth="1.2" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
        {area ? <path d={area} fill="url(#plArea)" /> : null}
        {nowPts.length ? <path d={line(nowPts)} fill="none" stroke="#ffc23d" strokeWidth="2" vectorEffect="non-scaling-stroke" /> : null}
      </svg>
      {end ? <i className="pl-chart-dot" style={{ left: `${(end[0] / W) * 100}%`, top: `${(end[1] / H) * 100}%` }} /> : null}
      </div>
      <div className="pl-ticks">{ticks.map(([k, t]) => <span key={k}>{k === 1 && pace.progress >= 1 ? 'now' : t}</span>)}</div>
    </div>
  );
}

function Toggle({ value, options, onChange, label }) {
  return (
    <div className="pl-seg" role="group" aria-label={label}>
      {options.map(([v, text]) => (
        <button key={v} type="button" className={v === value ? 'on' : ''} aria-pressed={v === value} onClick={() => onChange(v)}>{text}</button>
      ))}
    </div>
  );
}

const SvgIcon = ({ d, size = 15 }) => (
  <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);
const IC = {
  full: 'M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10',
  exit: 'M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5',
  on: 'M2.5 6h2.5L8.5 3v10L5 10H2.5zM11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.8a6 6 0 0 1 0 8.4',
  off: 'M2.5 6h2.5L8.5 3v10L5 10H2.5zM11 6l3.5 4M14.5 6L11 10',
  bell: 'M4 11.5V7a4 4 0 0 1 8 0v4.5l1 1H3l1-1zM6.5 14h3',
  spark: 'M8 1.8l1.2 3.8L13 6.8l-3.8 1.2L8 11.8l-1.2-3.8L3 6.8l3.8-1.2L8 1.8z',
};

function ShopBag() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M3 5h10l-.8 9H3.8z" fill="#95bf47" />
      <path d="M5.5 5.5V4a2.5 2.5 0 0 1 5 0v1.5" fill="none" stroke="#5e8e3e" strokeWidth="1.3" />
      <path d="M9.2 7.6c-.4-.2-1.6-.4-1.6.4 0 .9 1.9.7 1.9 2 0 1.2-1.6 1.3-2.3.8" fill="none" stroke="#fff" strokeWidth="1" strokeLinecap="round" />
    </svg>
  );
}

export function PulsePage() {
  const [ccy, setCcy] = useStored('pulse.ccy', 'USD');
  const [win, setWin] = useStored('pulse.window', 'today');
  const [store, setStore] = useStored('pulse.store', 'all');
  const [soundOn, setSoundOn] = useStored('pulse.sound', true);
  const [notifyOn, setNotifyOn] = useStored('pulse.notify', false);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());
  const [ping, setPing] = useState(null);
  const [toast, setToast] = useState(null);
  const [banner, setBanner] = useState(null);
  const [full, setFull] = useState(false);
  const [audioOk, setAudioOk] = useState(soundReady());
  const [fresh, setFresh] = useState(() => new Set());
  const root = useRef(null);
  const fw = useRef(null);
  const base = useRef(null); // { key, ids, revenue, orders }
  const live = useRef({});
  live.current = { soundOn, notifyOn, ccy };

  const scopeKey = `${win}|${store}|${ccy}`;

  const celebrate = useCallback((list, day) => {
    if (!list.length) return;
    const top = list[list.length - 1];
    const text = top.kind === 'revenue' ? `${money(top.value, live.current.ccy)} ${win === 'today' ? 'today' : `in ${win}`}!` : `${int(top.value)} orders!`;
    setBanner({ text, key: `${top.key}:${Date.now()}` });
    fw.current?.launch(top.kind === 'revenue' && top.value >= 10000 ? 12 : 7);
    if (live.current.soundOn) playFanfare(0.7);
    if (live.current.notifyOn && document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      try { new Notification('Milestone 🎉', { body: text, tag: `pulse-${top.key}-${day}` }); } catch { /* ignore */ }
    }
    setTimeout(() => setBanner(null), 7000);
  }, [win]);

  const arrive = useCallback((orders, body) => {
    if (!orders.length) return;
    orders.slice(-4).forEach((o, i) => {
      setTimeout(() => {
        if (live.current.soundOn) playChaChing({ big: o.amount >= 150 });
        if (o.lat != null) setPing({ lat: o.lat, lng: o.lng, label: `+${money(o.amount, body.currency)}`, key: `${o.id}:${Date.now()}` });
        setToast({ ...o, currency: body.currency, key: o.id });
      }, i * 1400);
    });
    setFresh(new Set(orders.map((o) => o.id)));
    setTimeout(() => setFresh(new Set()), 6000);
    if (live.current.notifyOn && document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      const o = orders[orders.length - 1];
      try {
        new Notification(`💰 ${money(o.amount, body.currency)} · ${o.store}`, { body: [o.item, o.city].filter(Boolean).join(' — ') || o.name, tag: `pulse-${o.id}`, silent: true });
      } catch { /* ignore */ }
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams({ window: win, currency: ccy, store });
      const body = await api(`/api/pulse?${q}`);
      setError('');
      const day = new Date().toLocaleDateString('en-CA');
      const firedKey = `pulse.fired.${day}.${scopeKey}`;
      let fired = [];
      try { fired = JSON.parse(localStorage.getItem(firedKey) || '[]'); } catch { /* ignore */ }
      const b = base.current;
      if (b && b.key === scopeKey) {
        arrive(newOrders(b.ids, body.feed), body);
        const hits = crossed({ revBefore: b.revenue, revAfter: body.revenue, ordersBefore: b.orders, ordersAfter: body.orders, fired });
        if (hits.length) celebrate(hits, day);
        fired = [...fired, ...hits.map((h) => h.key)];
      } else {
        // First load for this view: everything already crossed counts as celebrated.
        fired = [...fired, ...crossed({ revBefore: 0, revAfter: body.revenue, ordersBefore: 0, ordersAfter: body.orders, fired }).map((h) => h.key)];
      }
      try { localStorage.setItem(firedKey, JSON.stringify([...new Set(fired)])); } catch { /* ignore */ }
      base.current = { key: scopeKey, ids: body.feed.map((o) => o.id), revenue: body.revenue, orders: body.orders };
      setData(body);
    } catch (err) {
      setError(err?.message || 'Could not load');
    }
  }, [win, ccy, store, scopeKey, arrive, celebrate]);

  useEffect(() => {
    load();
    const t = setInterval(load, POLL_MS);
    const vis = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', vis);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', vis); };
  }, [load]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  // Browsers only allow sound after a tap/click.
  useEffect(() => {
    const unlock = async () => setAudioOk(await unlockSound());
    window.addEventListener('pointerdown', unlock, { once: false, passive: true });
    window.addEventListener('keydown', unlock);
    return () => { window.removeEventListener('pointerdown', unlock); window.removeEventListener('keydown', unlock); };
  }, []);

  // Fullscreen + keep the screen awake while full screen (TV / phone on a stand).
  useEffect(() => {
    let lock = null;
    const onChange = async () => {
      const on = document.fullscreenElement === root.current || document.webkitFullscreenElement === root.current;
      setFull(on);
      try {
        if (on && navigator.wakeLock) lock = await navigator.wakeLock.request('screen');
        else if (lock) { await lock.release(); lock = null; }
      } catch { /* not allowed */ }
    };
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('webkitfullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('webkitfullscreenchange', onChange);
      lock?.release?.().catch(() => {});
    };
  }, []);

  const toggleFull = useCallback(() => {
    const el = root.current;
    if (!el) return;
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen)?.call(document);
    } else if (el.requestFullscreen || el.webkitRequestFullscreen) {
      (el.requestFullscreen || el.webkitRequestFullscreen).call(el).catch?.(() => setFull((f) => !f));
    } else {
      setFull((f) => !f); // iPhone Safari: no element fullscreen → CSS takeover
    }
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.target?.closest?.('input, textarea, select')) return;
      if (e.key === 'f' && !e.metaKey && !e.ctrlKey) toggleFull();
      if (e.key === 'Escape' && full && !document.fullscreenElement) setFull(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggleFull, full]);

  const askNotify = useCallback(async () => {
    if (notifyOn) { setNotifyOn(false); return; }
    if (!('Notification' in window)) return;
    const p = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    setNotifyOn(p === 'granted');
  }, [notifyOn, setNotifyOn]);

  const test = useCallback(async () => {
    setAudioOk(await unlockSound());
    const cities = [['London', 'GB', 51.5, -0.12], ['New York', 'US', 40.7, -74], ['Paris', 'FR', 48.86, 2.35], ['Austin', 'US', 30.27, -97.74], ['Berlin', 'DE', 52.52, 13.4], ['Manchester', 'GB', 53.48, -2.24]];
    const [city, country, lat, lng] = cities[Math.floor(Math.random() * cities.length)];
    const amount = Math.round(40 + Math.random() * 120);
    const o = { id: `test:${Date.now()}`, store: 'Test order', name: '#TEST', amount, item: 'Not a real order', city, country, lat, lng, at: new Date().toISOString() };
    arrive([o], { currency: ccy });
    setTimeout(() => celebrate([{ key: 'test', kind: 'revenue', value: 1000 }], 'test'), 1600);
  }, [arrive, celebrate, ccy]);

  const revenue = useCountUp(data?.revenue || 0);
  const pace = data?.pace;
  const paceUp = pace?.pct != null && pace.pct >= 0;
  const clock = new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const sym = symbol(ccy);
  const bigNumber = useMemo(() => int(revenue), [revenue]);
  const spend = data?.ad_spend;

  return (
    <div ref={root} className={`pl-root${full ? ' full' : ''}`}>
      <Fireworks ref={fw} />
      <header className="pl-top">
        <div className="pl-brand"><b>MOAR</b><span>Pulse</span></div>
        <div className="pl-controls">
          <Toggle label="Time window" value={win} options={WINDOWS} onChange={setWin} />
          {data?.tz_label ? <span className="pl-clock" title={`Today is the day in ${data.tz}, the same for every store`}>{data.tz_label}</span> : null}
          <Toggle label="Currency" value={ccy} options={CCYS.map((c) => [c, symbol(c)])} onChange={setCcy} />
          {data?.stores?.length > 1 ? (
            <select className="pl-select" value={store} aria-label="Store" onChange={(e) => setStore(e.target.value)}>
              <option value="all">All stores</option>
              {data.stores.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
            </select>
          ) : null}
          <button type="button" className="pl-icon" title="Test: cha-ching + fireworks" aria-label="Test order sound and fireworks" onClick={test}><SvgIcon d={IC.spark} /></button>
          <button type="button" className={`pl-icon${notifyOn ? ' on' : ''}`} title={notifyOn ? 'Phone/desktop alerts on' : 'Alert me when the tab is in the background'} aria-pressed={notifyOn} aria-label="Order alerts" onClick={askNotify}><SvgIcon d={IC.bell} /></button>
          <button type="button" className={`pl-icon${soundOn ? ' on' : ''}`} title={soundOn ? 'Sound on' : 'Sound off'} aria-pressed={soundOn} aria-label="Cha-ching sound" onClick={() => { setSoundOn(!soundOn); unlockSound().then(setAudioOk); }}><SvgIcon d={soundOn ? IC.on : IC.off} /></button>
          <button type="button" className="pl-icon" title="Full screen (F)" aria-label={full ? 'Exit full screen' : 'Full screen'} onClick={toggleFull}><SvgIcon d={full ? IC.exit : IC.full} /></button>
          <span className="pl-live"><i />Live</span>
          <span className="pl-clock">{clock}</span>
        </div>
      </header>

      {soundOn && !audioOk ? <button type="button" className="pl-unlock" onClick={() => unlockSound().then(setAudioOk)}>Tap to turn on the cha-ching</button> : null}
      {error && !data ? <p className="pl-error">{error}</p> : null}

      <div className="pl-grid">
        <section className="pl-left">
          <p className="pl-kicker">Revenue, {data?.scope || 'All companies'} <em>{data?.label || (win === 'today' ? 'today' : `last ${win}`)}</em></p>
          <h1 className="pl-big"><span className="pl-sym">{sym}</span>{bigNumber}</h1>
          <div className="pl-tiles">
            <div className="pl-tile"><span>Orders</span><b>{int(data?.orders)}</b></div>
            <div className="pl-tile"><span>ROAS</span><b>{data?.roas != null ? data.roas.toFixed(2) : '—'}</b></div>
            <div className="pl-tile wide">
              <span>Ad spend</span>
              <b>{money(spend?.total || 0, ccy)}</b>
              <small>
                {spend?.google ? <>Google {money(spend.google, ccy)}</> : null}
                {spend?.google && spend?.meta ? ' · ' : ''}
                {spend?.meta ? <>Meta {money(spend.meta, ccy)}</> : null}
                {spend?.checked_at ? <em>last checked {ago(spend.checked_at, now)}</em> : <em>no ad data yet</em>}
              </small>
            </div>
            <div className="pl-tile row"><span><i className="pl-dot" />Visitors now <small>last 5 minutes</small></span><b>{int(data?.visitors_now)}</b></div>
            <div className="pl-tile row"><span>Avg order</span><b>{money(data?.aov || 0, ccy)}</b></div>
          </div>
          <div className="pl-pace">
            <p>
              <b>Pace</b>
              {pace?.pct != null ? <em className={paceUp ? 'up' : 'down'}>{paceUp ? '+' : ''}{pace.pct}% vs {data.prev_label}{win === 'today' ? ' at this point' : ''}</em> : <em className="muted">no earlier data yet</em>}
            </p>
            <p className="pl-legend"><i className="now" />now <i className="prev" />{data?.prev_label || 'before'}{pace ? ` (ended on ${money(pace.prev_total, ccy)})` : ''}</p>
            <PaceChart pace={pace} ccy={ccy} />
          </div>
        </section>

        <section className="pl-center">
          <Globe points={data?.points || []} ping={ping} />
          {toast ? (
            <div className="pl-toast" key={toast.key}>
              <ShopBag />
              <span><b>{money(toast.amount, toast.currency)}</b> {toast.store}{toast.city ? ` · ${toast.city}` : ''} {flag(toast.country)}</span>
            </div>
          ) : null}
        </section>

        <section className="pl-orders">
          <p className="pl-orders-head">Orders <span>{data?.feed?.length ? `${data.feed.length} latest` : ''}</span></p>
          <ul>
            {(data?.feed || []).map((o) => (
              <li key={o.id} className={fresh.has(o.id) ? 'fresh' : ''}>
                <ShopBag />
                <span className="pl-o-main">
                  <b>{o.store}</b>
                  <small>{o.name}{o.city || o.country ? ` · ${o.city || ''} ${flag(o.country)}` : ''}</small>
                </span>
                <span className="pl-o-ago">{ago(o.at, now)}</span>
                <span className="pl-o-amt">{money(o.amount, ccy)}</span>
              </li>
            ))}
            {data && !data.feed.length ? <li className="pl-empty">No orders yet {win === 'today' ? 'today' : `in the last ${win}`}. They show here the moment Shopify sends them.</li> : null}
          </ul>
        </section>
      </div>

      {banner ? <div className="pl-banner" key={banner.key}><span>🎉</span>{banner.text}<span>🎆</span></div> : null}
      {data?.notices?.length ? (
        <footer className="pl-notices">{data.notices.map((n, i) => <span key={i} className={n.sev}>{n.text}</span>)}</footer>
      ) : null}
    </div>
  );
}
