import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { Seg } from './Sheet.jsx';
import { fmtMoney, fmtInt, fmtRoas, roasTone, timeAgo } from './ads/format.js';

const RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['3d', '3d'], ['7d', '7d'], ['14d', '14d'], ['30d', '30d'], ['mtd', 'MTD'], ['custom', 'Custom']];
const SYNC_DOT = { ok: 'up', stale: 'warn', error: 'down', never: '' };

function Roas3({ label, m }) {
  return (
    <div className="cc-roas">
      <span className="cc-label">{label}</span>
      <div className="cc-chips">
        {[['Today', 'd1'], ['3d', 'd3'], ['7d', 'd7']].map(([t, k]) => {
          const roas = m?.[k]?.roas ?? null;
          return (
            <span key={k} className={`cc-chip ${roasTone(roas)}`} title={m?.[k] ? `value ${m[k].value} / spend ${m[k].spend}` : 'unavailable'}>
              <small>{t}</small>{fmtRoas(roas)}
            </span>
          );
        })}
      </div>
    </div>
  );
}

function Stat({ label, value, sub, tone, title }) {
  return (
    <div className="cc-stat" title={title}>
      <span className="cc-label">{label}</span>
      <b className={tone || ''}>{value}</b>
      {sub ? <small>{sub}</small> : null}
    </div>
  );
}

function StripOrCard({ totals, cur, fmt }) {
  const t = totals;
  const approx = t.profit_days_missing > 0;
  return (
    <>
      <div className="cc-row">
        <Stat label="Revenue" value={fmt(t.revenue_net)} tone="cc-big" />
        <Stat label="Orders" value={fmtInt(t.orders)} />
        <Stat label="AOV" value={fmt(t.aov)} />
      </div>
      <div className="cc-row">
        <Stat
          label="Est. profit"
          value={`${approx ? '~' : ''}${fmt(t.profit)}`}
          sub={t.margin_pct == null ? '—' : `${(t.margin_pct * 100).toFixed(1)}%`}
          tone={t.profit < 0 ? 'bad' : ''}
          title={approx ? 'some days incomplete' : undefined}
        />
        <Stat label="Refunds & CB" value={fmt(t.refunds_chargebacks)} sub={`CB ${fmt(t.chargebacks)} · fees ${fmt(t.chargeback_fees)}`} />
        <Stat label="COGS" value={fmt(t.cogs)} />
        <Stat label="Ad cost" value={fmt(t.ad_cost)} sub={`G ${fmt(t.google_spend)} · M ${fmt(t.meta_spend)}`} />
      </div>
    </>
  );
}

function FunnelLine({ f }) {
  return <div className="cc-funnel">Sessions {fmtInt(f?.sessions)} · ATC {fmtInt(f?.atc)} · IC {fmtInt(f?.ic)} · Purchases {fmtInt(f?.purchases)}</div>;
}

function StoreCard({ s, display }) {
  if (s.error) {
    return (
      <div className="cc-card"><div className="cc-head"><b>{s.slug}</b></div><div className="warn">{s.error}</div></div>
    );
  }
  const usd = display === 'usd' && s.totals.usd;
  const cur = usd ? 'USD' : s.currency;
  const totals = usd ? s.totals.usd : s.totals.native;
  const mom = usd ? s.momentum.usd : s.momentum.native;
  const fmt = (v) => fmtMoney(v, cur);
  const sync = s.sync || {};
  const failing = (sync.jobs || []).filter((j) => j.status === 'error').map((j) => `${j.job}: ${j.detail || 'error'}`).join('; ');
  const ch = s.channels || {};
  const warns = s.warnings || [];
  return (
    <div className="cc-card">
      <div className="cc-head">
        <b>{s.name}</b>
        <span className="pill">{cur}</span>
        <span className={`dot ${SYNC_DOT[sync.status] || ''} cc-sync ${sync.status}`} title={`sync ${sync.status}${sync.last_ran_at ? ` · ${timeAgo(sync.last_ran_at)}` : ''}${failing ? ` · ${failing}` : ''}`} />
      </div>
      <StripOrCard totals={totals} cur={cur} fmt={fmt} />
      <Roas3 label="Google server ROAS" m={mom?.google} />
      <div className="cc-meta">
        <span>Meta {fmt(ch.meta?.revenue)} · {fmtInt(ch.meta?.orders)}</span>
        <span>Email {fmtInt(ch.email?.orders)} · Organic {fmtInt(ch.organic?.orders)} · Direct {fmtInt(ch.direct?.orders)}</span>
      </div>
      <Roas3 label="Meta server ROAS" m={mom?.meta} />
      <FunnelLine f={s.funnel} />
      {display === 'usd' && !s.totals.usd ? <div className="cc-note">USD rate missing</div> : null}
      {warns.length ? <div className="warn cc-warn">{warns.join(' · ')}</div> : null}
    </div>
  );
}

