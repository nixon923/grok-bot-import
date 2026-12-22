// R107 P&L desk: the Google Sheets P&L, per store, in the desk.
// Days = the old month tab. Weeks = the old weekly ROAS grid. One DB-only
// request per month; Refresh is the only path to Google / Shopify.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { timeAgo } from '../ads/format.js';
import { Icon } from '../ui.jsx';
import { Seg, Sheet } from '../Sheet.jsx';
import { RefreshButton } from '../RefreshButton.jsx';
import { CogsPanel, ChangesPanel, ImportPanel, SettingsPanel } from './PnlPanels.jsx';

const LS = 'pnl.desk.';
const ls = {
  get(k, d) { try { const v = localStorage.getItem(LS + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(LS + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

const SYM = { USD: '$', GBP: '£', CAD: '$', EUR: '€' };
const MONTH_NAMES = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function money(v, cur, { dp = 2 } = {}) {
  if (v == null || !Number.isFinite(Number(v))) return '';
  const n = Number(v);
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return `${n < 0 ? '-' : ''}${SYM[cur] ?? ''}${s}`;
}
const pct = (v, dp = 0) => (v == null ? '' : `${(Number(v) * 100).toFixed(dp)}%`);
const x2 = (v) => (v == null ? '' : Number(v).toFixed(2));
const int = (v) => (v == null ? '' : Math.round(Number(v)).toLocaleString('en-US'));
const dayLabel = (date) => `${SHORT[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;

function addMonth(m, n) {
  const [y, mm] = m.split('-').map(Number);
  const d = new Date(Date.UTC(y, mm - 1 + n, 1));
  return d.toISOString().slice(0, 7);
}
function monthTitle(m) { return `${SHORT[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`; }

// Column registry. edit = input field the cell writes; fmt(v, ctx) renders.
function columns(cur, adsCur) {
  const s = cur; const a = adsCur || 'CAD';
  return [
    { id: 'revenue', label: 'Revenue', edit: 'revenue', fmt: (v) => money(v.revenue, s), sum: true },
    { id: 'refunds', label: 'Refunds', edit: 'refunds', fmt: (v) => money(v.refunds || null, s), sum: true },
    { id: 'fees', label: 'Fees', edit: 'fees', fmt: (v) => money(v.fees, s), sum: true, hint: 'Payment + processing fees (Shopify Payments, FX conversion, chargeback fees)' },
    { id: 'gads_ads', label: `GAds ${a}`, edit: 'gads_ads', fmt: (v) => money(v.gads_ads, a), sum: true },
    { id: 'gads_store', label: `GAds ${s}`, fmt: (v) => money(v.gads_store, s), sum: true, hint: 'Google spend in store currency (FX + card fee)' },
    { id: 'mb_fee', label: 'MB Fee', fmt: (v) => money(v.mb_fee || null, s), sum: true },
    { id: 'roas', label: 'ROAS', fmt: (v) => x2(v.roas), roas: true },
    { id: 'shop_rev', label: 'Shop Rev', edit: 'shop_rev', fmt: (v) => money(v.shop_rev, s), sum: true },
    { id: 'shop_ads', label: 'Shop Ads', edit: 'shop_ads', fmt: (v) => money(v.shop_ads, s), sum: true },
    { id: 'shop_roas', label: 'Shop ROAS', fmt: (v) => x2(v.shop_roas) },
    { id: 'meta_ads', label: 'Meta', edit: 'meta_ads', fmt: (v) => money(v.meta_ads, s), sum: true, off: true },
    { id: 'cogs', label: 'COGS', edit: 'cogs', fmt: (v) => money(v.cogs, s), sum: true },
    { id: 'cogs_pct', label: 'COGS %', fmt: (v) => pct(v.cogs_pct) },
    { id: 'va', label: 'VA', edit: 'va', fmt: (v) => money(v.va, s), sum: true, off: true },
    { id: 'profit', label: 'Profit', fmt: (v) => money(v.profit, s), profit: true },
    { id: 'profit_pct', label: 'Profit %', fmt: (v) => pct(v.profit_pct, 1) },
    { id: 'poas', label: 'POAS', fmt: (v) => x2(v.poas) },
    { id: 'orders', label: 'Orders', edit: 'orders', fmt: (v) => int(v.orders), off: true },
    { id: 'aov', label: 'AOV', fmt: (v) => money(v.aov, s), off: true },
    { id: 'clicks', label: 'Clicks', edit: 'clicks', fmt: (v) => int(v.clicks), off: true },
    { id: 'cvr', label: 'CVR', fmt: (v) => pct(v.cvr, 2), off: true },
    { id: 'cpc_ads', label: `CPC ${a}`, fmt: (v) => money(v.cpc_ads, a) },
    { id: 'cpc_store', label: `CPC ${s}`, fmt: (v) => money(v.cpc_store, s) },
    { id: 'fx', label: 'FX', fmt: (v) => (v.fx == null ? '' : Number(v.fx).toFixed(4)), off: true, hint: `${a} → ${s}` },
  ];
}

const SRC_TITLE = {
  manual: 'Typed in the desk', live: 'Live (Shopify / Google sync)', shopday: 'Google spend re-bucketed into the shop day',
  sheet: 'Imported from the old Google Sheet', invoice: 'Supplier invoice (exact)', topup: 'Top-up % for the month', est: 'Estimate',
};

function roasTone(v, s) {
  if (v == null) return '';
  if (v >= (s?.roas_great ?? 3.5)) return 'pnl-great';
  if (v >= (s?.roas_good ?? 2)) return 'pnl-good';
  return 'pnl-bad';
}

function EditCell({ value, onSave, onCancel }) {
  const [v, setV] = useState(value == null ? '' : String(value));
  const done = useRef(false);
  const finish = (fn) => { if (done.current) return; done.current = true; fn(); };
  return (
    <input
      className="pnl-input" autoFocus inputMode="decimal" value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => finish(() => onSave(v))}
      onKeyDown={(e) => { if (e.key === 'Enter') finish(() => onSave(v)); if (e.key === 'Escape') finish(onCancel); }}
    />
  );
}

function DaysTable({ data, cols, onEdit, onAction, showDiff }) {
  const [editing, setEditing] = useState(null);
  const cur = data.store.currency;
  const s = data.settings;
  const save = async (row, col, raw) => {
    setEditing(null);
    const val = String(raw).trim();
    const prev = row.src[col.edit] === 'manual' ? row.v[col.edit] : null;
    if (val === '' && prev == null) return;
    if (val !== '' && Number(val.replace(/[^0-9.-]/g, '')) === Number(row.v[col.edit]) && row.src[col.edit] === 'manual') return;
    await onEdit(row.date, col.edit, val === '' ? null : Number(val.replace(/[^0-9.-]/g, '')));
  };
  const t = data.total;
  const mName = MONTH_NAMES[Number(data.month.slice(5, 7)) - 1];
  return (
    <div className="pnl-scroll">
      <table className="pnl-table">
        <thead>
          <tr>
            <th className="pnl-sticky pnl-c-day">Day</th>
            <th className="pnl-sticky pnl-c-date">Date</th>
            {cols.map((c) => <th key={c.id} title={c.hint}>{c.label}</th>)}
            <th className="pnl-c-action">Action</th>
            <th>Week</th>
          </tr>
        </thead>
        <tbody>
          {data.days.map((row) => (
            <tr key={row.date} className={[row.future ? 'pnl-future' : '', row.provisional ? 'pnl-prov' : '', row.dow === 'Sun' ? 'pnl-sun' : ''].join(' ')}>
              <td className="pnl-sticky pnl-c-day">{row.dow}</td>
              <td className="pnl-sticky pnl-c-date" title={row.provisional ? 'Provisional: still settling' : undefined}>{dayLabel(row.date)}{row.provisional ? <i className="pnl-prov-dot" /> : null}</td>
              {cols.map((c) => {
                const src = c.edit ? row.src[c.edit] : (c.id === 'cogs_pct' ? row.src.cogs : null);
                const diff = c.edit && showDiff ? row.diff[c.edit] : undefined;
                const cls = [
                  c.roas && !row.future && row.has_data ? roasTone(row.v.roas, s) : '',
                  c.profit && row.v.profit != null ? (row.v.profit < 0 ? 'pnl-neg-bg' : 'pnl-pos-bg') : '',
                  c.edit ? 'pnl-edit' : '',
                  src ? `pnl-src-${src}` : '',
                  diff !== undefined ? 'pnl-diff' : '',
                ].join(' ');
                const isEd = editing && editing.date === row.date && editing.col === c.id;
                const title = [src ? SRC_TITLE[src] : '', diff !== undefined ? `Sheet: ${money(diff, c.id === 'gads_ads' ? data.store.ads_currency : cur)}` : ''].filter(Boolean).join(' · ');
                return (
                  <td key={c.id} className={cls} title={title || undefined}
                    onClick={c.edit && !isEd ? () => setEditing({ date: row.date, col: c.id }) : undefined}>
                    {isEd ? <EditCell value={row.v[c.edit]} onSave={(v) => save(row, c, v)} onCancel={() => setEditing(null)} /> : (row.future && !row.has_data ? '' : c.fmt(row.v))}
                  </td>
                );
              })}
              <td className="pnl-c-action pnl-edit" onClick={() => onAction(row.date)} title={row.action || 'Log a change'}>{row.action}</td>
              <td className={row.week_roas != null ? roasTone(row.week_roas, s) : ''}>{x2(row.week_roas)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td className="pnl-sticky pnl-c-day pnl-total-label" colSpan={2}>{mName}</td>
            {cols.map((c) => (
              <td key={c.id} className={[c.roas ? roasTone(t.roas, s) : '', c.profit && t.profit != null ? (t.profit < 0 ? 'pnl-neg-bg' : 'pnl-pos-bg') : ''].join(' ')}>{c.fmt(t)}</td>
            ))}
            <td className="pnl-c-action" />
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

function WeeksView({ data }) {
  const cur = data.store.currency;
  const a = data.store.ads_currency || 'CAD';
  const s = data.settings;
  const DOWS = ['MON', 'TUES', 'WED', 'THURS', 'FRI', 'SAT', 'SUN'];
  const rows = [
    ['REVENUE', (v) => money(v.revenue, cur)],
    [`ADS (${a})`, (v) => money(v.gads_ads, a)],
    [`ADS (${cur})`, (v) => money(v.gads_store, cur)],
    ['ROAS', (v) => x2(v.roas), 'roas'],
    ['PROFIT', (v) => money(v.profit, cur), 'profit'],
  ];
  const t = data.total;
  const fxShown = data.days.find((d) => d.v.fx != null)?.v.fx;
  return (
    <div className="pnl-weeks">
      <div className="pnl-scroll">
        <table className="pnl-table pnl-wk">
          <thead>
            <tr><th className="pnl-sticky pnl-c-wk" />{DOWS.map((d) => <th key={d}>{d}</th>)}<th>WEEK</th></tr>
          </thead>
          {data.weeks.map((w) => (
            <tbody key={w.from} className="pnl-wk-block">
              <tr className="pnl-wk-head">
                <td className="pnl-sticky pnl-c-wk">WEEK {w.n}</td>
                {w.days.map((d) => <td key={d.date} className={d.in_month ? '' : 'pnl-out'}>{dayLabel(d.date)}</td>)}
                <td>WEEK</td>
              </tr>
              {rows.map(([label, f, kind]) => (
                <tr key={label}>
                  <td className="pnl-sticky pnl-c-wk pnl-wk-label">{label}</td>
                  {w.days.map((d) => {
                    const show = d.has_data && !d.future;
                    const cls = [d.in_month ? '' : 'pnl-out', show && kind === 'roas' ? roasTone(d.v.roas, s) : '', show && kind === 'profit' && d.v.profit != null ? (d.v.profit < 0 ? 'pnl-neg' : 'pnl-pos') : ''].join(' ');
                    return <td key={d.date} className={cls}>{show ? f(d.v) : ''}</td>;
                  })}
                  <td className={[kind === 'roas' ? roasTone(w.total.roas, s) : '', kind === 'profit' && w.total.profit != null ? (w.total.profit < 0 ? 'pnl-neg' : 'pnl-pos') : ''].join(' ')}>{f(w.total)}</td>
                </tr>
              ))}
              <tr className="pnl-wk-action">
                <td className="pnl-sticky pnl-c-wk pnl-wk-label">ACTION</td>
                {w.days.map((d) => <td key={d.date} className={d.in_month ? '' : 'pnl-out'} title={d.action || undefined}>{d.action}</td>)}
                <td />
              </tr>
            </tbody>
          ))}
        </table>
      </div>
      <aside className="pnl-month-box">
        <div className="pnl-mb-head">MONTH</div>
        <dl>
          <dt>Revenue</dt><dd>{money(t.revenue, cur)}</dd>
          <dt>Ads ({a})</dt><dd>{money(t.gads_ads, a)}</dd>
          <dt>Ads ({cur})</dt><dd>{money(t.gads_store, cur)}</dd>
          <dt>ROAS</dt><dd className={roasTone(t.roas, s)}>{x2(t.roas)}</dd>
          <dt>Profit</dt><dd className={t.profit < 0 ? 'pnl-neg' : 'pnl-pos'}>{money(t.profit, cur)}</dd>
        </dl>
        {fxShown ? <div className="pnl-mb-fx">{a} → {cur} <b>{Number(fxShown).toFixed(4)}</b></div> : null}
      </aside>
    </div>
  );
}

function Targets({ data }) {
  const t = data.targets;
  const row = (label, a, b) => <tr key={label}><td>{label}</td><td>{a}</td><td>{b}</td></tr>;
  return (
    <div className="pnl-targets">
      <table className="pnl-mini">
        <thead><tr><th>Target</th><th>@ {pct(t.cogs_target_pct)} COGS</th><th>@ actual {pct(t.cogs_actual_pct, 1)}</th></tr></thead>
        <tbody>
          {row('BEROAS', x2(t.at_target.beroas), x2(t.at_actual?.beroas))}
          {t.at_target.troas.map((r, i) => row(`TROAS ${pct(r.margin)}`, x2(r.roas), x2(t.at_actual?.troas[i]?.roas)))}
        </tbody>
      </table>
      <table className="pnl-mini">
        <tbody>
          <tr><td>Current COGS %</td><td>{pct(t.cogs_actual_pct, 2)}</td></tr>
          <tr><td>Fees %</td><td>{pct(t.fee_pct, 2)}</td></tr>
          <tr><td>Refunds %</td><td>{pct(t.refund_pct, 2)}</td></tr>
          {data.topup ? <tr><td>Top-up COGS</td><td>{money(data.topup.amount_store, data.store.currency)}{data.topup.share != null ? ` · ${pct(data.topup.share)} share` : ''}</td></tr> : null}
        </tbody>
      </table>
    </div>
  );
}

function Quality({ q }) {
  const bits = [];
  if (q.live) bits.push(`${q.live} live`);
  if (q.sheet) bits.push(`${q.sheet} sheet`);
  if (q.manual_cells) bits.push(`${q.manual_cells} manual`);
  const cogs = [q.cogs_invoice ? `${q.cogs_invoice} invoiced` : '', q.cogs_topup ? `${q.cogs_topup} top-up` : '', q.cogs_est ? `${q.cogs_est} est` : ''].filter(Boolean).join(' / ');
  return (
    <div className="pnl-quality">
      <span>{bits.join(' · ') || 'No data'}</span>
      {cogs ? <span>COGS {cogs}</span> : null}
      {q.ads_shopday ? <span title="Google spend moved into the shop's own day">{q.ads_shopday} shop-day ads</span> : null}
      {q.provisional ? <span className="pnl-warn">{q.provisional} provisional</span> : null}
      {q.diffs ? <span className="pnl-warn" title="Imported sheet value differs from what the desk shows">{q.diffs} sheet diffs</span> : null}
    </div>
  );
}

function ColumnPicker({ all, hidden, onChange }) {
  return (
    <div className="pnl-colpick">
      {all.map((c) => (
        <label key={c.id}>
          <input type="checkbox" checked={!hidden.includes(c.id)} onChange={(e) => onChange(e.target.checked ? hidden.filter((h) => h !== c.id) : [...hidden, c.id])} />
          {c.label}
        </label>
      ))}
      <button type="button" className="pnl-link" onClick={() => onChange(all.filter((c) => c.off).map((c) => c.id))}>Reset</button>
    </div>
  );
}

export function PnlDesk() {
  const [stores, setStores] = useState([]);
  const [store, setStore] = useState(() => ls.get('store', ''));
  const [month, setMonth] = useState(() => ls.get('month', '') || new Date().toISOString().slice(0, 7));
  const [view, setView] = useState(() => ls.get('view', 'days'));
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState('');
  const [actionDate, setActionDate] = useState('');
  const [showDiff, setShowDiff] = useState(() => ls.get('diff', true));
  const [refreshMsg, setRefreshMsg] = useState('');

  useEffect(() => {
    api('/api/pnl/desk/stores').then((r) => {
      setStores(r.stores || []);
      if (!store || !(r.stores || []).some((s) => s.slug === store)) setStore(r.stores?.[0]?.slug || '');
    }).catch((e) => setErr(e.message));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async () => {
    if (!store || !month) return;
    setErr('');
    try { setData(await api(`/api/pnl/desk/month?store=${encodeURIComponent(store)}&month=${month}`)); }
    catch (e) { setErr(e.message); }
  }, [store, month]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { ls.set('store', store); }, [store]);
  useEffect(() => { ls.set('month', month); }, [month]);
  useEffect(() => { ls.set('view', view); }, [view]);
  useEffect(() => { ls.set('diff', showDiff); }, [showDiff]);

  const allCols = useMemo(() => columns(data?.store.currency || 'USD', data?.store.ads_currency), [data?.store.currency, data?.store.ads_currency]);
  const [hidden, setHidden] = useState(() => ls.get(`cols.${store}`, null));
  useEffect(() => { setHidden(ls.get(`cols.${store}`, null)); }, [store]);
  const hiddenIds = hidden ?? allCols.filter((c) => c.off).map((c) => c.id);
  const setHiddenIds = (ids) => { setHidden(ids); ls.set(`cols.${store}`, ids); };
  const cols = allCols.filter((c) => !hiddenIds.includes(c.id));

  const onEdit = async (date, field, value) => {
    try { await api('/api/pnl/desk/cell', { method: 'PUT', body: { store, date, field, value } }); await load(); }
    catch (e) { setErr(e.message); }
  };
  const refreshMonth = async () => {
    setBusy(true); setRefreshMsg('');
    try {
      const r = await api('/api/pnl/desk/refresh', { method: 'POST', body: { store, month } });
      if (r.status === 'cooldown') setRefreshMsg(`Wait ${r.retry_after_sec}s`);
      else {
        const parts = [];
        if (r.snapshots?.rows != null) parts.push(`${r.snapshots.rows} days`);
        if (r.ads_shopday?.status === 'ok') parts.push('shop-day ads');
        if (r.changes?.added) parts.push(`${r.changes.added} changes`);
        if ([r.snapshots, r.ads_shopday, r.changes].some((x) => x?.status === 'error')) parts.push('some sources failed');
        setRefreshMsg(parts.join(' · ') || 'Done');
      }
      await load();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  const storeOpts = stores.map((s) => [s.slug, s.name]);
  const cur = data?.store.currency;
  return (
    <div className="pnl-page">
      <div className="pnl-bar">
        <div className="pnl-bar-l">
          {storeOpts.length > 1 ? <Seg value={store} options={storeOpts} onChange={setStore} label="Store" /> : null}
          <div className="pnl-month">
            <button type="button" aria-label="Previous month" onClick={() => setMonth(addMonth(month, -1))}>‹</button>
            <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" />
            <span>{monthTitle(month)}</span>
            <button type="button" aria-label="Next month" onClick={() => setMonth(addMonth(month, 1))}>›</button>
          </div>
          <Seg value={view} options={[['days', 'Days'], ['weeks', 'Weeks']]} onChange={setView} label="View" />
        </div>
        <div className="pnl-bar-r">
          {data ? <span className="pnl-meta" title={`Shop day: ${data.store.shop_tz} · Ads account: ${data.store.ads_tz || '—'}`}>{cur} · {data.store.shop_tz.split('/').pop().replace('_', ' ')}{data.synced_at ? ` · ${timeAgo(data.synced_at) || 'just now'}` : ''}</span> : null}
          <button type="button" className="pnl-btn" onClick={refreshMonth} disabled={busy || !store} title="Rebuild this month from Shopify + Google (snapshots, shop-day ads, budget changes)">
            <span className={busy ? 'ux-spin' : ''}><Icon name="refresh" size={14} /></span>{busy ? 'Rebuilding…' : 'Rebuild month'}
          </button>
          {refreshMsg ? <span className="pnl-meta">{refreshMsg}</span> : null}
          <button type="button" className="pnl-btn" onClick={() => setPanel('cogs')}>COGS</button>
          <button type="button" className="pnl-btn" onClick={() => { setActionDate(''); setPanel('changes'); }}>Changes</button>
          <button type="button" className="pnl-btn" onClick={() => setPanel('cols')} aria-label="Columns"><Icon name="lines" size={14} /></button>
          <button type="button" className="pnl-btn" onClick={() => setPanel('import')}>Import</button>
          <button type="button" className="pnl-btn" onClick={() => setPanel('settings')} aria-label="Settings"><Icon name="gear" size={14} /></button>
        </div>
      </div>
      {err ? <div className="pnl-err">{err}</div> : null}
      {data ? (
        <>
          <div className="pnl-sub">
            <Quality q={data.quality} />
            <div className="pnl-sub-r">
              <label className="pnl-toggle"><input type="checkbox" checked={showDiff} onChange={(e) => setShowDiff(e.target.checked)} />Sheet diffs</label>
              <RefreshButton syncedAt={data.synced_at} onDone={load} onError={setErr} />
            </div>
          </div>
          {view === 'days'
            ? <DaysTable data={data} cols={cols} onEdit={onEdit} onAction={(d) => { setActionDate(d); setPanel('changes'); }} showDiff={showDiff} />
            : <WeeksView data={data} />}
          <Targets data={data} />
          <div className="pnl-legend">
            <span><i className="pnl-key pnl-src-manual" />manual</span>
            <span><i className="pnl-key pnl-src-sheet" />sheet</span>
            <span><i className="pnl-key pnl-src-invoice" />invoice</span>
            <span><i className="pnl-key pnl-src-est" />estimate</span>
            <span><i className="pnl-key pnl-diff" />differs from sheet</span>
            <span>Click a white cell to type over it. Empty = back to live.</span>
          </div>
        </>
      ) : (!err ? <div className="pnl-loading">Loading…</div> : null)}

      <Sheet open={panel === 'cols'} onClose={() => setPanel('')} title="Columns">
        <ColumnPicker all={allCols} hidden={hiddenIds} onChange={setHiddenIds} />
      </Sheet>
      <Sheet open={panel === 'settings'} onClose={() => setPanel('')} title="P&L settings" className="quick">
        {data ? <SettingsPanel store={store} settings={data.settings} onSaved={load} /> : null}
      </Sheet>
      <Sheet open={panel === 'cogs'} onClose={() => setPanel('')} title="COGS" className="quick">
        {data ? <CogsPanel store={store} currency={cur} month={month} onChanged={load} /> : null}
      </Sheet>
      <Sheet open={panel === 'changes'} onClose={() => setPanel('')} title="Ad changes" className="quick">
        {data ? <ChangesPanel store={store} month={month} date={actionDate} adsCurrency={data.store.ads_currency} onChanged={load} /> : null}
      </Sheet>
      <Sheet open={panel === 'import'} onClose={() => setPanel('')} title="Import old sheet" className="quick">
        <ImportPanel store={store} month={month} onImported={load} />
      </Sheet>
    </div>
  );
}
