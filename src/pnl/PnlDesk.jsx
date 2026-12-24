// P&L desk (R107 → R109). One store, or every store in USD. Three views of a month:
//   Overview — where profit stands, where it is heading, break-even, channels.
//   Weekly   — one line per week; open a week for its days.
//   Monthly  — the day-by-day sheet, then the CFO boxes: break-even, product
//              COGS checks (one-click price), fixed costs.
// One DB-only request per month. Refresh is the one call that updates everything.
// Copy buttons give the media buyer yesterday + MTD, or the month, as plain text.
// Drop supplier invoice PDFs anywhere on the page.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { Icon } from '../ui.jsx';
import { Seg, Sheet } from '../Sheet.jsx';
import { ChannelMark } from '../brand.jsx';
import { RefreshButton, METRICS_REFRESHED } from '../RefreshButton.jsx';
import { CogsPanel, ChangesPanel, FixedPanel, ImportPanel, SettingsPanel, StatusPill, VariablePanel } from './PnlPanels.jsx';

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

// ── Weekly: one line per week, open a week for its days ──────────────────
function WeekCells({ v, cur, s, be }) {
  const p = v.net_profit ?? v.profit;
  return (
    <>
      <td>{money0((v.revenue || 0) + (v.shop_rev || 0), cur)}</td>
      <td>{money0(v.ads_total, cur)}</td>
      <td><Roas v={v.roas} s={s} be={be} /></td>
      <td>{v.mer != null ? x2(v.mer) : ''}</td>
      <td>{int((v.orders || 0) + (v.shop_orders || 0))}</td>
      <td>{money(v.cpc_store, cur)}</td>
      <td className={p != null ? tone(p) : ''}>{money0(p, cur)}</td>
      <td className="pnl-dim">{pct(v.net_pct, 1)}</td>
    </>
  );
}

