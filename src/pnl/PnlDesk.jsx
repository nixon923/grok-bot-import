// P&L desk (R107 → R113). One store, or every store in USD. Three views of a month:
//   Overview — net profit, ROAS vs true break-even, revenue, ad spend; today /
//              yesterday / last 7; what needs attention; where each $100 goes.
//   Weekly   — a Mon–Sun calendar per week: revenue, ads, ROAS, profit, changes.
//   Monthly  — the day-by-day sheet, then break-even, fixed + variable costs,
//              medium-risk order outcomes (R113)
//              and product prices (one decision per tab).
// One DB-only request per month. Refresh is the one call that updates everything.
// Copy buttons give the media buyer yesterday + MTD, or the month, as plain text.
// Drop supplier invoice PDFs anywhere on the page.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { Icon } from '../ui.jsx';
import { Seg, Sheet } from '../Sheet.jsx';
import { ChannelMark } from '../brand.jsx';
import { RefreshButton, METRICS_REFRESHED } from '../RefreshButton.jsx';
import { CogsPanel, ChangesPanel, FixedPanel, ImportPanel, SettingsPanel, VariablePanel } from './PnlPanels.jsx';

const LS = 'pnl.desk.';
const ls = {
  get(k, d) { try { const v = localStorage.getItem(LS + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(LS + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

const SYM = { USD: '$', GBP: '£', CAD: '$', EUR: '€', AUD: '$' };
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ALL = 'all';

function money(v, cur, { dp = 2, sign = false } = {}) {
  if (v == null || !Number.isFinite(Number(v))) return '';
  const n = Number(v);
  const s = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return `${n < 0 ? '−' : sign && n > 0 ? '+' : ''}${SYM[cur] ?? ''}${s}`;
}
const money0 = (v, cur, o = {}) => money(v, cur, { dp: Math.abs(Number(v)) >= 100 ? 0 : 2, ...o });
const pct = (v, dp = 0) => (v == null || !Number.isFinite(Number(v)) ? '' : `${(Number(v) * 100).toFixed(dp)}%`);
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
const tone = (v) => (v == null || Math.abs(Number(v)) < 0.005 ? '' : Number(v) < 0 ? 'neg' : 'pos');

function Roas({ v, s, be }) {
  if (v == null || !Number.isFinite(Number(v))) return <span className="pnl-dim">—</span>;
  return <span className={`pnl-roas ${roasTone(v, s, be)}`}>{x2(v)}</span>;
}

// ── Column registry (Monthly) ───────────────────────────────────────────
function columns(cur, adsCur, channels = ['google']) {
  const s = cur; const a = adsCur || 'CAD';
  const on = (c) => channels.includes(c);
  return [
    { id: 'revenue', label: 'Revenue', edit: 'revenue', fmt: (v) => money(v.revenue, s), hint: 'Online Store, after discounts, before refunds. Shop sales are separate.' },
    { id: 'refunds', label: 'Refunds', edit: 'refunds', fmt: (v) => money(v.refunds || null, s), hint: 'Refunds on the day money went back, incl. chargebacks' },
    { id: 'fees', label: 'Fees', edit: 'fees', fmt: (v) => money(v.fees, s), hint: 'Real Shopify Payments fees per order (processing + payout and local-currency conversion). PayPal is estimated.' },
    { id: 'gads_ads', label: a, mark: 'google', edit: 'gads_ads', fmt: (v) => money(v.gads_ads, a), hint: `Google spend (${a})` },
    { id: 'gads_store', label: s, mark: 'google', fmt: (v) => money(v.gads_store, s), hint: 'Google spend in store currency (daily ECB rate)' },
    { id: 'mb_fee', label: 'MB', fmt: (v) => money(v.mb_fee || null, s), hint: 'Media buyer fee' },
    { id: 'roas', label: 'ROAS', mark: 'google', fmt: null, roas: 'roas', hint: 'Revenue ÷ Google spend (actual, not Google-reported)' },
    ...(on('shop') ? [
      { id: 'shop_rev', label: 'Rev', mark: 'shop', edit: 'shop_rev', fmt: (v) => money(v.shop_rev || null, s), hint: 'Shop app sales' },
      { id: 'shop_ads', label: 'Ads', mark: 'shop', edit: 'shop_ads', fmt: (v) => money(v.shop_ads || null, s), hint: 'Shop campaigns: typed, or Shop orders × CAC' },
      { id: 'shop_roas', label: 'ROAS', mark: 'shop', fmt: null, roas: 'shop_roas' },
    ] : []),
    ...(on('meta') ? [
      { id: 'meta_rev', label: 'Rev', mark: 'meta', fmt: (v) => money(v.meta_rev || null, s), hint: 'Orders whose last paid click was Meta' },
      { id: 'meta_ads', label: 'Ads', mark: 'meta', edit: 'meta_ads', fmt: (v) => money(v.meta_ads || null, s) },
      { id: 'meta_roas', label: 'ROAS', mark: 'meta', fmt: null, roas: 'meta_roas_actual' },
    ] : []),
    ...(on('email') ? [
      { id: 'email_rev', label: 'Rev', mark: 'email', fmt: (v) => money(v.email_rev || null, s), hint: 'Orders whose last click was email / SMS' },
      { id: 'email_ads', label: 'Cost', mark: 'email', edit: 'email_ads', fmt: (v) => money(v.email_ads || null, s), hint: 'Email tool / SMS cost (typed or from QuickBooks)' },
      { id: 'email_roas', label: 'ROAS', mark: 'email', fmt: null, roas: 'email_roas' },
    ] : []),
    { id: 'cogs', label: 'COGS', edit: 'cogs', fmt: (v) => money(v.cogs, s), hint: 'Per order: invoice → Shopify cost → target %' },
    { id: 'cogs_pct', label: 'COGS %', fmt: (v) => pct(v.cogs_pct) },
    { id: 'va', label: 'VA', edit: 'va', fmt: (v) => money(v.va || null, s), off: true },
    { id: 'other', label: 'Other', edit: 'other', fmt: (v) => money(v.other || null, s), off: true, hint: 'Other variable costs (typed)' },
    { id: 'var_costs', label: 'Var', fmt: (v) => money(v.var_costs || null, s), hint: 'Variable costs: chargeback.io alerts, AI credits, per-order and per-refund costs' },
    { id: 'profit', label: 'Profit', fmt: (v) => money(v.profit, s), profit: 'profit', hint: 'Before fixed costs' },
    { id: 'fixed', label: 'Fixed', fmt: (v) => money(v.fixed || null, s), off: true },
    { id: 'net_profit', label: 'Net', fmt: (v) => money(v.net_profit, s), profit: 'net_profit', hint: 'After fixed costs — true profit' },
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

// ── Weekly: a calendar per week (Mon–Sun + week), like the old sheet ────
function WeeksView({ data, onAction }) {
  const cur = data.store.currency;
  const adsCur = data.store.ads_currency;
  const s = data.settings;
  const be = data.overview?.beroas;
  const two = adsCur && adsCur !== cur;
  const rev = (v) => v.revenue;
  const rows = [
    ['rev', 'Revenue', (v) => money0(rev(v), cur)],
    ...(two ? [['ads_a', `Ads ${adsCur}`, (v) => money0(v.gads_ads, adsCur)]] : []),
    ['ads', two ? `Ads ${cur}` : 'Ads', (v) => money0(v.gads_store, cur)],
    ['roas', 'ROAS', (v) => <Roas v={v.roas} s={s} be={be} />],
    ['profit', 'Profit', (v) => { const p = v.net_profit ?? v.profit; return <span className={tone(p)}>{money0(p, cur)}</span>; }],
  ];
  const DOWS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  return (
    <div className="pv pv-weeks">
      <div className="pv-scroll">
        <table className="pv-cal">
          <colgroup><col className="pv-cal-l" />{DOWS.map((d) => <col key={d} />)}<col className="pv-cal-w" /></colgroup>
          <thead><tr><th />{DOWS.map((d) => <th key={d}>{d}</th>)}<th>Week</th></tr></thead>
          {data.weeks.map((w) => {
            const isNow = data.today >= w.from && data.today <= w.to;
            const any = w.days.some((d) => d.has_data && !d.future);
            return (
              <tbody key={w.from} className={isNow ? 'is-now' : ''}>
                <tr className="pv-cal-head">
                  <th>Week {w.n}</th>
                  {w.days.map((d) => <th key={d.date} className={d.date === data.today ? 'is-today' : ''}>{d.in_month ? dayLabel(d.date) : ''}</th>)}
                  <th>{dayLabel(w.from)} – {Number(w.to.slice(8, 10))}</th>
                </tr>
                {rows.map(([id, label, f]) => (
                  <tr key={id} className={`pv-cal-${id}`}>
                    <th>{label}</th>
                    {w.days.map((d) => <td key={d.date} className={d.in_month ? '' : 'is-out'}>{d.in_month && d.has_data && !d.future ? f(d.v) : ''}</td>)}
                    <td className="pv-cal-tot">{any ? f(w.total) : ''}</td>
                  </tr>
                ))}
                <tr className="pv-cal-act">
                  <th>Changes</th>
                  {w.days.map((d) => (
                    <td key={d.date} title={d.action || undefined} className={onAction && d.in_month ? 'is-click' : ''} onClick={onAction && d.in_month ? () => onAction(d.date) : undefined}>
                      {d.in_month && d.action ? <span>{d.action}</span> : ''}
                    </td>
                  ))}
                  <td className="pv-cal-tot">{w.actions.length ? `${w.actions.length}` : ''}</td>
                </tr>
              </tbody>
            );
          })}
        </table>
      </div>
      <p className="pv-foot">ROAS = online revenue ÷ Google spend. Profit is after every cost, fixed included. Click a Changes cell to log what you changed.</p>
    </div>
  );
}

// ── Overview: four answers, then the detail that drives a decision ───────
function Tile({ label, value, valueClass = '', children, small = false }) {
  return (
    <div className={`pv-tile${small ? ' is-small' : ''}`}>
      <p className="pv-label">{label}</p>
      <p className={`pv-num ${valueClass}`}>{value}</p>
      {children}
    </div>
  );
}

function roasVerdict(roas, be, beTrue) {
  if (roas == null || beTrue == null) return null;
  if (roas >= beTrue) return ['pos', `${x2(roas - beTrue)} above break-even`];
  if (be != null && roas >= be) return ['warn', 'Covers product costs, not all'];
  return ['neg', `${x2(beTrue - roas)} below — losing money`];
}

const SPLIT = [
  ['cogs', 'Product cost', ['cogs']],
  ['ads', 'Ads', ['google', 'meta', 'shop', 'email']],
  ['fees', 'Fees', ['fees']],
  ['refunds', 'Refunds', ['refunds']],
  ['var', 'Other costs', ['va', 'other', 'variable']],
  ['fixed', 'Fixed', ['fixed']],
];

function MoneySplit({ o, cur }) {
  const gross = o.revenue || 0;
  if (!gross) return null;
  const by = Object.fromEntries(o.lines.map((l) => [l.id, Math.abs(l.value || 0)]));
  const parts = SPLIT.map(([id, label, ids]) => ({ id, label, v: ids.reduce((a, k) => a + (by[k] || 0), 0) })).filter((p) => p.v > 0.005);
  const profit = o.net_profit || 0;
  if (profit > 0) parts.push({ id: 'profit', label: 'Profit', v: profit });
  const base = Math.max(gross, parts.reduce((a, p) => a + p.v, 0));
  return (
    <section className="pv-card">
      <header><h3>Where each $100 goes</h3><span>{money0(gross, cur)} revenue</span></header>
      <div className="pv-split">{parts.map((p) => <i key={p.id} className={`k-${p.id}`} style={{ width: `${(p.v / base) * 100}%` }} title={`${p.label} ${money0(p.v, cur)}`} />)}</div>
      <div className="pv-legend">
        {parts.map((p) => (
          <div key={p.id} className={p.id === 'profit' ? 'is-profit' : ''}>
            <i className={`k-${p.id}`} /><span>{p.label}</span><b>{Math.round((p.v / gross) * 100)}</b><small>{money0(p.v, cur)}</small>
          </div>
        ))}
        {profit <= 0 ? <div className="is-loss"><i className="k-loss" /><span>Loss</span><b>{Math.round((profit / gross) * 100)}</b><small>{money0(profit, cur)}</small></div> : null}
      </div>
    </section>
  );
}

function PeriodTile({ p, s, be, cur }) {
  if (!p) return null;
  const has = p.revenue || p.ads || p.orders;
  return (
    <Tile small label={p.label} value={has ? money0(p.profit, cur, { sign: true }) : '—'} valueClass={has ? tone(p.profit) : 'is-dim'}>
      <p className="pv-note">
        {has ? <><Roas v={p.roas} s={s} be={be} /><span className="pv-pt">{money0(p.revenue, cur)} · {int(p.orders)} order{p.orders === 1 ? '' : 's'}</span></> : <span className="pv-pt">No sales yet</span>}
      </p>
    </Tile>
  );
}

function Overview({ data, onPanel, onStore }) {
  const o = data.overview;
  const cur = data.store.currency;
  const s = data.settings;
  const isCurrent = data.today.slice(0, 7) === data.month;
  const P = o.periods;
  const verdict = roasVerdict(o.roas, o.beroas, o.beroas_true ?? o.beroas);
  const orders = P.mtd?.orders || 0;
  return (
    <div className="pv pv-ov">
      <div className="pv-top">
        <span className="pv-sub"><i className="pv-live" />{isCurrent ? `Month to date · ${dayLabel(data.month + '-01')} – ${Number(data.today.slice(8, 10))}` : monthTitle(data.month)}</span>
        {isCurrent && o.days_left ? <span className="pv-sub">{o.days_left} day{o.days_left === 1 ? '' : 's'} left</span> : null}
      </div>

      <div className="pv-grid">
        <Tile label="Net profit" value={money0(o.net_profit, cur)} valueClass={tone(o.net_profit)}>
          <p className="pv-note">{o.margin != null ? `${pct(o.margin, 1)} margin` : 'After every cost'}</p>
          {isCurrent && o.projected != null ? <p className="pv-note pv-end">On pace for <b className={tone(o.projected)}>{money0(o.projected, cur)}</b></p> : <p className="pv-note pv-end">After every cost, fixed included</p>}
        </Tile>
        <Tile label="ROAS" value={o.roas != null ? x2(o.roas) : '—'} valueClass={verdict ? verdict[0] : ''}>
          <p className="pv-note">Break-even <b>{x2(o.beroas_true ?? o.beroas)}</b> <span className="pv-dim">before fixed</span></p>
          {verdict ? <p className={`pv-note pv-end ${verdict[0]}`}>{verdict[1]}</p> : <p className="pv-note pv-end">Online revenue ÷ Google</p>}
        </Tile>
        <Tile label="Revenue" value={money0(o.revenue, cur)}>
          <p className="pv-note">{int(orders)} orders</p>
          <p className="pv-note pv-end">{orders ? `${money(o.revenue / orders, cur)} per order` : ''}</p>
        </Tile>
        <Tile label="Ad spend" value={money0(o.ads, cur)}>
          <p className="pv-note">{o.revenue ? `${pct(o.ads / o.revenue)} of revenue` : ''}</p>
          <p className="pv-note pv-end">MER <b>{o.mer != null ? x2(o.mer) : '—'}</b> <span className="pv-dim">all ads</span></p>
        </Tile>
      </div>

      {isCurrent ? (
        <div className="pv-grid pv-grid-3">
          <PeriodTile p={P.today} s={s} be={o.beroas} cur={cur} />
          <PeriodTile p={P.yesterday} s={s} be={o.beroas} cur={cur} />
          <PeriodTile p={P.last7} s={s} be={o.beroas} cur={cur} />
        </div>
      ) : null}

      {o.alerts.length ? (
        <section className="pv-card">
          <header><h3>Needs attention</h3></header>
          <div className="pv-todo">
            {o.alerts.map((a, i) => (
              <button key={i} type="button" className={`pv-todo-row ${a.tone || ''}`} onClick={a.action ? () => onPanel(a.action) : undefined} disabled={!a.action}>
                <i /><span>{a.text}</span>{a.value != null ? <b>{money0(a.value, cur)}</b> : null}{a.action ? <Icon name="chevron-right" size={12} /> : null}
              </button>
            ))}
          </div>
        </section>
      ) : null}

      {data.all_stores ? (
        <section className="pv-card">
          <header><h3>Stores</h3><span>USD</span></header>
          <div className="pv-rows">
            <div className="pv-row pv-row-head"><span>Store</span><span>Revenue</span><span>ROAS</span><span>Break-even</span><span>Profit</span></div>
            {data.stores.map((st) => (
              <button key={st.slug} type="button" className="pv-row" onClick={() => onStore(st.slug)}>
                <span>{st.name}</span>
                <span>{money0((st.revenue || 0) * st.usd_rate, 'USD')}</span>
                <span><Roas v={st.roas} s={s} be={st.beroas} /></span>
                <span className="pv-dim">{x2(st.beroas)}</span>
                <span className={tone(st.net_profit)}>{money0((st.net_profit || 0) * st.usd_rate, 'USD')}</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}

      <MoneySplit o={o} cur={cur} />

      {!data.all_stores ? (
        <div className="pv-links">
          <button type="button" onClick={() => onPanel('fixed')}>Fixed {money0(o.fixed_month, cur)}/mo</button>
          <button type="button" onClick={() => onPanel('variable')}>Variable costs</button>
          <button type="button" onClick={() => onPanel('cogs')}>{o.cogs.orders_costed ? `COGS ${pct(o.cogs.invoiced_pct)} invoiced` : 'Invoices'}</button>
          <button type="button" onClick={() => onPanel('products')}>Product prices</button>
        </div>
      ) : null}
    </div>
  );
}

// ── Monthly cards under the sheet ────────────────────────────────────────
function BreakEvenCard({ data }) {
  const t = data.targets || {};
  const o = data.overview;
  const steps = t.ladder || o.ladder || [];
  const be = steps.length ? steps[steps.length - 1].roas : o.beroas_true ?? o.beroas;
  const goals = (t.with_overhead?.troas || []).filter((r) => [0.1, 0.2, 0.3, 0.4].includes(r.margin));
  const v = roasVerdict(o.roas, o.beroas, be);
  if (be == null) return <section className="pv-card"><header><h3>Break-even ROAS</h3></header><p className="pv-empty">Needs a few days of sales.</p></section>;
  return (
    <section className="pv-card pv-be">
      <header><h3>Break-even ROAS</h3><span>Before fixed costs · same at any volume</span></header>
      <div className="pv-be-row">
        <div title={steps.map((st, i) => `${i ? '+ ' : ''}${st.label}: ${x2(i ? st.add : st.roas)}`).join('\n')}>
          <p className="pv-label">Break-even</p><p className="pv-num">{x2(be)}</p><p className="pv-note">Below this you lose money</p>
        </div>
        <div>
          <p className="pv-label">Your ROAS</p><p className={`pv-num ${v?.[0] || ''}`}>{o.roas != null ? x2(o.roas) : '—'}</p><p className={`pv-note ${v?.[0] || ''}`}>{v?.[1] || ''}</p>
        </div>
      </div>
      {goals.length ? (
        <div className="pv-be-goals" title="Profit as a share of revenue, before fixed costs.">
          {goals.map((g) => {
            const hit = g.roas != null && o.roas != null && o.roas >= g.roas;
            return (
              <div key={g.margin}>
                <p className="pv-label">For {Math.round(g.margin * 100)}% profit</p>
                <p className={`pv-num ${hit ? 'pos' : 'pv-dim'}`}>{g.roas != null ? x2(g.roas) : '—'}</p>
              </div>
            );
          })}
        </div>
      ) : null}
      {o.fixed?.month > 0 ? (
        <p className="pv-note pv-be-fixed">
          Fixed {money0(o.fixed.month, data.store.currency)}/mo{o.fixed.cover_revenue != null ? ` · paid for once revenue reaches ${money0(o.fixed.cover_revenue, data.store.currency)}` : ''}
        </p>
      ) : null}
    </section>
  );
}

/** Orders on pace for the month (for "per order" costs). */
function runOrders(data) {
  const t = data.total || {};
  const n = (t.orders || 0) + (t.shop_orders || 0);
  const days = data.quality?.days || 0;
  const dim = new Date(Date.UTC(+data.month.slice(0, 4), +data.month.slice(5, 7), 0)).getUTCDate();
  return days ? (n / days) * dim : 0;
}
function runRevenue(data) {
  const o = data.overview;
  const days = data.quality?.days || 0;
  const dim = new Date(Date.UTC(+data.month.slice(0, 4), +data.month.slice(5, 7), 0)).getUTCDate();
  return o.revenue && days ? (o.revenue / days) * dim : null;
}

function FixedCard({ data, onPanel }) {
  const cur = data.store.currency;
  const groups = data.fixed_groups || [];
  const total = groups.reduce((a, g) => a + g.monthly, 0);
  const max = Math.max(...groups.map((g) => g.monthly), 1);
  const [open, setOpen] = useState(() => ls.get('fixed.open', []));
  const toggle = (k) => { const n = open.includes(k) ? open.filter((x) => x !== k) : [...open, k]; setOpen(n); ls.set('fixed.open', n); };
  const rev = runRevenue(data);
  const ord = runOrders(data);
  return (
    <section className="pv-card">
      <header><h3>Fixed costs</h3>{!data.all_stores ? <button type="button" className="pv-edit" onClick={() => onPanel('fixed')}>Edit</button> : null}</header>
      <div className="pv-sum">
        <p className="pv-num">{money0(total, cur)}<small>/mo</small></p>
        <p className="pv-note">{rev ? `${pct(total / rev, 1)} of revenue` : ''}{ord ? ` · ${money(total / ord, cur)} per order` : ''}</p>
      </div>
      {groups.length ? (
        <div className="pv-cats">
          {groups.map((g) => {
            const isOpen = open.includes(g.category);
            return (
              <div key={g.category} className={`pv-cat${isOpen ? ' open' : ''}`}>
                <button type="button" className="pv-cat-row" onClick={() => toggle(g.category)} aria-expanded={isOpen}>
                  <span className="pv-cat-name">{g.label}<small>{g.items.length}</small></span>
                  <span className="pv-cat-bar"><i style={{ width: `${(g.monthly / max) * 100}%` }} /></span>
                  <b>{money0(g.monthly, cur)}</b>
                </button>
                {isOpen ? g.items.map((c) => (
                  <div key={`${c.store || ''}${c.id}`} className="pv-cat-item" title={c.note || c.name}>
                    <span>{c.name}{c.store ? <small> · {c.store}</small> : null}{c.currency !== cur || c.cadence === 'year' ? <small> · {money(c.amount, c.currency)}{c.currency !== cur ? ` ${c.currency}` : ''}{c.cadence === 'year' ? '/yr' : ''}</small> : null}</span>
                    <b>{money(c.monthly, cur)}</b>
                  </div>
                )) : null}
              </div>
            );
          })}
        </div>
      ) : <p className="pv-empty">None yet. Add the Shopify plan, apps and tools.</p>}
    </section>
  );
}

function VariableCard({ data, onPanel }) {
  const cur = data.store.currency;
  const list = data.variable_costs || [];
  const counted = list.filter((c) => !c.in_fees);
  const total = counted.reduce((a, c) => a + (c.monthly || 0), 0);
  const ord = (data.total?.orders || 0) + (data.total?.shop_orders || 0);
  const gross = data.overview.revenue || 0;
  return (
    <section className="pv-card">
      <header><h3>Variable costs</h3>{!data.all_stores ? <button type="button" className="pv-edit" onClick={() => onPanel('variable')}>Edit</button> : null}</header>
      <div className="pv-sum">
        <p className="pv-num">{money0(total, cur)}<small>this month</small></p>
        <p className="pv-note">{gross ? `${pct(total / gross, 1)} of revenue` : ''}{ord ? ` · ${money(total / ord, cur)} per order` : ''}</p>
      </div>
      {list.length ? (
        <div className="pv-cats">
          {list.map((c) => (
            <div key={`${c.store || ''}${c.id}`} className={`pv-cat-item pv-var${c.in_fees ? ' is-dim' : ''}`} title={c.in_fees ? 'Already counted in Fees — shown here, not added twice' : c.note || undefined}>
              <span>{c.name}{c.store ? <small> · {c.store}</small> : null}<small className="pv-basis">{c.in_fees ? 'Already in Fees' : /^\d{4}-\d{2}-\d{2}$/.test(c.basis || '') ? dayLabel(c.basis) : (c.basis || '').replace(/(\d+) × (\d)/, (_m, n, d) => `${n} × ${SYM[cur] ?? ''}${d}`)}</small></span>
              <b>{money(c.monthly, cur)}</b>
            </div>
          ))}
        </div>
      ) : <p className="pv-empty">None this month. Add chargeback.io alerts, AI credits, phone top-ups.</p>}
    </section>
  );
}

// ── Product prices: one decision per tab ────────────────────────────────
function ProductRow({ p, cur, store, onApplied, tab }) {
  const [busy, setBusy] = useState('');
  const [done, setDone] = useState('');
  const apply = async (kind) => {
    const isPrice = kind === 'price';
    const msg = isPrice
      ? `${p.title}\n\nPrice ${money(p.price_now, cur)} → ${money(p.suggested_price, cur)} on Shopify (all variants). Compare-at goes up to keep the same % off.`
      : `${p.title}\n\nShopify unit cost ${money(p.unit_cost_now, cur) || '—'} → ${money(p.cost_update, cur)} (the invoiced landed cost), so new orders estimate COGS right.`;
    if (!window.confirm(msg)) return;
    setBusy(kind);
    try {
      await api('/api/pnl/desk/products/apply', { method: 'POST', body: { store, product_id: p.product_id, price: isPrice ? p.suggested_price : null, unit_cost: isPrice ? null : p.cost_update } });
      setDone(isPrice ? `Price set ${money(p.suggested_price, cur)}` : `Cost set ${money(p.cost_update, cur)}`); onApplied?.();
    } catch (e) { setDone(e.message); } finally { setBusy(''); }
  };
  const showPrice = p.suggested_price && tab !== 'cost';
  const showCost = p.cost_update != null && (tab === 'cost' || tab === 'all');
  const c = p.cogs_pct_now ?? p.cogs_pct_actual;
  const cTone = p.flag === 'high' ? 'neg' : p.flag === 'low' ? 'pos' : '';
  return (
    <div className="pv-prod">
      <div className="pv-prod-name" title={p.title}>
        <b>{p.title}</b>
        <small>{int(p.units)} sold{p.be_roas ? ` · break-even ROAS ${x2(p.be_roas)}` : ''}</small>
      </div>
      <div data-l="Price">{money(p.price_now, cur)}</div>
      <div data-l="Cost" title={p.units_invoiced ? `${p.units_invoiced} of ${p.units} units invoiced` : 'Not invoiced yet — Shopify cost'}>
        {p.unit_cost_actual != null ? money(p.unit_cost_actual, cur) : <span className="pv-dim">—</span>}
        {p.cost_update != null ? <small className="warn">Shopify {money(p.unit_cost_now, cur) || '—'}</small> : null}
      </div>
      <div data-l="COGS" className={cTone}>{pct(c, 1)}</div>
      <div data-l="Profit / sale" className={tone(p.profit_unit)}>{p.profit_unit != null ? money(p.profit_unit, cur, { sign: true }) : '—'}</div>
      <div className="pv-prod-act">
        {done ? <span className="pv-dim">{done}</span> : (
          <>
            {showPrice ? <button type="button" className="pv-btn" disabled={Boolean(busy)} onClick={() => apply('price')}>{busy === 'price' ? '…' : `Price → ${money(p.suggested_price, cur)}`}</button> : null}
            {showCost ? <button type="button" className="pv-btn ghost" disabled={Boolean(busy)} onClick={() => apply('cost')}>{busy === 'cost' ? '…' : `Cost → ${money(p.cost_update, cur)}`}</button> : null}
          </>
        )}
      </div>
    </div>
  );
}

function ProductsCard({ data, store }) {
  const [r, setR] = useState(null);
  const [err, setErr] = useState('');
  const [days, setDays] = useState(0);
  const [tab, setTab] = useState('');
  const [showOff, setShowOff] = useState(false);
  const cur = data.store.currency;
  const load = useCallback(() => {
    setErr('');
    api(`/api/pnl/desk/products?store=${encodeURIComponent(store)}&month=${data.month}${days ? `&days=${days}` : ''}`).then(setR).catch((e) => setErr(e.message));
  }, [store, data.month, days]);
  useEffect(() => { load(); }, [load]);
  const st = r?.settings || {};
  const active = (r?.products || []).filter((p) => !['DRAFT', 'ARCHIVED', 'DELETED'].includes(p.status));
  const lists = { under: r?.high || [], over: r?.low || [], cost: r?.cost_updates || [], all: active };
  const t = tab || (lists.under.length ? 'under' : lists.cost.length ? 'cost' : 'all');
  const rows = lists[t] || [];
  const HINT = {
    under: `Product cost is over ${pct(st.cogs_high_pct)} of what a sale brings in at today's price. Raise the price to protect margin.`,
    over: `Product cost is under ${pct(st.cogs_low_pct)}. There's room to lower the price and win more sales.`,
    cost: "Shopify's unit cost doesn't match the supplier invoices. Update it so new orders show the right profit.",
    all: 'Every active product that sold in the period.',
  };
  return (
    <section className="pv-card pv-prods">
      <header>
        <h3>Product prices</h3>
        <span>Target {pct(st.price_target_pct)} COGS · prices end in 4.99 / 9.99</span>
        <Seg value={String(days)} options={[['0', 'Month'], ['60', '60 days']]} onChange={(v) => setDays(Number(v))} label="Period" />
      </header>
      {err ? <div className="pnl-err">{err}</div> : null}
      {!r ? <p className="pv-empty">Loading…</p> : !r.lines_ready ? (
        <p className="pv-empty">Products appear after the next Refresh.</p>
      ) : (
        <>
          <Seg value={t} onChange={setTab} label="Products" options={[
            ['under', 'Underpriced', lists.under.length], ['over', 'Room to lower', lists.over.length],
            ['cost', 'Cost off', lists.cost.length], ['all', 'All active', lists.all.length],
          ]} />
          <p className="pv-hint">{HINT[t]}</p>
          {rows.length ? (
            <div className="pv-prod-list">
              <div className="pv-prod pv-prod-head">
                <div>Product</div>
                <div title="Price on Shopify now, before discounts">Price</div>
                <div title="Landed cost per unit from supplier invoices">Cost</div>
                <div title="Cost ÷ what a sale really brings in at today's price">COGS</div>
                <div title="Profit per sale at the store's ROAS now, after every cost">Profit / sale</div>
                <div />
              </div>
              {rows.slice(0, 40).map((p) => <ProductRow key={p.product_id} p={p} cur={cur} store={store} onApplied={load} tab={t} />)}
            </div>
          ) : <p className="pv-empty">{t === 'under' ? 'Nothing underpriced. Every active product is under the COGS ceiling.' : 'Nothing here.'}</p>}
          <div className="pv-foot-row">
            {!r.catalog_ready ? <span>Active / draft status loads on the next Refresh.</span> : null}
            {r.no_invoice ? <span>{r.no_invoice} not invoiced yet (Shopify cost used)</span> : null}
            {r.inactive?.length ? <button type="button" className="pv-edit" onClick={() => setShowOff(!showOff)}>{r.inactive.length} sold but not active</button> : null}
          </div>
          {showOff ? <p className="pv-foot">{r.inactive.map((p) => `${p.title} (${(p.status || '').toLowerCase()})`).join(' · ')}</p> : null}
        </>
      )}
    </section>
  );
}

const CHECK_SHORT = {
  shipped_no_invoice: 'no invoice', invoice_on_cancelled: 'billed, cancelled', double_invoice: '2 invoices',
  cost_gap: 'cost gap', loss: 'loss',
};
const SRC_SHORT = { invoice: 'invoice', shopify: 'Shopify cost', est: 'estimate', none: '—' };

// Orders vs supplier invoices: Shopify numbers come by API, supplier cost from the dropped PDFs.
function ReconcileBox({ data, store }) {
  const [r, setR] = useState(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState(false);
  const cur = data.store.currency;
  useEffect(() => {
    setErr(''); setR(null);
    api(`/api/pnl/desk/reconcile?store=${encodeURIComponent(store)}&month=${data.month}&csv=1`).then(setR).catch((e) => setErr(e.message));
  }, [store, data.month]);
  const csv = () => {
    const url = URL.createObjectURL(new Blob([r.csv], { type: 'text/csv' }));
    const a = document.createElement('a');
    a.href = url; a.download = `reconcile-${store}-${data.month}.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const t = r?.totals || {};
  const list = r ? (open ? r.exceptions : r.exceptions.slice(0, 8)) : [];
  return (
    <section className="pv-card">
      <header>
        <h3>Orders vs invoices</h3>
        <span className="pnl-k">Shopify by API · supplier cost from dropped PDFs</span>
        {r?.rows?.length ? <button type="button" className="pnl-btn pnl-sm" onClick={csv}>CSV</button> : null}
      </header>
      {err ? <div className="pnl-err">{err}</div> : null}
      {!r ? <div className="pnl-meta">Loading…</div> : !t.orders ? <p className="pnl-meta">No orders in the ledger for this month yet.</p> : (
        <>
          <div className="pnl-shares">
            <span>Orders <b>{t.orders}</b></span>
            <span>Invoiced <b>{t.invoiced}</b> ({pct(t.invoiced_share)})</span>
            <span>Fees exact <b>{pct(t.fees_exact_share)}</b></span>
            <span>COGS <b>{money0(t.cogs, cur)}</b>{t.cogs_est || t.cogs_shopify ? <small className="pnl-dim"> ({money0(t.cogs_est + t.cogs_shopify, cur)} not invoiced)</small> : null}</span>
            <span>Profit before ads <b>{money0(t.profit, cur)}</b></span>
          </div>
          {r.checks.length ? (
            <ul className="pnl-recon-checks">
              {r.checks.map((c) => <li key={c.code}><b>{c.n}</b> {c.text}</li>)}
            </ul>
          ) : <p className="pnl-meta">Every order matches. Nothing to check.</p>}
          {list.length ? (
            <div className="pnl-prods">
              {list.map((o) => (
                <div key={o.order} className="pnl-recon-row">
                  <span>{o.order}<small className="pnl-dim"> {o.day.slice(5)}{o.status !== 'paid' ? ` · ${o.status.replace('_', ' ')}` : ''}</small></span>
                  <span>{money(o.revenue, cur)}</span>
                  <span className="pnl-dim">{SRC_SHORT[o.cogs_source] || ''} {money(o.cogs, cur)}{o.shopify_cost != null && o.cogs_source === 'invoice' ? ` (Shopify ${money(o.shopify_cost, cur)})` : ''}</span>
                  <span className={tone(o.profit)}>{money(o.profit, cur, { sign: true })}</span>
                  <span className="pnl-dim">{o.checks.map((c) => CHECK_SHORT[c] || c).join(' · ')}</span>
                </div>
              ))}
              {r.exceptions.length > 8 ? <button type="button" className="pnl-link" onClick={() => setOpen(!open)}>{open ? 'Less' : `All ${r.exceptions.length}`}</button> : null}
            </div>
          ) : null}
          {r.unmatched.length ? <p className="pnl-meta">Invoice lines with no Shopify order: {r.unmatched.slice(0, 10).map((u) => `${u.order} ${money(u.amount, cur)}`).join(', ')}{r.unmatched.length > 10 ? '…' : ''}</p> : null}
        </>
      )}
    </section>
  );
}

// R113: what Shopify's medium-risk orders turned into, this month and the month before.
const OUTCOME = { chargeback: 'Chargeback', returned: 'Returned', cancelled: 'Cancelled', clean: 'OK' };
const CHECK_ANSWER = { confirmed: 'said it was them', denied: 'said not them', no_reply: 'no reply', sent: 'asked', unclear: 'answered' };
function RiskCard({ data, store }) {
  const [r, setR] = useState(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState(false);
  const cur = data.store.currency;
  useEffect(() => {
    setErr(''); setR(null);
    api(`/api/pnl/desk/risk?store=${encodeURIComponent(store)}&month=${data.month}`).then(setR).catch((e) => setErr(e.message));
  }, [store, data.month]);
  const ms = r?.months || [];
  const any = ms.some((m) => m.medium.orders);
  const known = ms.some((m) => m.risk_known);
  const n = (v, rate) => (v ? <>{v}{rate != null ? <small> {pct(rate, 1)}</small> : null}</> : <span className="pv-dim">0</span>);
  const rows = [
    ['Medium-risk orders', (m) => (m.medium.orders ? <>{m.medium.orders}<small> {money0(m.medium.revenue, cur)}</small></> : <span className="pv-dim">0</span>)],
    ['Chargeback', (m) => <span className={m.medium.chargeback ? 'neg' : ''}>{n(m.medium.chargeback, m.medium.chargeback_rate)}</span>],
    ['Returned / refunded', (m) => <span className={m.medium.returned ? 'warn' : ''}>{n(m.medium.returned, m.medium.returned_rate)}</span>],
    ['Cancelled before ship', (m) => n(m.medium.cancelled)],
    ['No problem', (m) => n(m.medium.clean)],
    ['Other orders, chargeback / return', (m) => (m.other.orders ? <span className="pv-dim">{pct(m.other.chargeback_rate, 1)} / {pct(m.other.returned_rate, 1)}</span> : <span className="pv-dim">—</span>)],
    ['Chargeback window', (m) => (m.window_open ? <span className="warn" title={`${m.medium_in_window} medium-risk orders still under ${r.window_days} days old`}>open · {dayLabel(m.window_ends)}</span> : <span className="pv-dim">closed</span>)],
  ];
  const problems = ms.flatMap((m) => m.list.filter((o) => o.outcome !== 'clean'));
  return (
    <section className="pv-card pv-risk">
      <header><h3>Medium-risk orders</h3><span>Chargebacks can come up to {r?.window_days || 120} days later</span></header>
      {err ? <div className="pnl-err">{err}</div> : null}
      {!r ? <p className="pv-empty">Loading…</p> : !known && ms.some((m) => m.orders) ? (
        <p className="pv-empty">Risk levels load on the next Refresh.</p>
      ) : !any ? <p className="pv-empty">No medium-risk orders in {monthTitle(ms[0].month)} or {monthTitle(ms[1].month)}.</p> : (
        <>
          <div className="pv-risk-row pv-risk-head"><span />{ms.map((m) => <span key={m.month}>{monthTitle(m.month)}</span>)}</div>
          {rows.map(([label, cell]) => (
            <div key={label} className="pv-risk-row"><span>{label}</span>{ms.map((m) => <span key={m.month}>{cell(m)}</span>)}</div>
          ))}
          {problems.length ? (
            <>
              <button type="button" className="pv-edit pv-risk-more" onClick={() => setOpen(!open)}>{open ? 'Hide orders' : `${problems.length} problem order${problems.length > 1 ? 's' : ''}`}</button>
              {open ? problems.map((o) => (
                <div key={o.order} className="pv-cat-item">
                  <span>{o.order}<small> · {dayLabel(o.day)} · {money(o.revenue, cur)}{CHECK_ANSWER[o.check] ? ` · ${CHECK_ANSWER[o.check]}` : ''}</small></span>
                  <b className={o.outcome === 'chargeback' ? 'neg' : ''}>{OUTCOME[o.outcome]}{o.dispute?.status ? <small> {o.dispute.status.replace(/_/g, ' ')}</small> : null}{o.outcome === 'returned' && o.refunded ? <small> {money(o.refunded, cur)}</small> : null}</b>
                </div>
              )) : null}
            </>
          ) : null}
          {!r.disputes_synced_at ? <p className="pv-foot">Chargebacks load on the next Refresh.</p> : r.disputes_amounts === false ? <p className="pv-foot">Chargeback amounts need the Shopify Payments disputes permission.</p> : null}
        </>
      )}
    </section>
  );
}

function MonthBoxes({ data, store, onPanel }) {
  return (
    <div className="pv pv-month">
      <BreakEvenCard data={data} />
      <div className="pv-grid pv-grid-2">
        <FixedCard data={data} onPanel={onPanel} />
        <VariableCard data={data} onPanel={onPanel} />
      </div>
      {!data.all_stores ? <RiskCard data={data} store={store} /> : null}
      {!data.all_stores ? <ProductsCard data={data} store={store} /> : null}
      {!data.all_stores ? <ReconcileBox data={data} store={store} /> : null}
    </div>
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

// ── Copy for the media buyer ────────────────────────────────────────────
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback */ }
  const ta = document.createElement('textarea');
  ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

function CopyButtons({ store, month }) {
  const [state, setState] = useState('');
  const run = async (kind) => {
    setState(`${kind}…`);
    try {
      const r = await api(`/api/pnl/desk/report?store=${encodeURIComponent(store)}&kind=${kind}${kind === 'month' ? `&month=${month}` : ''}`);
      const ok = await copyText(r.text || '');
      setState(ok ? `${kind}:ok` : `${kind}:fail`);
    } catch { setState(`${kind}:fail`); }
    setTimeout(() => setState(''), 1800);
  };
  const label = (kind, text) => (state === `${kind}:ok` ? 'Copied' : state === `${kind}:fail` ? 'Failed' : text);
  return (
    <div className="pnl-copy" role="group" aria-label="Copy for media buyer">
      <button type="button" className="pnl-btn" onClick={() => run('daily')} title="Yesterday, the day before and month to date — for the media buyer">
        <Icon name="copy" size={13} />{label('daily', 'Yesterday')}
      </button>
      <button type="button" className="pnl-btn" onClick={() => run('month')} title="This month — for the media buyer">
        <Icon name="copy" size={13} />{label('month', 'Month')}
      </button>
    </div>
  );
}

function StorePicker({ stores, value, onChange }) {
  if (stores.length < 2) return null;
  return (
    <label className="pnl-select" title="Store">
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Store">
        <option value={ALL}>All stores · USD</option>
        {stores.map((s) => <option key={s.slug} value={s.slug}>{s.name} · {s.currency}</option>)}
      </select>
      <span aria-hidden="true">▾</span>
    </label>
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

function DropResults({ results, busy, cur, onClose, onReview, onMatch, onOpen }) {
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
      {added.length ? (
        <div className="pnl-toast-sub">
          {orders} orders · {money(total, added[0]?.currency || cur)}
          {added.some((r) => r.unmatched) ? <em className="pnl-warn"> · {added.reduce((n, r) => n + (r.unmatched || 0), 0)} without an order</em> : null}
          {onOpen && !busy && added.length === 1 && added[0].id ? <button type="button" className="pnl-link" onClick={() => onOpen(added[0].id)}>Overview</button> : null}
          {onMatch && !busy ? <button type="button" className="pnl-link" onClick={onMatch}>Check match</button> : null}
        </div>
      ) : null}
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
  const [cogsTab, setCogsTab] = useState('match');
  const [openInvoice, setOpenInvoice] = useState(null);
  const dragDepth = useRef(0);
  const isAll = store === ALL;

  useEffect(() => {
    api('/api/pnl/desk/stores').then((r) => {
      const list = r.stores || [];
      setStores(list);
      const okStore = store === ALL ? list.length > 1 : list.some((s) => s.slug === store);
      if (!okStore) setStore(list[0]?.slug || '');
    }).catch((e) => setErr(e.message));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async () => {
    if (!store || !month) return;
    setErr('');
    try { setData(await api(`/api/pnl/desk/month?store=${encodeURIComponent(store)}&month=${month}`)); }
    catch (e) { setErr(e.message); }
  }, [store, month]);
  useEffect(() => { load(); }, [load]);
  // Any shared Refresh (here, Command Center, Attribution, Performance, the bell) reloads this page.
  useEffect(() => {
    window.addEventListener(METRICS_REFRESHED, load);
    return () => window.removeEventListener(METRICS_REFRESHED, load);
  }, [load]);
  useEffect(() => { ls.set('store', store); if (store === ALL) setEditing(false); }, [store]);
  useEffect(() => { ls.set('month', month); }, [month]);
  useEffect(() => { ls.set('view', view); if (view !== 'days') setEditing(false); }, [view]);

  const channels = data?.settings?.channels || ['google'];
  const allCols = useMemo(() => columns(data?.store.currency || 'USD', data?.store.ads_currency, channels), [data?.store.currency, data?.store.ads_currency, channels.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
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
        const runs = r.stores ? Object.values(r.stores) : [r];
        const failed = runs.flatMap((x) => ['orders', 'snapshots', 'ads_shopday', 'changes'].filter((k) => x[k]?.status === 'error'));
        const loading = runs.some((x) => ['in_progress', 'rereading'].includes(x.orders?.backfill));
        setRefreshMsg(failed.length ? `Updated · ${[...new Set(failed)].join(', ')} failed` : (loading ? 'Updated · reading order history…' : 'Up to date'));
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
      try { results.push(await uploadPdf(pdfs[i], isAll ? '' : store)); } catch (e) { results.push({ status: 'error', file: pdfs[i].name, error: e.message }); }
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
  const menu = isAll ? [
    ...(view === 'days' ? [['cols', 'Columns']] : []),
    ['rebuild', 'Rebuild whole month'],
  ] : [
    ['cogs', 'Invoices & COGS'],
    ['fixed', 'Fixed costs'],
    ['variable', 'Variable costs'],
    ['changes', 'Ad changes'],
    ...(view === 'days' ? [['cols', 'Columns']] : []),
    ['rebuild', 'Rebuild whole month'],
    ['import', 'Import old sheet'],
    ['settings', 'Settings'],
  ];
  const pick = (id) => {
    if (id === 'rebuild') { refresh(true); return; }
    if (id === 'changes') setActionDate('');
    if (id === 'cogs') setCogsTab('match');
    setPanel(id);
  };
  const openPanel = (id) => {
    if (id === 'cogs') setCogsTab('match');
    if (id === 'products') { setView('days'); setTimeout(() => document.querySelector('.pv-prods')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80); return; }
    setPanel(id);
  };
  const synced = data?.ledger?.last_run && (!data.synced_at || data.ledger.last_run > data.synced_at) ? data.ledger.last_run : data?.synced_at;
  const dataMatches = data && (isAll ? data.all_stores : data.store?.slug === store);

  return (
    <div className={`pnl-page${drag ? ' is-drag' : ''}`} {...dragProps}>
      <div className="pnl-bar">
        <div className="pnl-bar-l">
          <StorePicker stores={stores} value={store} onChange={setStore} />
          <div className="pnl-month">
            <button type="button" aria-label="Previous month" onClick={() => setMonth(addMonth(month, -1))}>‹</button>
            <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" />
            <span>{monthTitle(month)}</span>
            <button type="button" aria-label="Next month" onClick={() => setMonth(addMonth(month, 1))}>›</button>
          </div>
          <Seg value={view} options={[['overview', 'Overview'], ['weeks', 'Weekly'], ['days', 'Monthly']]} onChange={setView} label="View" />
        </div>
        <div className="pnl-bar-r">
          {refreshMsg || busy ? <span className="pnl-meta" title={data ? `Shop day: ${data.store.shop_tz}` : undefined}>{busy ? 'Rebuilding month…' : refreshMsg}</span> : null}
          {store ? <CopyButtons store={store} month={month} /> : null}
          {view === 'days' && !isAll ? (
            <button type="button" className={`pnl-btn${editing ? ' on' : ''}`} aria-pressed={editing} onClick={() => setEditing(!editing)}>{editing ? 'Done' : 'Edit'}</button>
          ) : null}
          {/* The one shared Refresh: every store, every metrics page. "Rebuild whole month" stays in the menu. */}
          <RefreshButton syncedAt={synced} onDone={() => load()} onError={setErr} />
          <Menu items={menu} onPick={pick} />
        </div>
      </div>
      {err ? <div className="pnl-err">{err}</div> : null}
      {dataMatches ? (
        <>
          {view === 'overview' ? <Overview data={data} onPanel={openPanel} onStore={setStore} /> : null}
          {view === 'weeks' ? <WeeksView data={data} onAction={!isAll ? (d) => { setActionDate(d); setPanel('changes'); } : null} /> : null}
          {view === 'days' ? (
            <>
              <DaysTable data={data} cols={cols} onEdit={onEdit} onAction={(d) => { setActionDate(d); setPanel('changes'); }} editing={editing && !isAll} />
              {editing ? <div className="pnl-legend"><span><i className="pnl-key pnl-src-manual" />typed</span><span><i className="pnl-key pnl-src-invoice" />invoice</span><span><i className="pnl-key pnl-src-est" />estimate</span><span>Click a cell to type. Empty = back to live.</span></div> : null}
              <MonthBoxes data={data} store={store} onPanel={setPanel} />
            </>
          ) : null}
          {!data.ledger?.ready ? <div className="pnl-meta pnl-note">Order history is loading from Shopify. Revenue uses the daily sync until it finishes.</div> : null}
        </>
      ) : (!err ? <div className="pnl-loading">Loading…</div> : null)}

      {drag ? <div className="pnl-drop"><div><Icon name="upload" size={22} /><b>Drop invoices</b><span>Supplier PDFs — one or many. Each line is matched to its order.</span></div></div> : null}
      <DropResults results={drop.results} busy={drop.busy} cur={cur} onClose={() => setDrop({ busy: '', results: [] })} onReview={(r) => { setReview(r); if (!isAll) setPanel('cogs'); }}
        onMatch={!isAll ? () => { setReview(null); setOpenInvoice(null); setCogsTab('match'); setPanel('cogs'); setDrop({ busy: '', results: [] }); } : null}
        onOpen={!isAll ? (id) => { setReview(null); setOpenInvoice(id); setCogsTab('invoices'); setPanel('cogs'); setDrop({ busy: '', results: [] }); } : null} />

      <Sheet open={panel === 'cols'} onClose={() => setPanel('')} title="Columns">
        <ColumnPicker all={allCols} hidden={hiddenIds} onChange={setHiddenIds} />
      </Sheet>
      {!isAll ? (
        <>
          <Sheet open={panel === 'settings'} onClose={() => setPanel('')} title="P&L settings" className="quick">
            {data && !data.all_stores ? <SettingsPanel store={store} settings={data.settings} currency={cur} onSaved={load} /> : null}
          </Sheet>
          <Sheet open={panel === 'cogs'} onClose={() => { setPanel(''); setReview(null); setOpenInvoice(null); }} title="Invoices & COGS" className="quick">
            {data && !data.all_stores ? <CogsPanel store={store} currency={cur} month={month} review={review} tab={cogsTab} openInvoice={openInvoice} onFiles={onFiles} onChanged={load} /> : null}
          </Sheet>
          <Sheet open={panel === 'fixed'} onClose={() => setPanel('')} title="Fixed costs" className="quick">
            {data && !data.all_stores ? <FixedPanel store={store} currency={cur} month={month} onChanged={load} converted={data.fixed_costs || []} /> : null}
          </Sheet>
          <Sheet open={panel === 'variable'} onClose={() => setPanel('')} title="Variable costs" className="quick">
            {data && !data.all_stores ? <VariablePanel store={store} currency={cur} month={month} onChanged={load} /> : null}
          </Sheet>
          <Sheet open={panel === 'changes'} onClose={() => setPanel('')} title="Ad changes" className="quick">
            {data && !data.all_stores ? <ChangesPanel store={store} month={month} date={actionDate} adsCurrency={data.store.ads_currency} onChanged={load} /> : null}
          </Sheet>
          <Sheet open={panel === 'import'} onClose={() => setPanel('')} title="Import old sheet" className="quick">
            <ImportPanel store={store} month={month} onImported={load} />
          </Sheet>
        </>
      ) : null}
    </div>
  );
}
