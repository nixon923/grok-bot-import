import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { CAT, Icon, minutesLabel, moneyMap, pct, Thumb } from './ui.jsx';
import { SupplierList } from './SupplierBox.jsx';

// Summary v5, built like the My Feeds overview: one line of totals, one tile per store
// (big number, a small trend you can hover), then only what needs a person:
// products causing trouble and the top reasons people write. Nothing decorative.

const shortDay = (key) => new Date(`${key}T12:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

function Spark({ series, hover, onHover, id }) {
  const W = 160;
  const H = 44;
  if (!series?.length) return null;
  const vals = series.map((s) => s.tickets);
  const hi = Math.max(1, ...vals);
  const last = series.length - 1;
  const x = (i) => (i / Math.max(1, last)) * W;
  const y = (v) => 3 + (H - 6) * (1 - v / hi);
  const line = series.map((s, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(s.tickets).toFixed(1)}`).join('');
  const dot = hover ?? last;
  const pick = (clientX, rect) => onHover(Math.max(0, Math.min(last, Math.round(((clientX - rect.left) / rect.width) * last))));
  return (
    <div className="sx-spark">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Tickets per day"
        onMouseLeave={() => onHover(null)}
        onMouseMove={(e) => pick(e.clientX, e.currentTarget.getBoundingClientRect())}
        onTouchMove={(e) => pick(e.touches[0].clientX, e.currentTarget.getBoundingClientRect())}
        onTouchEnd={() => onHover(null)}>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="currentColor" stopOpacity="0.22" />
            <stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={`${line}L${W},${H}L0,${H}Z`} fill={`url(#${id})`} />
        <path d={line} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        {hover != null ? <line x1={x(hover)} x2={x(hover)} y1="0" y2={H} className="sx-spark-cross" vectorEffect="non-scaling-stroke" /> : null}
      </svg>
      <i className="sx-spark-dot" style={{ left: `${(x(dot) / W) * 100}%`, top: `${(y(series[dot].tickets) / H) * 100}%` }} />
    </div>
  );
}

function StoreTile({ s, index }) {
  const [hover, setHover] = useState(null);
  const point = hover != null ? s.series[hover] : null;
  return (
    <div className="sx-stile">
      <p className="sx-stile-name">{s.name}</p>
      <div className="sx-stile-big">
        <b>{point ? point.tickets : s.open}</b>
        <span>{point ? `new on ${shortDay(point.day)}` : 'open now'}</span>
      </div>
      <p className="sx-stile-notes">
        {s.late ? <em className="sx-late">{s.late} late · </em> : null}
        +{s.today} today · {s.tickets} in {s.series.length}d
      </p>
      <p className="sx-stile-notes">
        First reply {minutesLabel(s.first_reply_minutes)}
        {s.refunds_pct != null ? <> · refunds <span className={s.refunds_pct > 5 ? 'sx-late' : ''}>{s.refunds_pct}%</span></> : null}
      </p>
      <Spark series={s.series} hover={hover} onHover={setHover} id={`sx-spark-${index}`} />
    </div>
  );
}

function topCategory(byCategory) {
  const entries = Object.entries(byCategory || {}).sort((a, b) => b[1] - a[1]);
  return entries[0]?.[0] || null;
}

function Attention({ products }) {
  const rows = products.filter((p) => p.watch || p.problems).slice(0, 8);
  return (
    <section className="sx-block sx-attn" aria-label="Products to check">
      <div className="sx-block-head">
        <h3><Icon name="flag" size={14} /> Products to check</h3>
        <span className="sx-meta">quality, fit and refund complaints</span>
      </div>
      {!rows.length ? <p className="sx-dim">No product has repeat problems. Nice.</p> : (
        <ul className="sx-attn-list">
          {rows.map((p) => {
            const cat = topCategory(p.by_category);
            return (
              <li key={p.title}>
                <Thumb src={p.image} alt="" size={40} />
                <span className="sx-attn-main">
                  <b>{p.title}</b>
                  <small>{p.tickets} ticket{p.tickets === 1 ? '' : 's'} · {p.problems || 0} problem{p.problems === 1 ? '' : 's'}{p.refunds ? ` · ${p.refunds} refund${p.refunds === 1 ? '' : 's'} ${moneyMap(p.refunded)}` : ''}{cat ? ` · mostly ${CAT[cat]?.short?.toLowerCase() || cat}` : ''}</small>
                </span>
                {p.watch ? <span className="sx-pill sx-pill-bad">Watch</span> : <span className="sx-pill sx-pill-warn">{p.problems}</span>}
              </li>
            );
          })}
        </ul>
      )}
      {rows.some((p) => p.watch) ? <p className="sx-dim sx-small">Watch = 3+ problem reports or 2+ refunds. Check the supplier, photos and size chart.</p> : null}
    </section>
  );
}