function WeeksView({ data }) {
  const cur = data.store.currency;
  const s = data.settings;
  const be = data.overview?.beroas;
  const current = data.weeks.find((w) => data.today >= w.from && data.today <= w.to)?.from;
  const [open, setOpen] = useState(() => (current ? [current] : []));
  const toggle = (k) => setOpen(open.includes(k) ? open.filter((x) => x !== k) : [...open, k]);
  const t = data.total;
  return (
    <div className="pnl-scroll pnl-scroll-wk">
      <table className="pnl-table pnl-wk2">
        <thead>
          <tr>
            <th className="pnl-sticky pnl-c-wk">Week</th>
            <th>Revenue</th><th>Ad spend</th><th title="Revenue ÷ Google spend">ROAS</th><th title="All revenue ÷ all ads">MER</th><th>Orders</th><th>CPC</th><th>Profit</th><th>Margin</th><th className="pnl-c-action">Changes</th>
          </tr>
        </thead>
        {data.weeks.map((w) => {
          const isOpen = open.includes(w.from);
          const any = w.days.some((d) => d.has_data && !d.future);
          return (
            <tbody key={w.from} className={`pnl-wk2-b${w.from === current ? ' is-current' : ''}`}>
              <tr className="pnl-wk2-row" onClick={() => toggle(w.from)} aria-expanded={isOpen}>
                <td className="pnl-sticky pnl-c-wk">
                  <span className={`pnl-caret${isOpen ? ' open' : ''}`}>›</span>
                  <b>{dayLabel(w.from)} – {dayLabel(w.to)}</b>
                </td>
                {any ? <WeekCells v={w.total} cur={cur} s={s} be={be} /> : <td colSpan={8} className="pnl-dim" />}
                <td className="pnl-c-action" title={w.actions.join('\n')}>{w.actions.length ? `${w.actions.length} change${w.actions.length === 1 ? '' : 's'}` : ''}</td>
              </tr>
              {isOpen ? w.days.map((d) => {
                const show = d.has_data && !d.future;
                return (
                  <tr key={d.date} className={`pnl-wk2-day${d.in_month ? '' : ' pnl-out'}${d.date === data.today ? ' pnl-today' : ''}`}>
                    <td className="pnl-sticky pnl-c-wk"><span className="pnl-dow">{d.dow.slice(0, 2)}</span>{dayLabel(d.date)}</td>
                    {show ? <WeekCells v={d.v} cur={cur} s={s} be={be} /> : <td colSpan={8} />}
                    <td className="pnl-c-action" title={d.action || undefined}>{d.action}</td>
                  </tr>
                );
              }) : null}
            </tbody>
          );
        })}
        <tfoot>
          <tr>
            <td className="pnl-sticky pnl-c-wk">{monthTitle(data.month)}</td>
            <WeekCells v={t} cur={cur} s={s} be={be} />
            <td className="pnl-c-action" />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

// ── Overview ────────────────────────────────────────────────────────────
function Kpi({ k, children, sub }) {
  return <div className="pnl-kpi"><span className="pnl-k">{k}</span><b>{children}</b>{sub ? <small>{sub}</small> : null}</div>;
}

/** ROAS on a scale with break-even marks: where we are vs where we need to be. */
function BeScale({ roas, be, beTrue, s }) {
  const max = Math.max(4, Math.ceil(((roas || 0) + 0.5) * 2) / 2, (beTrue || 0) + 1);
  const at = (v) => `${Math.min(100, Math.max(0, (v / max) * 100))}%`;
  const ok = roas != null && be != null && roas >= be;
  return (
    <div className="pnl-be">
      <div className="pnl-be-track">
        {be != null ? <i className="pnl-be-zone" style={{ width: at(be) }} /> : null}
        {roas != null ? <i className={`pnl-be-fill ${ok ? 'pos' : 'neg'}`} style={{ width: at(roas) }} /> : null}
        {be != null ? <span className="pnl-be-mark" style={{ left: at(be) }} title={`Break-even ${x2(be)}`} /> : null}
        {beTrue != null ? <span className="pnl-be-mark true" style={{ left: at(beTrue) }} title={`True break-even, all costs ${x2(beTrue)}`} /> : null}
      </div>
      <div className="pnl-be-legend">
        <span><b><Roas v={roas} s={s} be={be} /></b> now</span>
        {be != null ? <span><i className="pnl-key k-be" />break-even <b>{x2(be)}</b></span> : null}
        {beTrue != null ? <span><i className="pnl-key k-true" />true (all costs) <b>{x2(beTrue)}</b></span> : null}
      </div>
    </div>
  );
}

function Periods({ o, cur, s }) {
  const P = o.periods;
  const rows = [P.today, P.yesterday, P.last7, P.mtd].filter(Boolean);
  return (
    <table className="pnl-periods">
      <thead><tr><th /><th>Revenue</th><th>Ads</th><th>ROAS</th><th>CPC</th><th>Orders</th><th>Profit</th><th>Margin</th></tr></thead>
      <tbody>
        {rows.map((p) => (
          <tr key={p.label} className={p === P.mtd ? 'is-total' : ''}>
            <td>{p.label}</td><td>{money0(p.revenue, cur)}</td><td>{money0(p.ads, cur)}</td>
            <td><Roas v={p.roas} s={s} be={o.beroas} /></td>
            <td>{money(p.cpc, cur)}</td>
            <td>{int(p.orders)}</td>
            <td className={tone(p.profit)}>{money0(p.profit, cur)}</td>
            <td className="pnl-dim">{pct(p.margin, 1)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Channels({ o, cur, s }) {
  if (!o.channels?.length) return null;
  return (
    <div className="pnl-chan-wrap">
      <table className="pnl-chan">
        <thead><tr><th /><th>Revenue</th><th>Ads</th><th title="Our orders ÷ spend">ROAS</th><th title="What the ad platform reports">Reported</th></tr></thead>
        <tbody>
          {o.channels.map((c) => (
            <tr key={c.id}>
              <td><span className="pnl-chan-name"><ChannelMark id={c.id} size={14} />{c.label}{c.estimate ? <small title="Shop orders × CAC (Settings)">est.</small> : null}</span></td>
              <td>{c.revenue != null ? money0(c.revenue, cur) : <span className="pnl-dim">—</span>}</td>
              <td>{c.spend ? money0(c.spend, cur) : <span className="pnl-dim">—</span>}</td>
              <td title={c.roas == null && c.store_roas != null ? 'No click attribution yet: store revenue ÷ Google spend' : undefined}><Roas v={c.roas ?? c.store_roas} s={s} be={c.id === 'google' ? o.beroas : null} /></td>
              <td className="pnl-dim">{c.roas_reported != null ? x2(c.roas_reported) : '—'}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr><td>Blended</td><td>{money0(o.revenue, cur)}</td><td>{money0(o.ads, cur)}</td><td><Roas v={o.mer} s={s} /></td><td /></tr>
        </tfoot>
      </table>
    </div>
  );
}

function Statement({ o, cur }) {
  const gross = o.revenue || 0;
  return (
    <div className="pnl-fall">
      {o.lines.map((l) => (
        <div key={l.id} className={`pnl-fall-row${l.id === 'revenue' ? ' top' : ''}`}>
          <span className="pnl-fall-l">{['google', 'meta', 'shop', 'email'].includes(l.id) ? <ChannelMark id={l.id} size={12} /> : null}{l.label}</span>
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
  );
}

function StoresCard({ data, onStore }) {
  if (!data.all_stores) return null;
  const s = data.settings;
  return (
    <section className="pnl-card">
      <header><h3>Stores</h3><span className="pnl-k">in USD · click to open</span></header>
      <table className="pnl-periods pnl-stores">
        <thead><tr><th /><th>Revenue</th><th>Ads</th><th>ROAS</th><th>Break-even</th><th>Orders</th><th>Profit</th><th>Margin</th></tr></thead>
        <tbody>
          {data.stores.map((st) => (
            <tr key={st.slug} onClick={() => onStore(st.slug)} className="is-link">
              <td>{st.name}{st.currency !== 'USD' ? <small className="pnl-dim"> {st.currency}</small> : null}</td>
              <td>{money0((st.revenue || 0) * st.usd_rate, 'USD')}</td>
              <td>{money0((st.ads || 0) * st.usd_rate, 'USD')}</td>
              <td><Roas v={st.roas} s={s} be={st.beroas} /></td>
              <td className="pnl-dim">{x2(st.beroas)}</td>
              <td>{int(st.orders)}</td>
              <td className={tone(st.net_profit)}>{money0((st.net_profit || 0) * st.usd_rate, 'USD')}</td>
              <td className="pnl-dim">{pct(st.margin, 1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Overview({ data, onPanel, onStore }) {
  const o = data.overview;
  const cur = data.store.currency;
  const s = data.settings;
  const isCurrent = data.today.slice(0, 7) === data.month;
  const f = o.fixed || {};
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
        <Kpi k="Revenue">{money0(o.revenue, cur)}</Kpi>
        <Kpi k="Ad spend" sub={o.revenue ? `${pct(o.ads / o.revenue)} of revenue` : null}>{money0(o.ads, cur)}</Kpi>
        <Kpi k="ROAS" sub={o.beroas ? `break-even ${x2(o.beroas)}` : null}><Roas v={o.roas} s={s} be={o.beroas} /></Kpi>
        <Kpi k="MER" sub="all revenue ÷ all ads">{o.mer != null ? x2(o.mer) : '—'}</Kpi>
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

      <section className="pnl-card">
        <header><h3>Performance</h3><span className="pnl-k">true profit · ROAS from our orders</span></header>
        <Periods o={o} cur={cur} s={s} />
      </section>

      <StoresCard data={data} onStore={onStore} />

      <div className="pnl-ov-grid">
        <section className="pnl-card">
          <header><h3>Profit &amp; loss</h3><span className="pnl-k">% of revenue</span></header>
          <Statement o={o} cur={cur} />
          <footer className="pnl-card-foot">
            {!data.all_stores ? <button type="button" className="pnl-link" onClick={() => onPanel('fixed')}>{o.fixed_month ? `Fixed ${money0(o.fixed_month, cur)}/mo` : 'Add fixed costs'}</button> : <span className="pnl-meta">Fixed {money0(o.fixed_month, cur)}/mo</span>}
            {!data.all_stores ? <button type="button" className="pnl-link" onClick={() => onPanel('variable')}>{(data.variable_costs || []).some((c) => !c.in_fees) ? `Variable ${money0((data.variable_costs || []).filter((c) => !c.in_fees).reduce((a, c) => a + c.monthly, 0), cur)}` : 'Add variable costs'}</button> : null}
            {!data.all_stores ? <CogsLine o={o} onPanel={onPanel} /> : null}
            {o.fees?.estimated_pct != null && o.fees.estimated_pct > 0.005 ? <span className="pnl-meta" title="PayPal (no fee data from Shopify) or orders not re-read yet">{pct(o.fees.estimated_pct)} of fees estimated</span> : <span className="pnl-meta">Fees exact from Shopify</span>}
          </footer>
        </section>

        <section className="pnl-card">
          <header><h3>Break-even</h3><span className="pnl-k">Google ROAS needed to not lose money</span></header>
          <BeScale roas={o.roas} be={o.beroas} beTrue={o.beroas_true} s={s} />
          <BeLadder data={data} compact />
          {f.month ? (
            <div className="pnl-cover">
              <div className="pnl-cover-bar"><i className={f.covered_pct >= 1 ? '' : 'part'} style={{ width: `${Math.min(100, Math.round((f.covered_pct || 0) * 100))}%` }} /></div>
              <span>Fixed costs {f.covered_pct >= 1 ? 'covered' : `${pct(f.covered_pct)} covered`} · {money0(f.month, cur)} this month</span>
            </div>
          ) : null}
          <Channels o={o} cur={cur} s={s} />
        </section>
      </div>
    </div>
  );
}

function CogsLine({ o, onPanel }) {
  const c = o.cogs;
  if (!c.orders_costed) return <button type="button" className="pnl-link" onClick={() => onPanel('cogs')}>Invoices</button>;
  return <button type="button" className="pnl-link" onClick={() => onPanel('cogs')}>COGS {pct(c.invoiced_pct)} invoiced</button>;
}

// ── Monthly: CFO boxes under the sheet ──────────────────────────────────
// ── Break-even ladder: what ROAS each layer of cost needs ────────────────
const LADDER_SHORT = { product: 'Product', variable: '+ Variable', ads: '+ Other ads', fixed: '+ Fixed' };
function BeLadder({ data, compact = false }) {
  const t = data.targets || {};
  const o = data.overview;
  const s = data.settings;
  const cur = data.store.currency;
  const steps = t.ladder || o.ladder || [];
  if (!steps.length) return <p className="pnl-meta">Needs a few days of sales.</p>;
  const last = steps[steps.length - 1];
  const gap = o.roas != null && last.roas != null ? o.roas - last.roas : null;
  return (
    <div className={`pnl-ladder${compact ? ' compact' : ''}`}>
      {steps.map((st, i) => (
        <div key={st.id} className={`pnl-step${i === steps.length - 1 ? ' is-true' : ''}`} title={i ? `${st.label} add ${x2(st.add)} to the ROAS you need` : 'COGS, Shopify fees, refunds and the media buyer fee only'}>
          <span className="pnl-k">{compact ? (LADDER_SHORT[st.id] || st.label) : i ? `+ ${st.label}` : st.label}</span>
          <b>{x2(st.roas)}</b>
          <small>{i ? `+${x2(st.add)}${st.amount ? ` · ${money0(st.amount, cur)}` : ''}` : 'break-even'}</small>
        </div>
      ))}
      <div className={`pnl-step is-now ${gap == null ? '' : gap >= 0 ? 'pos' : 'neg'}`} title="Revenue ÷ Google spend, this month">
        <span className="pnl-k">ROAS now</span>
        <b><Roas v={o.roas} s={s} be={o.beroas} /></b>
        <small>{gap == null ? '' : compact ? `${gap >= 0 ? '+' : '−'}${x2(Math.abs(gap))} vs true` : gap >= 0 ? `${x2(gap)} over true break-even` : `${x2(-gap)} under — losing money`}</small>
      </div>
    </div>
  );
}

function BreakEvenBox({ data }) {
  const t = data.targets;
  const tro = (t.with_overhead?.troas || []).filter((r) => r.roas != null);
  return (
    <section className="pnl-box pnl-box-wide">
      <header><h3>Break-even ROAS</h3><span className="pnl-k">Google ROAS needed, layer by layer, at this month&rsquo;s revenue</span></header>
      <BeLadder data={data} />
      <div className="pnl-shares">
        <span>COGS <b>{pct(t.cogs_actual_pct, 1)}</b></span>
        <span>Fees <b>{pct(t.fee_pct, 1)}</b></span>
        <span>Refunds <b>{pct(t.refund_pct, 1)}</b></span>
        {t.mb_pct ? <span>MB <b>{pct(t.mb_pct)}</b> of spend</span> : null}
        {t.variable_pct ? <span>Variable <b>{pct(t.variable_pct, 1)}</b></span> : null}
        {t.other_ads_pct ? <span>Other ads <b>{pct(t.other_ads_pct, 1)}</b></span> : null}
        {t.fixed_pct ? <span>Fixed <b>{pct(t.fixed_pct, 1)}</b></span> : null}
        {tro.length ? <span className="pnl-shares-r">Net margin {tro.map((r) => <span key={r.margin}>{pct(r.margin)} <b>{x2(r.roas)}</b></span>)}</span> : null}
      </div>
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

function FixedBox({ data, onPanel }) {
  const cur = data.store.currency;
  const groups = data.fixed_groups || [];
  const total = groups.reduce((a, g) => a + g.monthly, 0);
  const [open, setOpen] = useState(() => ls.get('fixed.open', []));
  const toggle = (k) => { const n = open.includes(k) ? open.filter((x) => x !== k) : [...open, k]; setOpen(n); ls.set('fixed.open', n); };
  const rev = runRevenue(data);
  const ord = runOrders(data);
  const share = (v) => (rev ? pct(v / rev, 1) : '');
  const per = (v) => (ord ? money(v / ord, cur) : '');
  return (
    <section className="pnl-box">
      <header>
        <h3>Fixed costs</h3>
        {total ? <span className="pnl-k">{money0(total, cur)}/mo · {share(total)} of revenue</span> : null}
        {!data.all_stores ? <button type="button" className="pnl-link" onClick={() => onPanel('fixed')}>Edit</button> : null}
      </header>
      {groups.length ? (
        <table className="pnl-t pnl-t-cost">
          <thead><tr><th /><th title="Per month">Month</th><th title="Share of this month's revenue on pace">% rev</th><th title="Per order on pace">/ order</th></tr></thead>
          {groups.map((g) => {
            const isOpen = open.includes(g.category);
            return (
              <tbody key={g.category}>
                <tr className="is-group" onClick={() => toggle(g.category)} aria-expanded={isOpen}>
                  <td><span className={`pnl-caret${isOpen ? ' open' : ''}`}>›</span>{g.label}<small className="pnl-dim"> {g.items.length}</small></td>
                  <td>{money0(g.monthly, cur)}</td><td className="pnl-dim">{share(g.monthly)}</td><td className="pnl-dim">{per(g.monthly)}</td>
                </tr>
                {isOpen ? g.items.map((c) => (
                  <tr key={`${c.store || ''}${c.id}`} className="is-item">
                    <td title={c.note || c.name}>{c.name}{c.store ? <small className="pnl-dim"> · {c.store}</small> : null}{c.currency !== cur ? <small className="pnl-dim"> · {money(c.amount, c.currency)} {c.currency}{c.cadence === 'year' ? '/yr' : ''}</small> : c.cadence === 'year' ? <small className="pnl-dim"> · yearly</small> : null}</td>
                    <td>{money(c.monthly, cur)}</td><td className="pnl-dim">{share(c.monthly)}</td><td className="pnl-dim">{per(c.monthly)}</td>
                  </tr>
                )) : null}
              </tbody>
            );
          })}
          <tfoot><tr><td>Per month</td><td>{money0(total, cur)}</td><td>{share(total)}</td><td>{per(total)}</td></tr></tfoot>
        </table>
      ) : <p className="pnl-meta">None yet. Add the Shopify plan, apps and tools.</p>}
    </section>
  );
}

function VariableBox({ data, onPanel }) {
  const cur = data.store.currency;
  const list = data.variable_costs || [];
  const counted = list.filter((c) => !c.in_fees);
  const total = counted.reduce((a, c) => a + (c.monthly || 0), 0);
  const ord = (data.total?.orders || 0) + (data.total?.shop_orders || 0);
  const gross = data.overview.revenue || 0;
  return (
    <section className="pnl-box">
      <header>
        <h3>Variable costs</h3>
        {total ? <span className="pnl-k">{money0(total, cur)} so far · {gross ? pct(total / gross, 1) : ''} of revenue</span> : null}
        {!data.all_stores ? <button type="button" className="pnl-link" onClick={() => onPanel('variable')}>Edit</button> : null}
      </header>
      {list.length ? (
        <table className="pnl-t pnl-t-cost pnl-t-var">
          <thead><tr><th /><th>How</th><th>Month</th><th title="Per order this month">/ order</th></tr></thead>
          <tbody>
            {list.map((c) => (
              <tr key={`${c.store || ''}${c.id}`} className={c.in_fees ? 'is-dim' : ''} title={c.in_fees ? 'Already counted in Fees — shown here, not added twice' : c.note || undefined}>
                <td>{c.name}{c.store ? <small className="pnl-dim"> · {c.store}</small> : null}</td>
                <td className="pnl-dim">{c.basis}</td>
                <td>{money(c.monthly, cur)}</td>
                <td className="pnl-dim">{ord ? money(c.monthly / ord, cur) : ''}</td>
              </tr>
            ))}
          </tbody>
          {counted.length ? <tfoot><tr><td>Off profit</td><td /><td>{money0(total, cur)}</td><td>{ord ? money(total / ord, cur) : ''}</td></tr></tfoot> : null}
        </table>
      ) : <p className="pnl-meta">None this month. Add chargeback.io alerts, AI credits, phone top-ups.</p>}
    </section>
  );
}

// ── Products: price check per product (active only) ─────────────────────
const VERDICT = { under: ['Underpriced', 'neg'], over: ['Room to lower', 'pos'], ok: ['On target', ''] };

function ProductRow({ p, cur, store, onApplied, st }) {
  const [busy, setBusy] = useState('');
  const [done, setDone] = useState('');
  const apply = async (kind) => {
    const isPrice = kind === 'price';
    const msg = isPrice
      ? `${p.title}\n\nPrice ${money(p.price_now, cur)} → ${money(p.suggested_price, cur)} on Shopify (all variants, compare-at kept ≤ 50% off).`
      : `${p.title}\n\nShopify unit cost ${money(p.unit_cost_now, cur) || '—'} → ${money(p.cost_update, cur)} (the invoiced landed cost), so new orders estimate COGS right.`;
    if (!window.confirm(msg)) return;
    setBusy(kind);
    try {
      await api('/api/pnl/desk/products/apply', { method: 'POST', body: { store, product_id: p.product_id, price: isPrice ? p.suggested_price : null, unit_cost: isPrice ? null : p.cost_update } });
      setDone(isPrice ? `Price ${money(p.suggested_price, cur)}` : `Cost ${money(p.cost_update, cur)}`); onApplied?.();
    } catch (e) { setDone(e.message); } finally { setBusy(''); }
  };
  const v = VERDICT[p.verdict];
  const tone2 = p.flag === 'high' ? 'neg' : p.flag === 'low' ? 'pos' : '';
  return (
    <tr className={p.status && p.status !== 'ACTIVE' ? 'is-dim' : ''}>
      <td className="pnl-t-name" title={p.title}>{p.title}<StatusPill status={p.status} /></td>
      <td>{int(p.units)}</td>
      <td>{money(p.price_now, cur)}</td>
      <td title={p.units_invoiced ? `${p.units_invoiced} of ${p.units} units invoiced` : 'Not invoiced yet'}>
        {p.unit_cost_actual != null ? money(p.unit_cost_actual, cur) : <span className="pnl-dim">—</span>}
        {p.cost_update != null ? <small className="pnl-warn" title="Shopify unit cost differs from invoices"> Shopify {money(p.unit_cost_now, cur) || '—'}</small> : null}
      </td>
      <td className={tone2}><b>{pct(p.cogs_pct_now ?? p.cogs_pct_actual, 1)}</b></td>
      <td title="ROAS this product needs to break even after all costs">{x2(p.be_roas)}</td>
      <td className={tone(p.profit_unit)} title={`At the store's ROAS now (${x2(st.roas)})`}>{p.profit_unit != null ? money(p.profit_unit, cur, { sign: true }) : ''}</td>
      <td>{v ? <span className={`pnl-state ${v[1]}`}>{v[0]}</span> : ''}</td>
      <td className="pnl-t-act">
        {done ? <span className="pnl-meta">{done}</span> : (
          <>
            {p.suggested_price ? <button type="button" className="pnl-btn pnl-sm" disabled={Boolean(busy)} onClick={() => apply('price')} title="Set this price on Shopify">{busy === 'price' ? '…' : `Price → ${money(p.suggested_price, cur)}`}</button> : null}
            {p.cost_update != null ? <button type="button" className="pnl-btn pnl-sm" disabled={Boolean(busy)} onClick={() => apply('cost')} title="Set the Shopify unit cost to the invoiced cost">{busy === 'cost' ? '…' : `Cost → ${money(p.cost_update, cur)}`}</button> : null}
          </>
        )}
      </td>
    </tr>
  );
}

function ProductsBox({ data, store }) {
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
  return (
    <section className="pnl-box pnl-box-wide">
      <header>
        <h3>Product prices</h3>
        <span className="pnl-k">invoiced cost vs Shopify price now · target {pct(st.price_target_pct)} COGS · x4.99 / x9.99</span>
        <Seg value={String(days)} options={[['0', 'Month'], ['60', '60 days']]} onChange={(v) => setDays(Number(v))} label="Period" />
      </header>
      {err ? <div className="pnl-err">{err}</div> : null}
      {!r ? <div className="pnl-meta">Loading…</div> : !r.lines_ready ? (
        <p className="pnl-meta">Products appear after the next Refresh (orders are being re-read with their line items).</p>
      ) : (
        <>
          <Seg value={t} onChange={setTab} label="Products" options={[
            ['under', `Over ${pct(st.cogs_high_pct)} COGS`, lists.under.length], ['over', `Under ${pct(st.cogs_low_pct)}`, lists.over.length],
            ['cost', 'Cost off', lists.cost.length], ['all', 'All active', lists.all.length],
          ]} />
          {rows.length ? (
            <div className="pnl-scroll pnl-scroll-flat">
              <table className="pnl-t pnl-t-prod">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th title="Units sold in the period">Sold</th>
                    <th title="Price on Shopify now (before discounts)">Price</th>
                    <th title="Landed cost per unit from supplier invoices (product + shipping + duty)">Cost</th>
                    <th title="Cost ÷ what a sale really brings in at this price (after the usual discounts and VAT)">COGS %</th>
                    <th title="Google ROAS this product needs to break even after all costs">BE ROAS</th>
                    <th title="Profit per sale at the store's ROAS now, after every cost">Profit / sale</th>
                    <th />
                    <th />
                  </tr>
                </thead>
                <tbody>{rows.slice(0, 40).map((p) => <ProductRow key={p.product_id} p={p} cur={cur} store={store} onApplied={load} st={r.metrics || {}} />)}</tbody>
              </table>
            </div>
          ) : <div className="pnl-meta pnl-prods-empty">{t === 'under' ? 'No active product is over the COGS ceiling.' : 'None.'}</div>}
          <div className="pnl-foot-notes">
            {!r.catalog_ready ? <span className="pnl-meta">Active / draft status loads on the next Refresh.</span> : null}
            {r.no_invoice ? <span className="pnl-meta">{r.no_invoice} active product{r.no_invoice === 1 ? '' : 's'} not invoiced yet (Shopify cost used).</span> : null}
            {r.inactive?.length ? <button type="button" className="pnl-link" onClick={() => setShowOff(!showOff)}>{r.inactive.length} sold but not active</button> : null}
          </div>
          {showOff ? <div className="pnl-meta">{r.inactive.map((p) => `${p.title} (${(p.status || '').toLowerCase()})`).join(' · ')}</div> : null}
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
    <section className="pnl-box pnl-box-wide">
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

function MonthBoxes({ data, store, onPanel }) {
  return (
    <div className="pnl-boxes">
      <BreakEvenBox data={data} />
      <FixedBox data={data} onPanel={onPanel} />
      <VariableBox data={data} onPanel={onPanel} />
      {!data.all_stores ? <ProductsBox data={data} store={store} /> : null}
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

function DropResults({ results, busy, cur, onClose, onReview, onMatch }) {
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
    if (id === 'products') { setView('days'); setTimeout(() => document.querySelector('.pnl-box-wide')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 80); return; }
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
          {view === 'weeks' ? <WeeksView data={data} /> : null}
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
        onMatch={!isAll ? () => { setReview(null); setCogsTab('match'); setPanel('cogs'); setDrop({ busy: '', results: [] }); } : null} />

      <Sheet open={panel === 'cols'} onClose={() => setPanel('')} title="Columns">
        <ColumnPicker all={allCols} hidden={hiddenIds} onChange={setHiddenIds} />
      </Sheet>
      {!isAll ? (
        <>
          <Sheet open={panel === 'settings'} onClose={() => setPanel('')} title="P&L settings" className="quick">
            {data && !data.all_stores ? <SettingsPanel store={store} settings={data.settings} currency={cur} onSaved={load} /> : null}
          </Sheet>
          <Sheet open={panel === 'cogs'} onClose={() => { setPanel(''); setReview(null); }} title="Invoices & COGS" className="quick">
            {data && !data.all_stores ? <CogsPanel store={store} currency={cur} month={month} review={review} tab={cogsTab} onFiles={onFiles} onChanged={load} /> : null}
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
