// P&L desk (R107 → R108). Three views of the same month:
//   Overview — where profit stands, where it is heading, what each channel returns.
//   Weekly   — the old weekly ROAS grid.
//   Monthly  — the full day-by-day sheet (read-only until Edit).
// One DB-only request per month. Refresh is the one call that updates everything.
// Drop supplier invoice PDFs anywhere on the page.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { timeAgo } from '../ads/format.js';
import { Icon } from '../ui.jsx';
import { Seg, Sheet } from '../Sheet.jsx';
import { ChannelMark, Flag } from '../brand.jsx';
import { CogsPanel, ChangesPanel, FixedPanel, ImportPanel, SettingsPanel } from './PnlPanels.jsx';

const LS = 'pnl.desk.';
const ls = {
  get(k, d) { try { const v = localStorage.getItem(LS + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(LS + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

const SYM = { USD: '$', GBP: '£', CAD: '$', EUR: '€' };
const FLAG_BY_CUR = { USD: 'US', GBP: 'GB', CAD: 'CA', EUR: 'EU', AUD: 'AU' };
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function money(v, cur, { dp = 2, sign = false } = {}) {
  if (v == null || !Number.isFinite(Number(v))) return '';
  const n = Number(v);
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return `${n < 0 ? '−' : sign && n > 0 ? '+' : ''}${SYM[cur] ?? ''}${s}`;
}
const money0 = (v, cur, o = {}) => money(v, cur, { dp: Math.abs(Number(v)) >= 10 ? 0 : 2, ...o });
const pct = (v, dp = 0) => (v == null ? '' : `${(Number(v) * 100).toFixed(dp)}%`);
const x2 = (v) => (v == null ? '' : Number(v).toFixed(2));
const int = (v) => (v == null ? '' : Math.round(Number(v)).toLocaleString('en-US'));
const dayLabel = (date) => `${SHORT[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`;

function addMonth(m, n) {
  const [y, mm] = m.split('-').map(Number);
  return new Date(Date.UTC(y, mm - 1 + n, 1)).toISOString().slice(0, 7);
}
const monthTitle = (m) => `${SHORT[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

/** ROAS colour grade. ≥ great (3) is the one that should jump out. */
function roasTone(v, s, be) {
  if (v == null || !Number.isFinite(Number(v))) return '';
  const n = Number(v);
  if (n >= (s?.roas_great ?? 3)) return 'r-great';
  if (n >= (s?.roas_good ?? 2)) return 'r-good';
  if (be && n >= be) return 'r-ok';
  if (n >= 1) return 'r-low';
  return 'r-bad';
}
const tone = (v) => (v == null ? '' : Number(v) < 0 ? 'neg' : 'pos');

function Roas({ v, s, be }) {
  if (v == null) return <span className="pnl-dim">—</span>;
  return <span className={`pnl-roas ${roasTone(v, s, be)}`}>{x2(v)}</span>;
}

// ── Column registry (Monthly) ───────────────────────────────────────────
function columns(cur, adsCur) {
  const s = cur; const a = adsCur || 'CAD';
  return [
    { id: 'revenue', label: 'Revenue', edit: 'revenue', fmt: (v) => money(v.revenue, s), hint: 'Online Store, after discounts, before refunds. Shop sales are separate.' },
    { id: 'refunds', label: 'Refunds', edit: 'refunds', fmt: (v) => money(v.refunds || null, s), hint: 'Refunds on the day money went back, incl. chargebacks' },
    { id: 'fees', label: 'Fees', edit: 'fees', fmt: (v) => money(v.fees, s), hint: 'Shopify Payments fees per order + payout FX + chargeback fees' },
    { id: 'gads_ads', label: a, mark: 'google', edit: 'gads_ads', fmt: (v) => money(v.gads_ads, a), hint: `Google spend (${a})` },
    { id: 'gads_store', label: s, mark: 'google', fmt: (v) => money(v.gads_store, s), hint: 'Google spend in store currency' },
    { id: 'mb_fee', label: 'MB', fmt: (v) => money(v.mb_fee || null, s), hint: 'Media buyer fee' },
    { id: 'roas', label: 'ROAS', mark: 'google', fmt: null, roas: 'roas', hint: 'Revenue ÷ Google spend' },
    { id: 'shop_rev', label: 'Rev', mark: 'shop', edit: 'shop_rev', fmt: (v) => money(v.shop_rev || null, s), hint: 'Shop app sales' },
    { id: 'shop_ads', label: 'Ads', mark: 'shop', edit: 'shop_ads', fmt: (v) => money(v.shop_ads || null, s), hint: 'Shop campaigns: typed, or Shop orders × CAC' },
    { id: 'shop_roas', label: 'ROAS', mark: 'shop', fmt: null, roas: 'shop_roas' },
    { id: 'meta_ads', label: 'Ads', mark: 'meta', edit: 'meta_ads', fmt: (v) => money(v.meta_ads, s), off: true },
    { id: 'cogs', label: 'COGS', edit: 'cogs', fmt: (v) => money(v.cogs, s), hint: 'Per order: invoice → Shopify cost → target %' },
    { id: 'cogs_pct', label: 'COGS %', fmt: (v) => pct(v.cogs_pct) },
    { id: 'va', label: 'VA', edit: 'va', fmt: (v) => money(v.va, s), off: true },
    { id: 'profit', label: 'Profit', fmt: (v) => money(v.profit, s), profit: 'profit', hint: 'Before fixed costs' },
    { id: 'fixed', label: 'Fixed', fmt: (v) => money(v.fixed || null, s), off: true },
    { id: 'net_profit', label: 'Net', fmt: (v) => money(v.net_profit, s), profit: 'net_profit', hint: 'After fixed costs' },
    { id: 'profit_pct', label: 'Margin', fmt: (v) => pct(v.net_pct ?? v.profit_pct, 1) },
    { id: 'poas', label: 'POAS', fmt: (v) => x2(v.poas), off: true },
    { id: 'orders', label: 'Orders', edit: 'orders', fmt: (v) => int(v.orders) },
    { id: 'aov', label: 'AOV', fmt: (v) => money(v.aov, s), off: true },
    { id: 'clicks', label: 'Clicks', edit: 'clicks', fmt: (v) => int(v.clicks), off: true },
    { id: 'cvr', label: 'CVR', fmt: (v) => pct(v.cvr, 2), off: true },
    { id: 'cpc_ads', label: `CPC ${a}`, fmt: (v) => money(v.cpc_ads, a), off: true },
    { id: 'cpc_store', label: 'CPC', fmt: (v) => money(v.cpc_store, s) },
    { id: 'fx', label: 'FX', fmt: (v) => (v.fx == null ? '' : Number(v.fx).toFixed(4)), off: true, hint: `${a} → ${s}` },
  ];
}

const SRC_TITLE = {
  manual: 'Typed in the desk', ledger: 'Shopify orders', live: 'Live sync', shopday: 'Google spend in the shop day',
  sheet: 'Old Google Sheet', invoice: 'Supplier invoices (exact)', shopify: 'Shopify product cost', topup: 'Top-up % for the month', est: 'Estimate',
};

function ColHead({ c }) {
  return <th title={c.hint}>{c.mark ? <span className="pnl-th"><ChannelMark id={c.mark} size={12} />{c.label}</span> : c.label}</th>;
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

function cellView(c, v, s, be) {
  if (c.roas) return <Roas v={v[c.roas]} s={s} be={c.roas === 'roas' ? be : null} />;
  return c.fmt(v);
}

function ActionCell({ row, onAction, editing }) {
  const detail = (row.action_detail || []).map((d) => `${d.campaign ? `${d.campaign}: ` : ''}${d.text}`).join('\n');
  return (
    <td className={`pnl-c-action${editing ? ' pnl-edit' : ''}`} title={detail || (editing ? 'Log a change' : undefined)} onClick={editing ? () => onAction(row.date) : undefined}>
      {row.action}
    </td>
  );
}

function DaysTable({ data, cols, onEdit, onAction, editing }) {
  const [cell, setCell] = useState(null);
  const s = data.settings;
  const be = data.overview?.beroas;
  const save = async (row, col, raw) => {
    setCell(null);
    const val = String(raw).trim();
    const prev = row.src[col.edit] === 'manual' ? row.v[col.edit] : null;
    if (val === '' && prev == null) return;
    const n = Number(val.replace(/[^0-9.-]/g, ''));
    if (val !== '' && n === Number(row.v[col.edit]) && row.src[col.edit] === 'manual') return;
    await onEdit(row.date, col.edit, val === '' ? null : n);
  };
  const t = data.total;
  return (
    <div className="pnl-scroll">
      <table className={`pnl-table${editing ? ' is-editing' : ''}`}>
        <thead>
          <tr>
            <th className="pnl-sticky pnl-c-date">Day</th>
            {cols.map((c) => <ColHead key={c.id} c={c} />)}
            <th className="pnl-c-action">Action</th>
            <th>Week</th>
          </tr>
        </thead>
        <tbody>
          {data.days.map((row) => (
            <tr key={row.date} className={[row.future ? 'pnl-future' : '', row.provisional ? 'pnl-prov' : '', row.dow === 'Sun' ? 'pnl-sun' : '', row.date === data.today ? 'pnl-today' : ''].join(' ')}>
              <td className="pnl-sticky pnl-c-date" title={row.provisional ? 'Still settling' : undefined}>
                <span className="pnl-dow">{row.dow.slice(0, 2)}</span>{Number(row.date.slice(8, 10))}
              </td>
              {cols.map((c) => {
                const src = c.edit ? row.src[c.edit] : (c.id === 'cogs_pct' ? row.src.cogs : null);
                const canEdit = editing && c.edit;
                const cls = [
                  c.profit && row.v[c.profit] != null && row.has_data ? `pnl-${tone(row.v[c.profit])}` : '',
                  canEdit ? 'pnl-edit' : '',
                  src && (editing || ['manual', 'invoice', 'est'].includes(src)) ? `pnl-src-${src}` : '',
                ].join(' ');
                const isEd = cell && cell.date === row.date && cell.col === c.id;
                return (
                  <td key={c.id} className={cls} title={src ? SRC_TITLE[src] : undefined}
                    onClick={canEdit && !isEd ? () => setCell({ date: row.date, col: c.id }) : undefined}>
                    {isEd ? <EditCell value={row.v[c.edit]} onSave={(v) => save(row, c, v)} onCancel={() => setCell(null)} /> : (row.future && !row.has_data ? '' : cellView(c, row.v, s, be))}
                  </td>
                );
              })}
              <ActionCell row={row} onAction={onAction} editing={editing} />
              <td>{row.week_roas != null ? <Roas v={row.week_roas} s={s} be={be} /> : ''}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td className="pnl-sticky pnl-c-date">Total</td>
            {cols.map((c) => <td key={c.id} className={c.profit && t[c.profit] != null ? `pnl-${tone(t[c.profit])}` : ''}>{cellView(c, t, s, be)}</td>)}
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
  const s = data.settings;
  const be = data.overview?.beroas;
  const DOWS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const rows = [
    ['Revenue', (v) => money0(v.revenue, cur)],
    [<span key="g" className="pnl-th"><ChannelMark id="google" size={12} />Spend</span>, (v) => money0(v.gads_store, cur)],
    ['ROAS', (v) => <Roas v={v.roas} s={s} be={be} />, 'roas'],
    [<span key="s" className="pnl-th"><ChannelMark id="shop" size={12} />Shop</span>, (v) => money0(v.shop_rev || null, cur)],
    ['Profit', (v) => money0(v.net_profit ?? v.profit, cur), 'profit'],
  ];
  return (
    <div className="pnl-scroll pnl-scroll-wk">
      <table className="pnl-table pnl-wk">
        <thead>
          <tr><th className="pnl-sticky pnl-c-wk" />{DOWS.map((d) => <th key={d}>{d}</th>)}<th>Week</th></tr>
        </thead>
        {data.weeks.map((w) => (
          <tbody key={w.from} className="pnl-wk-block">
            <tr className="pnl-wk-head">
              <td className="pnl-sticky pnl-c-wk">Week {w.n}</td>
              {w.days.map((d) => <td key={d.date} className={d.in_month ? '' : 'pnl-out'}>{dayLabel(d.date)}</td>)}
              <td />
            </tr>
            {rows.map(([label, f, kind], i) => (
              <tr key={i}>
                <td className="pnl-sticky pnl-c-wk pnl-wk-label">{label}</td>
                {w.days.map((d) => {
                  const show = d.has_data && !d.future;
                  const p = d.v.net_profit ?? d.v.profit;
                  const cls = [d.in_month ? '' : 'pnl-out', show && kind === 'profit' && p != null ? `pnl-${tone(p)}` : ''].join(' ');
                  return <td key={d.date} className={cls}>{show ? f(d.v) : ''}</td>;
                })}
                <td className={['pnl-wk-total', kind === 'profit' ? `pnl-${tone(w.total.net_profit ?? w.total.profit)}` : ''].join(' ')}>{f(w.total)}</td>
              </tr>
            ))}
            {w.actions.length ? (
              <tr className="pnl-wk-action">
                <td className="pnl-sticky pnl-c-wk pnl-wk-label">Action</td>
                {w.days.map((d) => <td key={d.date} className={d.in_month ? '' : 'pnl-out'} title={d.action || undefined}>{d.action}</td>)}
                <td />
              </tr>
            ) : null}
          </tbody>
        ))}
      </table>
    </div>
  );
}

// ── Overview ────────────────────────────────────────────────────────────
function Bars({ series, cur, today }) {
  const vals = series.map((p) => Number(p.profit) || 0);
  const max = Math.max(1, ...vals.map(Math.abs));
  const hasNeg = vals.some((v) => v < 0);
  const W = 100 / Math.max(series.length, 1);
  const H = 120; const zero = hasNeg ? H * (max / (max + Math.max(0, -Math.min(...vals)) || 1)) : H;
  const scale = hasNeg ? H / (max + Math.max(0, -Math.min(...vals))) : H / max;
  return (
    <div className="pnl-bars" role="img" aria-label="Daily profit">
      <svg viewBox={`0 0 100 ${H}`} preserveAspectRatio="none">
        <line x1="0" x2="100" y1={zero} y2={zero} className="pnl-bars-zero" />
        {series.map((p, i) => {
          const v = Number(p.profit) || 0;
          const h = Math.max(Math.abs(v) * scale, p.has_data ? 0.8 : 0);
          return <rect key={p.date} x={i * W + W * 0.15} width={W * 0.7} y={v >= 0 ? zero - h : zero} height={h} className={`${v < 0 ? 'neg' : 'pos'}${p.date === today ? ' today' : ''}`}><title>{`${dayLabel(p.date)} · ${money(p.profit, cur)}${p.roas != null ? ` · ROAS ${x2(p.roas)}` : ''}`}</title></rect>;
        })}
      </svg>
      <div className="pnl-bars-x"><span>{series[0] ? dayLabel(series[0].date) : ''}</span><span>{series.length ? dayLabel(series[series.length - 1].date) : ''}</span></div>
    </div>
  );
}

function Overview({ data, onPanel }) {
  const o = data.overview;
  const cur = data.store.currency;
  const s = data.settings;
  const gross = o.revenue || 0;
  const isCurrent = data.today.slice(0, 7) === data.month;
  const P = o.periods;
  return (
    <div className="pnl-ov">
      <section className="pnl-hero">
        <div className="pnl-hero-main">
          <span className="pnl-k">Net profit · {isCurrent ? 'month to date' : monthTitle(data.month)}</span>
          <b className={`pnl-big ${tone(o.net_profit)}`}>{money0(o.net_profit, cur)}</b>
          <span className="pnl-hero-sub">
            {o.margin != null ? <>{pct(o.margin, 1)} margin</> : null}
            {isCurrent && o.projected != null ? <> · on pace for <b className={tone(o.projected)}>{money0(o.projected, cur)}</b></> : null}
          </span>
        </div>
        <div className="pnl-kpi"><span className="pnl-k">Revenue</span><b>{money0(gross, cur)}</b></div>
        <div className="pnl-kpi"><span className="pnl-k">Ad spend</span><b>{money0(o.ads, cur)}</b></div>
        <div className="pnl-kpi"><span className="pnl-k">ROAS</span><b><Roas v={o.roas} s={s} be={o.beroas} /></b>{o.beroas ? <small>break-even {x2(o.beroas)}</small> : null}</div>
        <div className="pnl-kpi"><span className="pnl-k">MER</span><b>{o.mer != null ? x2(o.mer) : '—'}</b><small>all revenue ÷ all ads</small></div>
      </section>

      {o.alerts.length ? (
        <section className="pnl-alerts">
          {o.alerts.map((a, i) => (
            <button key={i} type="button" className={`pnl-alert ${a.tone}`} onClick={a.action ? () => onPanel(a.action) : undefined} disabled={!a.action}>
              <i />{a.text}{a.value != null ? <b>{money0(a.value, cur)}</b> : null}{a.action ? <Icon name="chevron-right" size={12} /> : null}
            </button>
          ))}
        </section>
      ) : null}

      <div className="pnl-ov-grid">
        <section className="pnl-card">
          <header><h3>Daily profit</h3><span className="pnl-k">after fixed costs</span></header>
          <Bars series={o.series} cur={cur} today={data.today} />
          <table className="pnl-periods">
            <thead><tr><th /><th>Revenue</th><th>Ads</th><th>ROAS</th><th>Profit</th></tr></thead>
            <tbody>
              {[['Today', P.today], ['Yesterday', P.yesterday], ['Last 7 days', P.last7]].filter(([, p]) => p).map(([label, p]) => (
                <tr key={label}>
                  <td>{label}</td><td>{money0(p.revenue, cur)}</td><td>{money0(p.ads, cur)}</td>
                  <td><Roas v={p.roas} s={s} be={o.beroas} /></td>
                  <td className={tone(p.profit)}>{money0(p.profit, cur)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section className="pnl-card">
          <header><h3>Where the money went</h3><span className="pnl-k">% of revenue</span></header>
          <div className="pnl-fall">
            {o.lines.map((l) => (
              <div key={l.id} className={`pnl-fall-row${l.id === 'revenue' ? ' top' : ''}`}>
                <span className="pnl-fall-l">{['google', 'meta', 'shop'].includes(l.id) ? <ChannelMark id={l.id} size={12} /> : null}{l.label}</span>
                <span className="pnl-fall-bar"><i style={{ width: `${Math.min(100, l.id === 'revenue' ? 100 : l.pct || 0)}%` }} /></span>
                <span className="pnl-fall-p">{l.id === 'revenue' ? '' : `${Math.round(l.pct || 0)}%`}</span>
                <span className="pnl-fall-v">{money0(l.value, cur)}</span>
              </div>
            ))}
            <div className="pnl-fall-row net">
              <span className="pnl-fall-l">Net profit</span>
              <span className="pnl-fall-bar"><i className={tone(o.net_profit)} style={{ width: `${Math.min(100, Math.abs(gross ? (o.net_profit / gross) * 100 : 0))}%` }} /></span>
              <span className="pnl-fall-p">{gross ? `${Math.round((o.net_profit / gross) * 100)}%` : ''}</span>
              <span className={`pnl-fall-v ${tone(o.net_profit)}`}>{money0(o.net_profit, cur)}</span>
            </div>
          </div>
          <footer className="pnl-card-foot">
            <button type="button" className="pnl-link" onClick={() => onPanel('fixed')}>{o.fixed_month ? `Fixed costs ${money0(o.fixed_month, cur)}/mo` : 'Add fixed costs'}</button>
            <CogsLine o={o} onPanel={onPanel} cur={cur} />
          </footer>
        </section>
      </div>

      {o.channels.length ? (
        <section className="pnl-card">
          <header><h3>Channels</h3><span className="pnl-k">Reported = ad platform · Actual = our orders</span></header>
          <div className="pnl-chan-wrap">
            <table className="pnl-chan">
              <thead><tr><th /><th>Spend</th><th>Reported</th><th>ROAS</th><th>Actual</th><th>ROAS</th></tr></thead>
              <tbody>
                {o.channels.map((c) => (
                  <tr key={c.id}>
                    <td><span className="pnl-chan-name"><ChannelMark id={c.id} size={16} />{c.label}{c.estimate ? <small title="Shop orders × CAC (Settings)">est.</small> : null}</span></td>
                    <td>{money0(c.spend, cur)}</td>
                    <td className="pnl-dim">{c.platform_value != null ? money0(c.platform_value, cur) : '—'}</td>
                    <td>{c.roas_platform != null ? <Roas v={c.roas_platform} s={s} /> : <span className="pnl-dim">—</span>}</td>
                    <td>{money0(c.actual_value, cur)}</td>
                    <td><Roas v={c.roas_actual} s={s} be={c.id === 'google' ? o.beroas : null} /></td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr><td>Blended</td><td>{money0(o.ads, cur)}</td><td /><td /><td>{money0(gross, cur)}</td><td><Roas v={o.mer} s={s} /></td></tr>
              </tfoot>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}

function CogsLine({ o, onPanel, cur }) {
  const c = o.cogs;
  if (!c.orders_costed) return <button type="button" className="pnl-link" onClick={() => onPanel('cogs')}>Invoices</button>;
  return (
    <button type="button" className="pnl-link" onClick={() => onPanel('cogs')}>
      COGS {pct(c.invoiced_pct)} invoiced{c.cancelled_lost ? ` · ${money0(c.cancelled_lost, cur)} lost on cancels` : ''}
    </button>
  );
}

function ColumnPicker({ all, hidden, onChange }) {
  return (
    <div className="pnl-colpick">
      {all.map((c) => (
        <label key={c.id}>
          <input type="checkbox" checked={!hidden.includes(c.id)} onChange={(e) => onChange(e.target.checked ? hidden.filter((h) => h !== c.id) : [...hidden, c.id])} />
          {c.mark ? <ChannelMark id={c.mark} size={12} /> : null}{c.label}
        </label>
      ))}
      <button type="button" className="pnl-link" onClick={() => onChange(all.filter((c) => c.off).map((c) => c.id))}>Reset</button>
    </div>
  );
}

function Menu({ items, onPick }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const off = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    window.addEventListener('mousedown', off);
    return () => window.removeEventListener('mousedown', off);
  }, [open]);
  return (
    <div className="pnl-menu" ref={ref}>
      <button type="button" className="pnl-btn pnl-icon" aria-label="More" aria-expanded={open} onClick={() => setOpen(!open)}>•••</button>
      {open ? (
        <div className="pnl-menu-pop" role="menu">
          {items.map(([id, label]) => <button key={id} type="button" role="menuitem" onClick={() => { setOpen(false); onPick(id); }}>{label}</button>)}
        </div>
      ) : null}
    </div>
  );
}

// ── Invoice drop (anywhere on the page) ─────────────────────────────────
async function uploadPdf(file, store) {
  const headers = { 'Content-Type': 'application/pdf' };
  try { const pw = sessionStorage.getItem('moar.admin'); if (pw) headers['X-Admin-Password'] = pw; } catch { /* none */ }
  const res = await fetch(`/api/pnl/desk/invoices/drop?store=${encodeURIComponent(store)}&name=${encodeURIComponent(file.name)}`, { method: 'POST', headers, body: file });
  const r = await res.json().catch(() => ({}));
  if (!res.ok) return { status: 'error', file: file.name, error: r.error || `Upload failed (${res.status})` };
  return r;
}

function DropResults({ results, busy, cur, onClose, onReview }) {
  if (!results.length && !busy) return null;
  const added = results.filter((r) => r.status === 'added');
  const total = added.reduce((t, r) => t + (Number(r.total) || 0), 0);
  const orders = added.reduce((t, r) => t + (r.orders || 0), 0);
  const other = results.filter((r) => r.status !== 'added');
  return (
    <div className="pnl-toast" role="status">
      <div className="pnl-toast-head">
        <b>{busy ? `Reading ${busy}…` : `${added.length} invoice${added.length === 1 ? '' : 's'} added`}</b>
        {!busy ? <button type="button" className="pnl-x" aria-label="Close" onClick={onClose}>×</button> : null}
      </div>
      {added.length ? <div className="pnl-toast-sub">{orders} orders · {money(total, added[0]?.currency || cur)}</div> : null}
      {other.length ? (
        <ul>
          {other.map((r, i) => (
            <li key={i} className={r.status}>
              <span>{r.file}</span>
              <em>{r.status === 'duplicate' ? 'already added' : r.status === 'review' ? <button type="button" className="pnl-link" onClick={() => onReview(r)}>check</button> : r.error || r.status}</em>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function PnlDesk() {
  const [stores, setStores] = useState([]);
  const [store, setStore] = useState(() => ls.get('store', ''));
  const [month, setMonth] = useState(() => ls.get('month', '') || new Date().toISOString().slice(0, 7));
  const [view, setView] = useState(() => { const v = ls.get('view', 'overview'); return ['overview', 'weeks', 'days'].includes(v) ? v : 'overview'; });
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState('');
  const [actionDate, setActionDate] = useState('');
  const [editing, setEditing] = useState(false);
  const [refreshMsg, setRefreshMsg] = useState('');
  const [drag, setDrag] = useState(false);
  const [drop, setDrop] = useState({ busy: '', results: [] });
  const [review, setReview] = useState(null);
  const dragDepth = useRef(0);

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
  useEffect(() => { ls.set('view', view); if (view !== 'days') setEditing(false); }, [view]);

  const allCols = useMemo(() => columns(data?.store.currency || 'USD', data?.store.ads_currency), [data?.store.currency, data?.store.ads_currency]);
  const [hidden, setHidden] = useState(() => ls.get(`cols2.${store}`, null));
  useEffect(() => { setHidden(ls.get(`cols2.${store}`, null)); }, [store]);
  const hiddenIds = hidden ?? allCols.filter((c) => c.off).map((c) => c.id);
  const setHiddenIds = (ids) => { setHidden(ids); ls.set(`cols2.${store}`, ids); };
  const cols = allCols.filter((c) => !hiddenIds.includes(c.id));

  const onEdit = async (date, field, value) => {
    try { await api('/api/pnl/desk/cell', { method: 'PUT', body: { store, date, field, value } }); await load(); }
    catch (e) { setErr(e.message); }
  };
  const refresh = async (full = false) => {
    setBusy(true); setRefreshMsg('');
    try {
      const r = await api('/api/pnl/desk/refresh', { method: 'POST', body: { store, month, full } });
      if (r.status === 'cooldown') setRefreshMsg(`Try again in ${r.retry_after_sec}s`);
      else {
        const failed = ['orders', 'snapshots', 'ads_shopday', 'changes'].filter((k) => r[k]?.status === 'error');
        setRefreshMsg(failed.length ? `Updated · ${failed.join(', ')} failed` : (r.orders?.backfill === 'in_progress' ? 'Updated · loading order history…' : 'Up to date'));
      }
      await load();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };

  const onFiles = async (files) => {
    const pdfs = [...files].filter((f) => /pdf$/i.test(f.type) || /\.pdf$/i.test(f.name));
    if (!pdfs.length) { setErr('Drop PDF invoices.'); return; }
    const results = [];
    for (let i = 0; i < pdfs.length; i++) {
      setDrop({ busy: `${i + 1} of ${pdfs.length}`, results: [...results] });
      try { results.push(await uploadPdf(pdfs[i], store)); } catch (e) { results.push({ status: 'error', file: pdfs[i].name, error: e.message }); }
    }
    setDrop({ busy: '', results });
    await load();
  };
  const dragProps = {
    onDragEnter: (e) => { if (![...(e.dataTransfer?.types || [])].includes('Files')) return; e.preventDefault(); dragDepth.current += 1; setDrag(true); },
    onDragOver: (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); },
    onDragLeave: () => { dragDepth.current = Math.max(0, dragDepth.current - 1); if (!dragDepth.current) setDrag(false); },
    onDrop: (e) => { e.preventDefault(); dragDepth.current = 0; setDrag(false); if (e.dataTransfer?.files?.length) onFiles(e.dataTransfer.files); },
  };

  const cur = data?.store.currency;
  const storeOpts = stores.map((s) => [s.slug, <span key={s.slug} className="pnl-store"><Flag code={FLAG_BY_CUR[s.currency]} size={11} />{s.name}</span>]);
  const menu = [
    ['cogs', 'Invoices & COGS'],
    ['fixed', 'Fixed costs'],
    ['changes', 'Ad changes'],
    ...(view === 'days' ? [['cols', 'Columns']] : []),
    ['rebuild', 'Rebuild whole month'],
    ['import', 'Import old sheet'],
    ['settings', 'Settings'],
  ];
  const pick = (id) => {
    if (id === 'rebuild') { refresh(true); return; }
    if (id === 'changes') setActionDate('');
    setPanel(id);
  };
  const synced = data?.ledger?.last_run && (!data.synced_at || data.ledger.last_run > data.synced_at) ? data.ledger.last_run : data?.synced_at;

  return (
    <div className={`pnl-page${drag ? ' is-drag' : ''}`} {...dragProps}>
      <div className="pnl-bar">
        <div className="pnl-bar-l">
          {storeOpts.length > 1 ? <Seg value={store} options={storeOpts} onChange={setStore} label="Store" /> : null}
          <div className="pnl-month">
            <button type="button" aria-label="Previous month" onClick={() => setMonth(addMonth(month, -1))}>‹</button>
            <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" />
            <span>{monthTitle(month)}</span>
            <button type="button" aria-label="Next month" onClick={() => setMonth(addMonth(month, 1))}>›</button>
          </div>
          <Seg value={view} options={[['overview', 'Overview'], ['weeks', 'Weekly'], ['days', 'Monthly']]} onChange={setView} label="View" />
        </div>
        <div className="pnl-bar-r">
          <span className="pnl-meta" title={data ? `Shop day: ${data.store.shop_tz}` : undefined}>{refreshMsg || (synced ? `Updated ${timeAgo(synced) || 'just now'}` : '')}</span>
          {view === 'days' ? (
            <button type="button" className={`pnl-btn${editing ? ' on' : ''}`} aria-pressed={editing} onClick={() => setEditing(!editing)}>{editing ? 'Done' : 'Edit'}</button>
          ) : null}
          <button type="button" className="pnl-btn pnl-primary" onClick={() => refresh(false)} disabled={busy || !store} title="Shopify orders, Google spend and budget changes — one call">
            <span className={busy ? 'ux-spin' : ''}><Icon name="refresh" size={14} /></span>{busy ? 'Updating' : 'Refresh'}
          </button>
          <Menu items={menu} onPick={pick} />
        </div>
      </div>
      {err ? <div className="pnl-err">{err}</div> : null}
      {data ? (
        <>
          {view === 'overview' ? <Overview data={data} onPanel={setPanel} /> : null}
          {view === 'weeks' ? <WeeksView data={data} /> : null}
          {view === 'days' ? (
            <>
              <DaysTable data={data} cols={cols} onEdit={onEdit} onAction={(d) => { setActionDate(d); setPanel('changes'); }} editing={editing} />
              <Targets data={data} />
              {editing ? <div className="pnl-legend"><span><i className="pnl-key pnl-src-manual" />typed</span><span><i className="pnl-key pnl-src-invoice" />invoice</span><span><i className="pnl-key pnl-src-est" />estimate</span><span>Click a cell to type. Empty = back to live.</span></div> : null}
            </>
          ) : null}
          {!data.ledger?.ready ? <div className="pnl-meta pnl-note">Order history is loading from Shopify. Revenue uses the daily sync until it finishes.</div> : null}
        </>
      ) : (!err ? <div className="pnl-loading">Loading…</div> : null)}

      {drag ? <div className="pnl-drop"><div><Icon name="upload" size={22} /><b>Drop invoices</b><span>WinWin PDFs — one or many</span></div></div> : null}
      <DropResults results={drop.results} busy={drop.busy} cur={cur} onClose={() => setDrop({ busy: '', results: [] })} onReview={(r) => { setReview(r); setPanel('cogs'); }} />

      <Sheet open={panel === 'cols'} onClose={() => setPanel('')} title="Columns">
        <ColumnPicker all={allCols} hidden={hiddenIds} onChange={setHiddenIds} />
      </Sheet>
      <Sheet open={panel === 'settings'} onClose={() => setPanel('')} title="P&L settings" className="quick">
        {data ? <SettingsPanel store={store} settings={data.settings} currency={cur} onSaved={load} /> : null}
      </Sheet>
      <Sheet open={panel === 'cogs'} onClose={() => { setPanel(''); setReview(null); }} title="Invoices & COGS" className="quick">
        {data ? <CogsPanel store={store} currency={cur} month={month} overview={data.overview} review={review} onFiles={onFiles} onChanged={load} /> : null}
      </Sheet>
      <Sheet open={panel === 'fixed'} onClose={() => setPanel('')} title="Fixed costs" className="quick">
        {data ? <FixedPanel store={store} currency={cur} month={month} onChanged={load} /> : null}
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

function Targets({ data }) {
  const t = data.targets;
  const s = data.settings;
  return (
    <div className="pnl-targets">
      <table className="pnl-mini">
        <thead><tr><th>Target ROAS</th><th>@ {pct(t.cogs_target_pct)} COGS</th><th>@ actual {pct(t.cogs_actual_pct, 1)}</th></tr></thead>
        <tbody>
          <tr><td>Break-even</td><td><Roas v={t.at_target.beroas} s={s} /></td><td><Roas v={t.at_actual?.beroas} s={s} /></td></tr>
          {t.at_target.troas.map((r, i) => <tr key={r.margin}><td>{pct(r.margin)} margin</td><td><Roas v={r.roas} s={s} /></td><td><Roas v={t.at_actual?.troas[i]?.roas} s={s} /></td></tr>)}
        </tbody>
      </table>
      <table className="pnl-mini">
        <tbody>
          <tr><td>COGS</td><td>{pct(t.cogs_actual_pct, 1)}</td></tr>
          <tr><td>Fees</td><td>{pct(t.fee_pct, 1)}</td></tr>
          <tr><td>Refunds</td><td>{pct(t.refund_pct, 1)}</td></tr>
        </tbody>
      </table>
    </div>
  );
}