function Reasons({ reasons, total }) {
  const rows = reasons.slice(0, 6);
  return (
    <section className="sx-block sx-reasons" aria-label="Why they write">
      <div className="sx-block-head"><h3><Icon name="chat" size={14} /> Why they write</h3></div>
      {!rows.length ? <p className="sx-dim">No tickets in this period.</p> : (
        <ul>
          {rows.map((r) => (
            <li key={r.intent}>
              <span>{r.label}</span>
              <b>{r.count}</b>
              <em>{total ? `${Math.round((r.count / total) * 100)}%` : ''}</em>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function SupportSummary({ stores }) {
  const [days, setDays] = useState('30');
  const [store, setStore] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let live = true;
    setData(null);
    const params = new URLSearchParams({ days });
    if (store) params.set('store', store);
    api(`/api/cs/desk/summary?${params}`)
      .then((body) => { if (live) { setData(body); setError(''); } })
      .catch((err) => { if (live) setError(err.message || 'Could not load the summary.'); });
    return () => { live = false; };
  }, [days, store]);

  const m = data?.metrics || {};
  const refundPct = m.refunds?.pct_of_revenue;
  const checks = data?.order_checks || {};
  const checksSent = Object.values(checks).reduce((sum, n) => sum + n, 0);
  const tiles = data?.store_tiles || [];
  return (
    <div className="sx-summary">
      <div className="sx-summary-bar">
        <div className="sx-seg">
          {[['7', '7 days'], ['30', '30 days'], ['90', '90 days']].map(([k, l]) => <button type="button" key={k} className={days === k ? 'sx-on' : ''} onClick={() => setDays(k)}>{l}</button>)}
        </div>
        {stores.length > 1 ? (
          <select aria-label="Store" value={store} onChange={(event) => setStore(event.target.value)}>
            <option value="">All stores</option>
            {stores.map((s) => <option key={s.store_slug} value={s.store_slug}>{s.display_name || s.store_slug}</option>)}
          </select>
        ) : null}
      </div>
      <SupplierList store={store} />
      {error ? <p className="sx-empty sx-error" role="alert">{error}</p> : null}
      {!data && !error ? <p className="sx-empty">Loading…</p> : null}
      {data ? (
        <>
          <p className="sx-sumline">
            <span><b>{data.tickets}</b> tickets</span>
            <span><b>{m.open_now ?? 0}</b> open{m.late_now ? <em className="sx-late"> · {m.late_now} late</em> : null}</span>
            <span><b>{minutesLabel(m.first_response_minutes?.avg)}</b> first reply</span>
            <span className={refundPct > 5 ? 'sx-late' : ''}><b>{refundPct == null ? '—' : `${refundPct}%`}</b> refunds</span>
            <span title={m.partial_offers?.acceptance_rate == null ? 'Order value kept by partial refunds' : `${pct(m.partial_offers.acceptance_rate)} of partial offers accepted`}><b>{moneyMap(m.money_kept)}</b> kept by partials</span>
            {m.chargeback_threats ? <span><b>{m.chargebacks_prevented ?? 0}/{m.chargeback_threats}</b> chargebacks stopped</span> : null}
            {data.autopilot_sent ? <span><b>{data.autopilot_sent}</b> sent by Autopilot</span> : null}
            {checksSent ? <span title="Medium/high-risk orders we emailed to confirm"><b>{checksSent}</b> order checks{checks.denied ? <em className="sx-late"> · {checks.denied} not them</em> : null}</span> : null}
          </p>
          {tiles.length ? (
            <div className="sx-stiles">
              {tiles.map((s, i) => <StoreTile key={s.store_slug} s={s} index={i} />)}
            </div>
          ) : null}
          <div className="sx-summary-grid">
            <Attention products={data.products || []} />
            <Reasons reasons={data.reasons || []} total={data.tickets} />
          </div>
        </>
      ) : null}
    </div>
  );
}