export function CommandCenter() {
  const [range, setRange] = useState('today');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [display, setDisplay] = useState(() => {
    try { return localStorage.getItem('cc.display') === 'usd' ? 'usd' : 'native'; } catch { return 'native'; }
  });
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [, setTick] = useState(0);
  const seq = useRef(0);
  const lastLoad = useRef(0);
  const loadRef = useRef(null);

  const load = useCallback(async (nocache = false) => {
    const id = ++seq.current;
    const qs = new URLSearchParams();
    if (range === 'custom') {
      if (!from || !to) return;
      qs.set('from', from); qs.set('to', to);
    } else qs.set('range', range);
    if (nocache) qs.set('nocache', '1');
    setLoading(true);
    try {
      const res = await api(`/api/command/summary?${qs}`);
      if (id !== seq.current) return;
      setData(res); setError(''); lastLoad.current = Date.now();
    } catch (e) {
      if (id === seq.current) setError(e.message || String(e));
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, [range, from, to]);
  loadRef.current = load;

  useEffect(() => { load(false); }, [load]);

  useEffect(() => {
    const iv = setInterval(() => {
      setTick((n) => n + 1);
      if (!document.hidden) loadRef.current(false);
    }, 60000);
    const onVis = () => {
      if (!document.hidden && Date.now() - lastLoad.current > 60000) loadRef.current(false);
    };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  const pickDisplay = (v) => {
    setDisplay(v);
    try { localStorage.setItem('cc.display', v); } catch { /* ignore */ }
  };

  const syncNow = async () => {
    setSyncing(true);
    try {
      await api('/api/metrics/sync', { method: 'POST', body: {} });
      await load(true);
    } catch (e) {
      setError(`Sync failed: ${e.message || e}`);
    } finally {
      setSyncing(false);
    }
  };

  const all = data?.all;
  const usdFmt = (v) => fmtMoney(v, 'USD');
  return (
    <div className="hub-page cc">
      <div className="cc-bar">
        <div className="cc-pills">
          {RANGES.map(([id, text]) => (
            <button key={id} type="button" className={`pill cc-pill${range === id ? ' on' : ''}`} onClick={() => setRange(id)}>{text}</button>
          ))}
          {range === 'custom' ? (
            <>
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
              <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
            </>
          ) : null}
        </div>
        <Seg value={display} options={[['native', 'Native'], ['usd', 'USD']]} onChange={pickDisplay} label="Currency" />
        <button type="button" className="btn ghost" onClick={() => load(true)} disabled={loading}>Refresh</button>
        <button type="button" className="btn" onClick={syncNow} disabled={syncing}>{syncing ? 'Syncing…' : 'Sync Now'}</button>
        <span className="muted cc-updated">{data ? `updated ${timeAgo(data.generated_at)}` : loading ? 'loading…' : ''}</span>
      </div>
      {error ? <div className="banner bad">{error}</div> : null}
      {all ? (
        <div className="cc-card cc-all">
          <div className="cc-head"><b>All Stores</b><span className="pill">USD</span></div>
          <StripOrCard totals={all.totals} cur="USD" fmt={usdFmt} />
          <div className="cc-roas-row">
            <Roas3 label="Google server ROAS" m={all.momentum?.google} />
            <Roas3 label="Meta server ROAS" m={all.momentum?.meta} />
          </div>
          <FunnelLine f={all.funnel} />
          {all.stores_excluded?.length ? <div className="warn cc-warn">Excluded: {all.stores_excluded.map((x) => `${x.slug} (${x.reason})`).join(', ')}</div> : null}
        </div>
      ) : null}
      <div className="cc-grid">
        {(data?.stores || []).map((s) => <StoreCard key={s.slug} s={s} display={display} />)}
      </div>
    </div>
  );
}
