import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { fmtMoney, fmtInt, fmtRoas, timeAgo } from './ads/format.js';
import { AlertStrip, Banner, DatePill, Delta, Disclosure, Dot, IconButton, KpiCard, RoasPill, Skeleton } from './ui.jsx';

const RANGES = [['today', 'Today'], ['yesterday', 'Yesterday'], ['3d', '3D'], ['7d', '7D'], ['14d', '14D'], ['30d', '30D'], ['mtd', 'MTD'], ['custom', 'Custom']];
const RANGE_IDS = RANGES.map(([id]) => id);
const SYNC_KIND = { ok: 'ok', stale: 'warn', error: 'bad', never: 'idle' };
const CHANNELS = [['google', 'Google'], ['meta', 'Meta'], ['email', 'Email'], ['organic', 'Organic'], ['direct', 'Direct'], ['other', 'Other']];
const WARN_TEXT = {
  sync_stale: 'sync stale',
  sync_error: 'sync error',
  google_ads_error: 'Google Ads data unavailable',
  usd_fx_missing: 'USD rate missing',
};

function readLs(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}
function writeLs(key, value) {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

function humanWarn(w) {
  const i = w.lastIndexOf(':');
  const code = i >= 0 ? w.slice(i + 1) : w;
  const slug = i >= 0 ? w.slice(0, i) : '';
  const text = WARN_TEXT[code] || code.replace(/_/g, ' ');
  return slug ? `${slug}: ${text}` : text;
}

function dayBefore(date) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

const div = (a, b) => (b > 0 && a != null ? a / b : null);

function deltaPct(points, pick) {
  if (!points || points.length < 2) return null;
  const last = points[points.length - 1];
  const prev = points[points.length - 2];
  if (prev.date !== dayBefore(last.date)) return null;
  const a = pick(last); const b = pick(prev);
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null;
  return ((a - b) / Math.abs(b)) * 100;
}

function syncTitle(sync) {
  const failing = (sync?.jobs || []).filter((j) => j.status === 'error').map((j) => `${j.job}: ${j.detail || 'error'}`).join('; ');
  return `sync ${sync?.status}${sync?.last_ran_at ? ` · ${timeAgo(sync.last_ran_at)}` : ''}${failing ? ` · ${failing}` : ''}`;
}

function Pair({ k, v, cls, sub, total }) {
  return (
    <>
      <dt className={total ? 'cc-total' : ''}>{k}</dt>
      <dd className={`${cls || ''} ${total ? 'cc-total' : ''}`}>{v}</dd>
      {sub ? <span className="cc-sub">{sub}</span> : null}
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
  const [scope, setScope] = useState(() => readLs('cc.scope', 'all'));
  const [display, setDisplay] = useState(() => (readLs('cc.display', 'native') === 'usd' ? 'usd' : 'native'));
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [coolUntil, setCoolUntil] = useState(0);
  const [showInactive, setShowInactive] = useState(false);
  const [, setTick] = useState(0);
  const seq = useRef(0);
  const lastLoad = useRef(0);
  const loadRef = useRef(null);

  // Reads the fast SQLite snapshot endpoint. Previous data stays on screen while it loads.
  const load = useCallback(async () => {
    const id = ++seq.current;
    const qs = new URLSearchParams();
    if (range === 'custom') {
      if (!from || !to) return;
      qs.set('from', from); qs.set('to', to);
    } else qs.set('range', range);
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

  useEffect(() => { load(); }, [load]);

  // No auto-reload. Only the relative "Synced Xm ago" label ticks; a stale tab re-reads on focus.
  useEffect(() => {
    const iv = setInterval(() => setTick((n) => n + 1), 30000);
    const onVis = () => {
      if (!document.hidden && Date.now() - lastLoad.current > 5 * 60000) loadRef.current();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => { clearInterval(iv); document.removeEventListener('visibilitychange', onVis); };
  }, []);

  const pickRange = (id) => {
    setRange(id);
    if (id !== 'custom') writeLs('cc.range', id);
  };
  const pickScope = (v) => { setScope(v); writeLs('cc.scope', v); };
  const pickDisplay = (v) => { setDisplay(v); writeLs('cc.display', v); };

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

  const all = data?.all;
  const stores = useMemo(() => (data?.stores || []), [data]);
  const okStores = stores.filter((s) => !s.error);
  const slug = scope !== 'all' && okStores.some((s) => s.slug === scope) ? scope : 'all';
  const store = slug === 'all' ? null : okStores.find((s) => s.slug === slug);

  const view = useMemo(() => {
    if (!data) return null;
    if (!store) {
      if (!all) return null;
      const channels = {};
      for (const [c] of CHANNELS) channels[c] = { orders: 0, revenue: null };
      for (const s of okStores) {
        if (!all.stores_included?.includes(s.slug)) continue;
        for (const [c] of CHANNELS) channels[c].orders += s.channels?.[c]?.orders || 0;
      }
      return { label: 'All stores', cur: 'USD', totals: all.totals, mom: all.momentum, series: all.series?.usd || [], funnel: all.funnel, channels, showRevenue: false, usdMissing: false };
    }
    const wantUsd = display === 'usd';
    const usd = wantUsd && store.totals.usd;
    return {
      label: store.name,
      cur: usd ? 'USD' : store.currency,
      totals: usd ? store.totals.usd : store.totals.native,
      mom: usd ? store.momentum.usd : store.momentum.native,
      series: (usd ? store.series?.usd : store.series?.native) || [],
      funnel: store.funnel,
      channels: store.channels || {},
      showRevenue: true,
      usdMissing: wantUsd && !store.totals.usd,
    };
  }, [data, store, all, okStores, display]);

  const issues = useMemo(() => {
    if (!data) return [];
    const list = [];
    const add = (t) => { if (!list.includes(t)) list.push(t); };
    (data.warnings || []).forEach((w) => add(humanWarn(w)));
    (all?.stores_excluded || []).forEach((x) => { if (x.reason !== 'error') add(`${x.slug} excluded: ${WARN_TEXT[x.reason] || String(x.reason).replace(/_/g, ' ')}`); });
    stores.forEach((s) => { if (s.error) add(`${s.slug}: ${s.error}`); });
    if (view?.usdMissing) add(`${store.name}: USD rate missing — showing native`);
    return list;
  }, [data, all, stores, view, store]);

  const body = () => {
    if (!data) {
      return (
        <>
          <div className="cc-kpis">{[0, 1, 2, 3, 4, 5].map((i) => <div key={i} className="ux-kpi"><Skeleton w="40%" h={12} /><Skeleton w="60%" h={28} style={{ marginTop: 8 }} /><Skeleton h={28} style={{ marginTop: 'auto' }} /></div>)}</div>
          <div className="cc-panel">{[0, 1, 2].map((i) => <div key={i} style={{ padding: 10 }}><Skeleton h={14} /></div>)}</div>
        </>
      );
    }
    if (!view) return <div className="cc-empty">No data for this range.</div>;
    const t = view.totals;
    const cur = view.cur;
    const fmt = (v) => fmtMoney(v, cur);
    const pts = view.series;
    const dates = pts.map((p) => p.date);
    const singleDay = range === 'today' || range === 'yesterday' || (range === 'custom' && from && from === to);
    const dp = (pick, inverse) => {
      if (!singleDay) return null;
      const pct = deltaPct(pts, pick);
      return pct == null ? null : <Delta pct={pct} inverse={inverse} title={range === 'today' ? 'vs previous day · today is partial' : 'vs previous day'} />;
    };
    const est = t.cogs_is_estimate || t.fees_is_estimate;
    const mom = view.mom?.google;
    const fun = view.funnel || {};
    const steps = [['Sessions', fun.sessions], ['ATC', fun.atc], ['IC', fun.ic], ['Purchases', fun.purchases]];
    const chTotal = CHANNELS.reduce((s, [c]) => s + (view.channels[c]?.orders || 0), 0);
    const mer = t.mer ?? div(t.revenue_net, t.ad_cost);
    const gRoas = t.google_server_roas ?? mom?.d3?.roas ?? null;

    const rows = [];
    for (const st of stores) {
      if (st.error) { rows.push({ key: st.slug, error: st.error, name: st.slug }); continue; }
      const u = st.totals.usd || st.totals.native;
      const usdOk = !!st.totals.usd;
      rows.push({
        key: st.slug, name: st.name, currency: st.currency, totals: u, native: st.currency !== 'USD' ? st.totals.native : null,
        nativeCur: st.currency, cur: usdOk ? 'USD' : st.currency, sync: st.sync,
        mom: (usdOk ? st.momentum.usd : st.momentum.native)?.google,
        inactive: !(u.orders > 0 || u.ad_cost > 0),
      });
    }
    const inactiveCount = rows.filter((r) => r.inactive).length;
    const shownRows = rows.filter((r) => r.error || showInactive || !r.inactive || r.key === slug);

    return (
      <>
        <div className="cc-kpis">
          <KpiCard label="Net revenue" value={fmt(t.revenue_net)} values={pts.map((p) => p.revenue_net)} dates={dates} format={fmt} delta={dp((p) => p.revenue_net)} />
          <KpiCard label="Orders" value={fmtInt(t.orders)} sub={t.aov != null ? `AOV ${fmt(t.aov)}` : null} values={pts.map((p) => p.orders)} dates={dates} format={fmtInt} delta={dp((p) => p.orders)} />
          <KpiCard label="Ad spend" value={fmt(t.ad_cost)} sub={`G ${fmt(t.google_spend)} · M ${fmt(t.meta_spend)}`} values={pts.map((p) => p.ad_cost)} dates={dates} format={fmt} delta={dp((p) => p.ad_cost, true)} />
          <KpiCard
            label={est ? 'Net profit · est.' : 'Net profit'}
            value={fmt(t.profit)}
            valueTone={t.profit < 0 ? 'neg' : ''}
            sub={t.margin_pct == null ? null : `${(t.margin_pct * 100).toFixed(1)}%`}
            title={est ? 'COGS and/or payment fees are estimates for some days' : undefined}
            values={pts.map((p) => p.profit)} dates={dates} format={fmt} delta={dp((p) => p.profit)}
          />
          <KpiCard label="MER" value={mer == null ? '—' : `${mer.toFixed(2)}x`} title="Net revenue ÷ ad spend" values={pts.map((p) => div(p.revenue_net, p.ad_cost))} dates={dates} format={(v) => `${Number(v).toFixed(2)}x`} />
          <section className="ux-kpi" title="Google server ROAS">
            <div className="ux-kpi-row"><span className="ux-kpi-label">Google server ROAS</span></div>
            <b className="ux-kpi-value">{fmtRoas(gRoas)}</b>
            <div className="cc-pills">
              {[['Today', 'd1'], ['3d', 'd3'], ['7d', 'd7']].map(([lbl, k]) => (
                <span key={k} className="cc-pill" title={mom?.[k] ? `value ${mom[k].value} / spend ${mom[k].spend}` : 'unavailable'}>{lbl} <RoasPill value={mom?.[k]?.roas ?? null} /></span>
              ))}
            </div>
          </section>
        </div>

        <div className="cc-panel cc-stores">
          <div className="cc-panel-head">
            <span>Stores · USD</span>
            {inactiveCount > 0 ? (
              <button type="button" className="cc-link" onClick={() => setShowInactive((v) => !v)}>{showInactive ? 'Hide inactive' : `Show inactive (${inactiveCount})`}</button>
            ) : null}
          </div>
          <div className="cc-scroll">
            <table className="cc-table">
              <thead>
                <tr><th>Store</th><th>Net revenue</th><th>Orders</th><th>Ad spend</th><th>Net profit</th><th>Margin</th><th>MER</th><th>Google ROAS</th></tr>
              </thead>
              <tbody>
                {shownRows.map((r) => {
                  if (r.error) return <tr key={r.key} className="cc-err-row"><td colSpan={8}>{r.name}: {r.error}</td></tr>;
                  const f = (v) => fmtMoney(v, r.cur);
                  const nf = (v) => fmtMoney(v, r.nativeCur);
                  const rt = r.totals;
                  const rMer = rt.mer ?? div(rt.revenue_net, rt.ad_cost);
                  const sub = (field) => (r.native ? <small className="cc-native">{nf(r.native[field])}</small> : null);
                  return (
                    <tr key={r.key} aria-selected={r.key === slug} onClick={() => pickScope(r.key === slug ? 'all' : r.key)}>
                      <td>
                        <span className="cc-name">
                          {r.sync ? <Dot kind={SYNC_KIND[r.sync.status] || 'idle'} title={syncTitle(r.sync)} /> : null}
                          {r.name}
                        </span>
                      </td>
                      <td>{f(rt.revenue_net)}{sub('revenue_net')}</td>
                      <td>{fmtInt(rt.orders)}</td>
                      <td>{f(rt.ad_cost)}{sub('ad_cost')}</td>
                      <td className={rt.profit < 0 ? 'cc-neg' : ''}>{f(rt.profit)}{sub('profit')}</td>
                      <td>{rt.margin_pct == null ? '—' : `${(rt.margin_pct * 100).toFixed(1)}%`}</td>
                      <td>{rMer == null ? '—' : `${rMer.toFixed(2)}x`}</td>
                      <td><RoasPill value={rt.google_server_roas ?? r.mom?.d3?.roas ?? null} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className="cc-break">
          <Disclosure title="Profit bridge" meta={fmt(t.profit)}>
            <dl className="cc-kv">
              <Pair k="Gross sales" v={fmt(t.gross)} />
              <Pair k="− Discounts" v={fmt(t.discounts)} />
              <Pair k="− Refunds" v={fmt(t.refunds)} />
              <Pair k="− Chargebacks" v={fmt(t.chargebacks)} />
              <Pair k="= Net revenue" v={fmt(t.revenue_net)} total />
              <Pair k={`− COGS${t.cogs_is_estimate ? ' (est.)' : ''}`} v={fmt(t.cogs)} />
              <Pair k={`− Payment fees${t.fees_is_estimate ? ' (est.)' : ''}`} v={fmt(t.fees)} />
              <Pair k="− Google spend" v={fmt(t.google_spend)} />
              <Pair k="− Meta spend" v={fmt(t.meta_spend)} />
              <Pair k="− Media buyer fee" v={fmt(t.mb_fee)} />
              <Pair k="− Chargeback fees" v={fmt(t.chargeback_fees)} />
              <Pair k="= Net profit" v={fmt(t.profit)} cls={t.profit < 0 ? 'cc-neg' : ''} total />
            </dl>
            <p className="cc-foot">Includes Online Store + Shop App · refunds by refund date</p>
          </Disclosure>
          <Disclosure title="Channels" meta={`${fmtInt(chTotal)} orders`}>
            <div className="cc-chan">
              {CHANNELS.map(([c, label]) => {
                const ch = view.channels[c] || {};
                const share = chTotal > 0 ? ((ch.orders || 0) / chTotal) * 100 : 0;
                return (
                  <FragmentRow key={c} label={label} share={share} text={view.showRevenue ? `${fmtInt(ch.orders)} · ${fmtMoney(ch.revenue, cur)}` : fmtInt(ch.orders)} />
                );
              })}
            </div>
          </Disclosure>
          <Disclosure title="Funnel" meta={`${fmtInt(fun.sessions)} sessions`}>
            <div className="cc-fun cc-fun-row">
              {steps.map(([label, v], i) => {
                const prev = i ? steps[i - 1][1] : null;
                const conv = i && prev > 0 ? `${((v / prev) * 100).toFixed(1)}%` : i ? '—' : null;
                return (
                  <div key={label}>
                    <small>{label}{conv ? ` · ${conv}` : ''}</small>
                    <b>{fmtInt(v)}</b>
                  </div>
                );
              })}
            </div>
          </Disclosure>
        </div>
      </>
    );
  };

  const synced = data?.synced_at ? `Synced ${timeAgo(data.synced_at)}` : (data ? 'Not synced yet' : '');

  return (
    <div className={`hub-page cc${loading && data ? ' cc-updating' : ''}`}>
      <div className="cc-toolbar">
        <div className="cc-tl">
          <DatePill
            value={range}
            presets={RANGES}
            onChange={pickRange}
            custom={{ from, to, onApply: (f, t) => { setFrom(f); setTo(t); setRange('custom'); } }}
          />
          <select className="ux-select" aria-label="Scope" value={slug} onChange={(e) => pickScope(e.target.value)}>
            <option value="all">All stores · USD</option>
            {okStores.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
          </select>
          {store && store.currency !== 'USD' ? (
            <div className="ux-seg" role="radiogroup" aria-label="Currency">
              {[['native', store.currency], ['usd', 'USD']].map(([id, text]) => (
                <button key={id} type="button" role="radio" aria-checked={display === id} className={display === id ? 'on' : ''} onClick={() => pickDisplay(id)}>{text}</button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="cc-tr">
          {loading && data ? <span className="cc-dot" title="updating" /> : null}
          <span className="cc-updated">{cooling ? 'Refreshing…' : synced}</span>
          <IconButton icon="refresh" label={cooling ? 'Refreshing…' : 'Refresh'} busy={cooling} onClick={refresh} disabled={cooling} />
        </div>
      </div>
      {error ? <Banner kind="bad">{error}</Banner> : null}
      <AlertStrip issues={issues} />
      {body()}
    </div>
  );
}

function FragmentRow({ label, share, text }) {
  return (
    <>
      <span>{label}</span>
      <span className="cc-bar"><i style={{ width: `${share}%` }} /></span>
      <span className="n">{text}</span>
    </>
  );
}
