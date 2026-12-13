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

function RoasCard({ label, m }) {
  return (
    <div className="cc-roas-card">
      <div className="cc-roas-title">{label}</div>
      <div className="cc-roas-cells">
        {[['Today', 'd1'], ['3d', 'd3'], ['7d', 'd7']].map(([t, k]) => {
          const w = m?.[k];
          return (
            <div key={k} className="cc-roas-cell" title={w ? `value ${w.value} / spend ${w.spend}` : 'unavailable'}>
              <RoasPill value={w?.roas ?? null} />
              <small>{t}</small>
            </div>
          );
        })}
      </div>
    </div>
  );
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

  const pickRange = (id) => {
    setRange(id);
    if (id !== 'custom') writeLs('cc.range', id);
  };
  const pickScope = (v) => { setScope(v); writeLs('cc.scope', v); };
  const pickDisplay = (v) => { setDisplay(v); writeLs('cc.display', v); };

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
    const aov = (p) => div(p.revenue_net, p.orders);
    const cac = (p) => div(p.ad_cost, p.orders);
    const approx = t.profit_days_missing > 0;
    const cacTotal = div(t.ad_cost, t.orders);
    const mom = view.mom;
    const fun = view.funnel || {};
    const steps = [['Sessions', fun.sessions], ['ATC', fun.atc], ['IC', fun.ic], ['Purchases', fun.purchases]];
    const chTotal = CHANNELS.reduce((s, [c]) => s + (view.channels[c]?.orders || 0), 0);

    const rows = [{ key: 'all', name: 'All stores', cur: 'USD', totals: all?.totals, mom: all?.momentum, sync: null }];
    for (const s of stores) {
      if (s.error) { rows.push({ key: s.slug, error: s.error, name: s.slug }); continue; }
      const usd = display === 'usd' && s.totals.usd;
      rows.push({ key: s.slug, name: s.name, cur: usd ? 'USD' : s.currency, totals: usd ? s.totals.usd : s.totals.native, mom: usd ? s.momentum.usd : s.momentum.native, sync: s.sync });
    }
    const roas3 = (m) => ({ tip: `Today ${fmtRoas(m?.d1?.roas)} · 3d ${fmtRoas(m?.d3?.roas)} · 7d ${fmtRoas(m?.d7?.roas)}`, v: m?.d3?.roas ?? null });

    return (
      <>
        <div className="cc-kpis">
          <KpiCard label="Sales" value={fmt(t.revenue_net)} values={pts.map((p) => p.revenue_net)} dates={dates} format={fmt} delta={dp((p) => p.revenue_net)} />
          <KpiCard
            label="Net Profit"
            value={`${approx ? '~' : ''}${fmt(t.profit)}`}
            valueTone={t.profit < 0 ? 'neg' : ''}
            sub={t.margin_pct == null ? null : `${(t.margin_pct * 100).toFixed(1)}%`}
            title={approx ? 'some days incomplete' : undefined}
            values={pts.map((p) => p.profit)} dates={dates} format={fmt} delta={dp((p) => p.profit)}
          />
          <KpiCard label="Orders" value={fmtInt(t.orders)} values={pts.map((p) => p.orders)} dates={dates} format={fmtInt} delta={dp((p) => p.orders)} />
          <KpiCard label="AOV" value={fmt(t.aov)} values={pts.map(aov)} dates={dates} format={fmt} delta={dp(aov)} />
          <KpiCard label="Ad Spend" value={fmt(t.ad_cost)} title={`Google ${fmt(t.google_spend)} · Meta ${fmt(t.meta_spend)}`} values={pts.map((p) => p.ad_cost)} dates={dates} format={fmt} delta={dp((p) => p.ad_cost, true)} />
          <KpiCard
            label="Blended CAC"
            value={cacTotal == null ? '—' : fmt(cacTotal)}
            title="Total ad spend ÷ orders (all customers; new-customer split not available)"
            values={pts.map(cac)} dates={dates} format={fmt} delta={dp(cac, true)}
          />
        </div>

        <div className="cc-roas">
          <RoasCard label="Google server ROAS" m={mom?.google} />
          <RoasCard label="Meta server ROAS" m={mom?.meta} />
        </div>

        <div className="cc-panel cc-stores">
          <div className="cc-panel-head"><span>Stores</span></div>
          <div className="cc-scroll">
            <table className="cc-table">
              <thead>
                <tr><th>Store</th><th>Sales</th><th>Net profit</th><th>Orders</th><th>AOV</th><th>Ad spend</th><th>Google ROAS</th><th>Meta ROAS</th></tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  if (r.error) return <tr key={r.key} className="cc-err-row"><td colSpan={8}>{r.name}: {r.error}</td></tr>;
                  if (!r.totals) return null;
                  const f = (v) => fmtMoney(v, r.cur);
                  const g = roas3(r.mom?.google); const m = roas3(r.mom?.meta);
                  const selected = (r.key === 'all' && slug === 'all') || r.key === slug;
                  return (
                    <tr key={r.key} aria-selected={selected} onClick={() => pickScope(r.key)}>
                      <td>
                        <span className="cc-name">
                          {r.sync ? <Dot kind={SYNC_KIND[r.sync.status] || 'idle'} title={syncTitle(r.sync)} /> : null}
                          {r.name}<span className="cc-cur">{r.cur}</span>
                        </span>
                      </td>
                      <td>{f(r.totals.revenue_net)}</td>
                      <td className={r.totals.profit < 0 ? 'cc-neg' : ''}>{f(r.totals.profit)}</td>
                      <td>{fmtInt(r.totals.orders)}</td>
                      <td>{f(r.totals.aov)}</td>
                      <td>{f(r.totals.ad_cost)}</td>
                      <td title={g.tip}><RoasPill value={g.v} /></td>
                      <td title={m.tip}><RoasPill value={m.v} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        <div className="cc-break">
          <Disclosure title="Profit bridge" meta={`${approx ? '~' : ''}${fmt(t.profit)}`}>
            <dl className="cc-kv">
              <Pair k="Sales" v={fmt(t.revenue_net)} />
              <Pair k="Refunds & chargebacks" v={`−${fmt(t.refunds_chargebacks)}`} sub={`CB ${fmt(t.chargebacks)} · fees ${fmt(t.chargeback_fees)}`} />
              <Pair k="COGS" v={`−${fmt(t.cogs)}`} />
              <Pair k="Ad cost" v={`−${fmt(t.ad_cost)}`} sub={`Google ${fmt(t.google_spend)} · Meta ${fmt(t.meta_spend)}`} />
              <Pair k="Net profit" v={`${approx ? '~' : ''}${fmt(t.profit)}`} cls={t.profit < 0 ? 'cc-neg' : ''} total />
            </dl>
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
            <div className="cc-fun">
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

  return (
    <div className="hub-page cc">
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
          {store ? (
            <div className="ux-seg" role="radiogroup" aria-label="Currency">
              {[['native', store.currency], ['usd', 'USD']].map(([id, text]) => (
                <button key={id} type="button" role="radio" aria-checked={display === id} className={display === id ? 'on' : ''} onClick={() => pickDisplay(id)}>{text}</button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="cc-tr">
          <span className="cc-updated">{data ? `updated ${timeAgo(data.generated_at)}` : loading ? 'loading…' : ''}</span>
          <IconButton icon="refresh" label="Refresh" busy={loading} onClick={() => load(true)} />
          <IconButton icon="sync" label="Sync now" busy={syncing} onClick={syncNow} disabled={syncing} />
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
