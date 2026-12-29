// R115 — the two P&L views that answer "what did my products really cost?"
//   OrdersVsInvoices — the month's orders: estimated (Shopify) vs actual (supplier
//                      invoice) cost, newest first. Tap an order to see its products.
//   InvoiceSummary   — the same view for one dropped invoice PDF.
//   ProductPrices    — per product: an editable new price (charm steps, cost-target
//                      picker), live cost %, profit, break-even ROAS and compare-at,
//                      saved one by one or in bulk.
// Words carry the sign: "$12.75 more" (red, paid more) / "$1.25 less" (green, saved).
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import { Seg } from '../Sheet.jsx';
import { compareFor, stepCharm, suggestPrice, unitEconomics } from '../../server/pnl/desk/priceMath.js';

const SYM = { USD: '$', GBP: '£', CAD: '$', EUR: '€', AUD: '$', CNY: '¥' };
const SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const PAGE = 12;

export function money(v, cur, dp = 2) {
  if (v == null || !Number.isFinite(Number(v))) return '';
  const n = Number(v);
  return `${n < 0 ? '−' : ''}${SYM[cur] ?? ''}${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp })}`;
}
const pct = (v) => (v == null || !Number.isFinite(Number(v)) ? '' : `${+(Number(v) * 100).toFixed(Math.abs(Number(v) * 1000 - Math.round(Number(v) * 100) * 10) >= 1 ? 1 : 0)}%`);
const roas = (v) => (v == null ? '—' : Number(v).toFixed(2));
const day = (d) => (d ? `${SHORT[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}` : '');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const EPS = 0.5; // under 50¢ counts as "same"

/** Shopify CDN photo at thumbnail size. */
function thumbSrc(url, w) {
  if (!url) return '';
  if (!/cdn\.shopify\.com|shopify\.com\/s\/files/.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}width=${w * 2}`;
}

export function Thumb({ src, title = '', size = 40 }) {
  const [bad, setBad] = useState(false);
  const style = { width: size, height: size };
  if (!src || bad) return <span className="cx-thumb is-empty" style={style} aria-hidden="true">{(title.trim()[0] || '·').toUpperCase()}</span>;
  return <img className="cx-thumb" style={style} src={thumbSrc(src, size)} alt="" loading="lazy" onError={() => setBad(true)} />;
}

/** "+" means the supplier charged more than estimated. */
function Diff({ v, cur, big = false }) {
  if (v == null) return <span className="cx-dim">—</span>;
  if (Math.abs(v) < EPS) return <span className="cx-dim">Same</span>;
  return <span className={`cx-diff ${v > 0 ? 'is-more' : 'is-less'}${big ? ' is-big' : ''}`}>{money(Math.abs(v), cur)} <em>{v > 0 ? 'more' : 'less'}</em></span>;
}

/** Estimated → Actual → Difference, then one plain sentence. */
function CostSummary({ est, actual, diff, billed, over, under, cur, note }) {
  const share = est > 0 && diff != null ? Math.abs(diff) / est : null;
  let say;
  if (!billed) say = 'No orders billed yet. Drop the supplier invoice PDF to see real costs.';
  else if (Math.abs(diff) < EPS) say = `${plural(billed, 'order')} billed. The invoices match the estimate.`;
  else say = `You paid ${money(Math.abs(diff), cur)} ${diff > 0 ? 'more' : 'less'} than estimated${share >= 0.01 ? ` (${pct(share)})` : ''}.`
    + `${over ? ` ${plural(over, 'order')} cost more` : ''}${over && under ? ',' : ''}${under ? ` ${under} cost less` : ''}${over || under ? '.' : ''}`;
  return (
    <div className="cx-sum">
      <div className="cx-sum-row">
        <div><span>Estimated</span><b>{money(est, cur) || '—'}</b><small>Shopify cost</small></div>
        <i className="cx-arrow" aria-hidden="true">→</i>
        <div><span>Actual</span><b>{billed ? money(actual, cur) : '—'}</b><small>Supplier invoice</small></div>
        <div className="cx-sum-diff"><span>Difference</span><b>{billed ? <Diff v={diff} cur={cur} big /> : '—'}</b><small>{billed ? plural(billed, 'order') : ' '}</small></div>
      </div>
      <p className="cx-say">{say}{note ? <span className="cx-dim"> {note}</span> : null}</p>
    </div>
  );
}

// Order states → a short label. Cancelled-but-billed is the one to chase.
const STATE = {
  invoiced: null,
  missing: ['Not billed yet', 'warn'],
  waiting: ['Not shipped', 'dim'],
  refunded: ['Refunded', 'dim'],
  cancelled: ['Cancelled', 'dim'],
  cancelled_shipped: ['Cancelled, billed', 'neg'],
  unmatched: ['No Shopify order', 'neg'],
};

function itemsLine(items = []) {
  if (!items.length) return '';
  const first = items[0].title;
  return items.length > 1 ? `${first} + ${items.length - 1} more` : first;
}

function OrderRow({ o, cur, open, onToggle }) {
  const st = STATE[o.state];
  const billed = o.invoice != null;
  const items = o.items || [];
  const can = items.length > 0;
  return (
    <div className={`cx-order${open ? ' is-open' : ''}`}>
      <button type="button" className="cx-order-row" onClick={can ? onToggle : undefined} aria-expanded={can ? open : undefined} disabled={!can}>
        <span className="cx-order-id"><b>{o.name}</b><small>{day(o.day)}</small></span>
        <span className="cx-order-what">
          <span className="cx-stack">{items.slice(0, 3).map((i, k) => <Thumb key={k} src={i.image} title={i.title} size={28} />)}</span>
          <span className="cx-order-title" title={items.map((i) => i.title).join(', ')}>{itemsLine(items) || <span className="cx-dim">—</span>}</span>
        </span>
        <span className="cx-num" data-l="Estimated">{o.est_cost != null ? <>{o.est_source === 'est' ? <i className="cx-approx" title="No Shopify cost: estimated from the COGS target">≈</i> : null}{money(o.est_cost, cur)}</> : <span className="cx-dim">—</span>}</span>
        <span className="cx-num" data-l="Actual">{billed ? money(o.invoice, cur) : <span className="cx-dim">—</span>}</span>
        <span className="cx-num cx-num-diff" data-l="Difference">
          {st ? <span className={`cx-tag ${st[1]}`}>{st[0]}</span> : <Diff v={o.diff} cur={cur} />}
        </span>
        <span className="cx-chev" aria-hidden="true">{can ? '›' : ''}</span>
      </button>
      {open ? (
        <div className="cx-items">
          {items.map((i, k) => (
            <div key={k} className="cx-item">
              <Thumb src={i.image} title={i.title} size={44} />
              <span className="cx-item-name"><b>{i.title}</b><small>{[i.variant, i.qty > 1 ? `× ${i.qty}` : ''].filter(Boolean).join(' · ') || ' '}</small></span>
              <span className="cx-item-num"><small>Sold for</small>{money(i.sold, cur)}</span>
              <span className="cx-item-num"><small>Shopify cost</small>{i.unit_cost != null ? money(i.unit_cost * i.qty, cur) : <span className="cx-dim">none</span>}</span>
            </div>
          ))}
          {o.state === 'cancelled_shipped' ? <p className="cx-hint neg">Cancelled but billed. Ask the supplier for this back.</p> : null}
          {o.invoices > 1 ? <p className="cx-hint neg">Billed on {o.invoices} invoices ({o.invoice_ref}). Check for a double charge.</p> : null}
          {o.est_source === 'est' ? <p className="cx-hint">No cost in Shopify, so the estimate is the COGS target.</p> : null}
          {o.invoice_ref && o.invoices <= 1 ? <p className="cx-hint">Invoice {o.invoice_ref}</p> : null}
        </div>
      ) : null}
    </div>
  );
}

function OrderList({ rows, cur, empty }) {
  const [open, setOpen] = useState(null);
  const [all, setAll] = useState(false);
  if (!rows.length) return <p className="cx-empty">{empty}</p>;
  const list = all ? rows : rows.slice(0, PAGE);
  return (
    <div className="cx-orders">
      <div className="cx-order-head" aria-hidden="true">
        <span>Order</span><span>Products</span><span>Estimated</span><span>Actual</span><span>Difference</span><span />
      </div>
      {list.map((o) => <OrderRow key={o.key} o={o} cur={cur} open={open === o.key} onToggle={() => setOpen(open === o.key ? null : o.key)} />)}
      {rows.length > PAGE ? <button type="button" className="cx-more" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all ${rows.length}`}</button> : null}
    </div>
  );
}

async function downloadCsv(store, month) {
  const r = await api(`/api/pnl/desk/reconcile?store=${encodeURIComponent(store)}&month=${month}&csv=1`);
  const url = URL.createObjectURL(new Blob([r.csv], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url; a.download = `orders-vs-invoices-${store}-${month}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const fromMatch = (o) => ({ ...o, key: o.order_id, invoices: o.invoices || 0 });
const fromUnmatched = (l) => ({ key: `u${l.id}`, name: l.order_name, day: l.order_date || l.invoice_date || '', items: [], est_cost: null, invoice: l.amount, diff: null, state: 'unmatched', invoice_ref: l.ref || '' });

/** The month's orders, estimated vs actual cost. Used on the Monthly view and in the Invoices sheet. */
export function OrdersVsInvoices({ store, month, currency, card = false, csv = false }) {
  const [m, setM] = useState(null);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState('all');
  useEffect(() => {
    setM(null); setErr('');
    api(`/api/pnl/desk/match?store=${encodeURIComponent(store)}&month=${month}`).then(setM).catch((e) => setErr(e.message));
  }, [store, month]);
  const lists = useMemo(() => {
    if (!m) return null;
    const rows = m.orders.map(fromMatch);
    const problems = [...m.unmatched.map(fromUnmatched), ...rows.filter((o) => o.state === 'cancelled_shipped' || o.invoices > 1)];
    return {
      all: rows,
      more: rows.filter((o) => o.state === 'invoiced' && o.diff >= EPS),
      missing: rows.filter((o) => o.state === 'missing'),
      problems,
    };
  }, [m]);
  const s = m?.summary;
  const shipped = s ? s.invoiced + s.missing : 0;
  const t = lists && !lists[tab]?.length && tab !== 'all' ? 'all' : tab;
  const tabs = lists ? [
    ['all', 'All', lists.all.length],
    ...(lists.more.length ? [['more', 'Cost more', lists.more.length]] : []),
    ...(lists.missing.length ? [['missing', 'Not billed', lists.missing.length]] : []),
    ...(lists.problems.length ? [['problems', 'Check', lists.problems.length]] : []),
  ] : [];
  const EMPTY = { all: 'No orders this month yet.', more: 'No order cost more than estimated.', missing: 'Every shipped order is billed.', problems: 'Nothing to check.' };
  const body = !m ? (err ? <div className="pnl-err">{err}</div> : <p className="cx-empty">Loading…</p>) : !s.orders && !m.unmatched.length ? <p className="cx-empty">No orders this month yet.</p> : (
    <>
      <CostSummary est={s.billed_est} actual={s.billed_actual} diff={s.billed_diff} billed={s.invoiced} over={s.over} under={s.under} cur={currency}
        note={shipped ? `${s.invoiced} of ${shipped} shipped orders billed.` : ''} />
      {tabs.length > 1 ? <Seg value={t} onChange={setTab} label="Orders" options={tabs} /> : null}
      {t === 'problems' ? <p className="cx-hint">Bills for orders that were cancelled, billed twice, or aren't in Shopify. Ask the supplier about these.</p> : null}
      {t === 'missing' ? <p className="cx-hint">Shipped, no invoice yet. Profit uses the Shopify cost until the bill comes.</p> : null}
      <OrderList key={t} rows={lists[t]} cur={currency} empty={EMPTY[t]} />
    </>
  );
  if (!card) return <div className="cx">{body}</div>;
  return (
    <section className="pv-card cx cx-card">
      <header>
        <h3>Orders vs invoices</h3>
        <span>Newest first</span>
        {csv && s?.orders ? <button type="button" className="cx-ghost" onClick={() => downloadCsv(store, month).catch((e) => setErr(e.message))}>CSV</button> : null}
      </header>
      {body}
    </section>
  );
}

const fromOverview = (o) => ({
  key: o.order, name: o.order, day: o.day, items: o.items || [], est_cost: o.est_cost, est_source: o.est_source,
  invoice: o.true_cost, diff: o.diff, state: o.status === 'cancelled' ? 'cancelled_shipped' : 'invoiced',
  invoices: o.other_invoices ? 2 : 1, invoice_ref: o.other_invoices ? 'this and another invoice' : '',
});

/** One supplier invoice: every order on it, estimated vs actual. */
export function InvoiceSummary({ id, currency }) {
  const [ov, setOv] = useState(null);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState('all');
  useEffect(() => { setOv(null); api(`/api/pnl/desk/invoices/${id}/overview`).then(setOv).catch((e) => setErr(e.message)); }, [id]);
  if (!ov) return err ? <div className="pnl-err">{err}</div> : <p className="cx-empty">Loading…</p>;
  const cur = ov.currency || currency;
  const s = ov.summary;
  const rows = [...ov.orders.map(fromOverview), ...ov.unmatched.map((u, k) => ({ key: `u${k}`, name: u.order, items: [], est_cost: null, invoice: u.cost, diff: null, state: 'unmatched' }))];
  const lists = { all: rows, more: rows.filter((o) => o.diff >= EPS), less: rows.filter((o) => o.diff <= -EPS) };
  const t = !lists[tab].length ? 'all' : tab;
  const tabs = [['all', 'All', rows.length], ...(lists.more.length ? [['more', 'Cost more', lists.more.length]] : []), ...(lists.less.length ? [['less', 'Cost less', lists.less.length]] : [])];
  return (
    <div className="cx cx-inv">
      <CostSummary est={s.est_cost} actual={s.true_cost} diff={s.diff} billed={s.orders} over={s.over} under={s.under} cur={cur}
        note={ov.unmatched.length ? `${plural(ov.unmatched.length, 'line')} on the bill ${ov.unmatched.length === 1 ? 'has' : 'have'} no Shopify order.` : ''} />
      {tabs.length > 1 ? <Seg value={t} onChange={setTab} label="Orders" options={tabs} /> : null}
      <OrderList key={t} rows={lists[t]} cur={cur} empty="Nothing here." />
    </div>
  );
}

// ── Product prices ───────────────────────────────────────────────────────
// Every row is editable: the new price starts at the charm price for the chosen
// cost target, − / + step to the next x4.99 / x9.99, or type any price. Profit,
// break-even ROAS and compare-at update as you type (same maths as the server).
// Tick rows (or edit one) and apply them together.
const VIEWS = {
  under: { label: 'Raise price', dir: 1, hint: (st) => `Cost is over ${pct(st.cogs_high_pct)} of the price.`, empty: 'Nothing to raise. Every product is under the cost ceiling.' },
  over: { label: 'Can lower', dir: -1, hint: (st) => `Cost is under ${pct(st.cogs_low_pct)} of the price. Room to sell for less.`, empty: 'Nothing to lower.' },
  cost: { label: 'Fix cost', dir: 0, hint: () => "Shopify's cost doesn't match the supplier invoices.", empty: 'Every Shopify cost matches the invoices.' },
  all: { label: 'All', dir: 0, hint: () => 'Every active product that sold, most sold first.', empty: 'No products sold in this period.' },
};
const TARGETS = [0.3, 0.33, 0.35, 0.38, 0.4];
const same = (a, b) => a != null && b != null && Math.abs(a - b) < 0.005;
const parsePrice = (v) => { const n = Number(String(v ?? '').replace(/[^\d.]/g, '')); return n > 0 && n < 100000 ? Math.round(n * 100) / 100 : null; };
const offPct = (price, compare) => (compare > price ? Math.round((1 - price / compare) * 100) : null);

/** Charm price for the cost target, only in the direction the tab is about. */
function suggestFor(p, target, dir) {
  if (!(p.unit_cost_actual > 0) || !(p.price_now > 0)) return null;
  const s = suggestPrice(p.unit_cost_actual, target, p.gross_up || 1);
  if (s == null || Math.abs(s - p.price_now) < 0.5) return null;
  if (dir > 0 && s < p.price_now) return null;
  if (dir < 0 && s > p.price_now) return null;
  return s;
}

/** "was …" under a number, when it changed. */
function Was({ now, was, fmt }) {
  if (was == null || now == null || fmt(now) === fmt(was)) return null;
  return <small>was {fmt(was)}</small>;
}

function PriceInput({ value, edited, suggested, cur, onChange, onReset }) {
  const n = parsePrice(value);
  const step = (dir) => onChange(String(stepCharm(n ?? 0, dir)));
  return (
    <div className="cx-price">
      <div className="cx-step">
        <button type="button" aria-label="Lower price" onClick={() => step(-1)}>−</button>
        <label><span>{SYM[cur] ?? ''}</span>
          <input inputMode="decimal" value={value} aria-label="New price" className={n == null ? 'is-bad' : ''}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); step(e.key === 'ArrowUp' ? 1 : -1); } }}
            onFocus={(e) => e.target.select()} />
        </label>
        <button type="button" aria-label="Raise price" onClick={() => step(1)}>+</button>
      </div>
      {edited && suggested != null ? <button type="button" className="cx-link" onClick={onReset}>Use {money(suggested, cur)}</button> : null}
    </div>
  );
}

function ProductItem({ p, cur, view, roasNow, price, edited, suggested, checked, state, st, onPrice, onReset, onCheck, onApply, onCost }) {
  const next = parsePrice(price);
  const changed = next != null && !same(next, p.price_now);
  const cost = p.unit_cost;
  const now = unitEconomics(p.price_now, cost, p.gross_up || 1);
  const at = next != null ? unitEconomics(next, cost, p.gross_up || 1) : null;
  const cmpNext = changed ? compareFor(next, p.price_now, p.compare_at_now) : p.compare_at_now;
  const c = at?.cogs_pct;
  const cTone = c == null ? '' : c > (st.cogs_high_pct ?? 0.33) ? 'neg' : c < (st.cogs_low_pct ?? 0.3) ? 'pos' : '';
  const be = at?.be_roas;
  const beTone = be == null ? (at && at.profit <= 0 ? 'neg' : '') : roasNow == null ? '' : roasNow >= be ? 'pos' : 'neg';
  const showCost = p.cost_update != null && (view === 'cost' || view === 'all');
  return (
    <div className={`cx-prod${checked ? ' is-on' : ''}${changed ? ' is-changed' : ''}`}>
      <input type="checkbox" className="cx-check" checked={checked} disabled={!changed || state.busy} onChange={(e) => onCheck(e.target.checked)} aria-label={`Select ${p.title}`} />
      <Thumb src={p.image} title={p.title} size={44} />
      <div className="cx-prod-name">
        <b title={p.title}>{p.title}</b>
        <small>{plural(p.units, 'sold', 'sold')} · cost {cost != null ? money(cost, cur) : '—'}{p.cost_source === 'shopify' ? ' est.' : ''}{p.status && p.status !== 'ACTIVE' ? ` · ${p.status.toLowerCase()}` : ''}</small>
        {p.cost_update != null ? <small className="warn">Shopify cost {money(p.unit_cost_now, cur) || 'none'}</small> : null}
      </div>
      <div className="cx-num" data-l="Price">
        <PriceInput value={price} edited={edited} suggested={suggested} cur={cur} onChange={onPrice} onReset={onReset} />
        {changed ? <small>was {money(p.price_now, cur)}</small> : null}
      </div>
      <div className="cx-num" data-l="Cost %">
        <span className={cTone}>{c != null ? pct(c) : '—'}</span>
        <Was now={c} was={now?.cogs_pct} fmt={pct} />
      </div>
      <div className="cx-num" data-l="Profit / sale">
        <span className={at && at.profit <= 0 ? 'neg' : ''}>{at ? money(at.profit, cur) : '—'}</span>
        <Was now={at?.profit} was={now?.profit} fmt={(v) => money(v, cur)} />
      </div>
      <div className="cx-num" data-l="Break-even ROAS">
        <span className={beTone}>{be != null ? roas(be) : at && at.profit <= 0 ? 'Loss' : '—'}</span>
        <Was now={be} was={now?.be_roas} fmt={roas} />
      </div>
      <div className="cx-num" data-l="Compare-at">
        <span className={changed && !same(cmpNext, p.compare_at_now) ? 'is-up' : ''}>{cmpNext ? money(cmpNext, cur, 0) : <span className="cx-dim">None</span>}</span>
        {changed && !same(cmpNext, p.compare_at_now) && p.compare_at_now ? <small>was {money(p.compare_at_now, cur, 0)}</small>
          : cmpNext && next ? <small>{offPct(next, cmpNext)}% off</small> : null}
      </div>
      <div className="cx-prod-act">
        {state.done ? <span className="cx-done">{state.done}</span> : (
          <>
            {changed ? <button type="button" className="cx-btn" disabled={state.busy} onClick={onApply}>{state.busy ? '…' : 'Save'}</button> : null}
            {showCost ? <button type="button" className="cx-btn is-ghost" disabled={state.busy} onClick={onCost}>{`Cost ${money(p.cost_update, cur)}`}</button> : null}
          </>
        )}
        {state.err ? <small className="neg">{state.err}</small> : null}
      </div>
    </div>
  );
}

export function ProductPrices({ store, month, currency }) {
  const [r, setR] = useState(null);
  const [err, setErr] = useState('');
  const [days, setDays] = useState(0);
  const [tab, setTab] = useState('');
  const [all, setAll] = useState(false);
  const [showOff, setShowOff] = useState(false);
  const [target, setTarget] = useState(null);
  const [edits, setEdits] = useState({}); // product_id → typed price
  const [sel, setSel] = useState(() => new Set());
  const [rowState, setRowState] = useState({}); // product_id → { busy, done, err }
  const [bulk, setBulk] = useState(null); // { done, total } while applying
  const [note, setNote] = useState('');
  const load = useCallback(() => {
    setErr('');
    return api(`/api/pnl/desk/products?store=${encodeURIComponent(store)}&month=${month}${days ? `&days=${days}` : ''}`).then(setR).catch((e) => setErr(e.message));
  }, [store, month, days]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { setEdits({}); setSel(new Set()); setRowState({}); setNote(''); }, [store]);
  const st = r?.settings || {};
  const tgt = target ?? st.price_target_pct ?? 0.33;
  const targets = useMemo(() => [...new Set([...TARGETS, Number(st.price_target_pct) || 0.33].map((v) => Math.round(v * 1000) / 1000))].sort((a, b) => a - b), [st.price_target_pct]);
  const byUnits = (list) => [...list].sort((a, b) => b.units - a.units || String(a.title).localeCompare(String(b.title)));
  const lists = useMemo(() => {
    const active = (r?.products || []).filter((p) => !['DRAFT', 'ARCHIVED', 'DELETED'].includes(p.status));
    return { under: byUnits(r?.high || []), over: byUnits(r?.low || []), cost: byUnits(r?.cost_updates || []), all: byUnits(active) };
  }, [r]);
  const t = tab || (lists.under.length ? 'under' : lists.cost.length ? 'cost' : 'all');
  const dir = VIEWS[t].dir;
  const rows = lists[t] || [];
  const list = all ? rows : rows.slice(0, PAGE);
  const roasNow = r?.roas_now ?? null;
  const cur = currency;

  // New price per row: what you typed, else the target's charm price, else today's price.
  const plan = useMemo(() => {
    const out = new Map();
    for (const p of rows) {
      const suggested = t === 'cost' ? null : suggestFor(p, tgt, dir);
      const edited = edits[p.product_id] != null;
      const price = edited ? edits[p.product_id] : (suggested ?? p.price_now ?? '').toString();
      const n = parsePrice(price);
      out.set(p.product_id, { suggested, edited, price: edited ? price : n != null ? n.toFixed(2) : '', next: n, changed: n != null && !same(n, p.price_now) });
    }
    return out;
  }, [rows, edits, tgt, dir, t]);
  const changedIds = rows.filter((p) => plan.get(p.product_id)?.changed && !rowState[p.product_id]?.done).map((p) => p.product_id);
  const picked = changedIds.filter((id) => sel.has(id));
  const allOn = changedIds.length > 0 && picked.length === changedIds.length;
  const setOne = (id, on) => setSel((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
  const setRow = (id, v) => setRowState((m) => ({ ...m, [id]: { ...m[id], ...v } }));

  const send = async (p, body) => {
    setRow(p.product_id, { busy: true, err: '' });
    try {
      await api('/api/pnl/desk/products/apply', { method: 'POST', body: { store, product_id: p.product_id, price: null, unit_cost: null, ...body } });
      setRow(p.product_id, { busy: false, done: body.price != null ? `Now ${money(body.price, cur)}` : `Cost ${money(body.unit_cost, cur)}` });
      return true;
    } catch (e) { setRow(p.product_id, { busy: false, err: e.message }); return false; }
  };
  const describe = (p) => {
    const x = plan.get(p.product_id);
    const a = unitEconomics(p.price_now, p.unit_cost, p.gross_up || 1);
    const b = unitEconomics(x.next, p.unit_cost, p.gross_up || 1);
    const cmp = compareFor(x.next, p.price_now, p.compare_at_now);
    return `${p.title}\n  ${money(p.price_now, cur)} → ${money(x.next, cur)}`
      + (a?.be_roas != null || b?.be_roas != null ? ` · BE ROAS ${roas(a?.be_roas)} → ${roas(b?.be_roas)}` : '')
      + (p.compare_at_now && cmp && !same(cmp, p.compare_at_now) ? ` · compare-at ${money(p.compare_at_now, cur, 0)} → ${money(cmp, cur, 0)}` : '');
  };
  const applyPrices = async (items) => {
    if (!items.length) return;
    const head = items.length === 1 ? 'Save this price on Shopify (every variant)?' : `Save ${items.length} prices on Shopify (every variant)?`;
    if (!window.confirm(`${head}\n\n${items.slice(0, 12).map(describe).join('\n')}${items.length > 12 ? `\n…and ${items.length - 12} more` : ''}`)) return;
    setNote('');
    setBulk({ done: 0, total: items.length });
    let ok = 0;
    for (const p of items) {
      if (await send(p, { price: plan.get(p.product_id).next, reason: `Price check (${pct(tgt)} target)` })) ok += 1;
      setBulk((b) => ({ ...b, done: b.done + 1 }));
    }
    setBulk(null);
    setSel(new Set());
    setNote(ok === items.length ? `Saved ${plural(ok, 'price')}.` : `Saved ${ok} of ${items.length}. See the red rows.`);
    load();
  };
  const applyCost = async (p) => {
    if (!window.confirm(`${p.title}\n\nShopify cost ${money(p.unit_cost_now, cur) || '—'} → ${money(p.cost_update, cur)} (what the supplier charges now).`)) return;
    if (await send(p, { unit_cost: p.cost_update, reason: 'Invoice cost' })) load();
  };
  const pickedRows = rows.filter((p) => picked.includes(p.product_id));
  const gain = pickedRows.reduce((s, p) => {
    const a = unitEconomics(p.price_now, p.unit_cost, p.gross_up || 1);
    const b = unitEconomics(plan.get(p.product_id).next, p.unit_cost, p.gross_up || 1);
    return a && b ? s + (b.profit - a.profit) * (p.units || 0) : s;
  }, 0);

  return (
    <section className="pv-card cx cx-card pv-prods">
      <header>
        <h3>Product prices</h3>
        <span>{roasNow != null ? <>ROAS now <b>{roas(roasNow)}</b></> : null}</span>
      </header>
      {err ? <div className="pnl-err">{err}</div> : null}
      {!r ? <p className="cx-empty">Loading…</p> : !r.lines_ready ? <p className="cx-empty">Products appear after the next Refresh.</p> : (
        <>
          <div className="cx-bar">
            <Seg value={t} onChange={(v) => { setTab(v); setAll(false); setSel(new Set()); }} label="Products" options={Object.keys(VIEWS).map((k) => [k, VIEWS[k].label, lists[k].length])} />
            <Seg value={String(days)} options={[['0', 'Month'], ['60', '60 days']]} onChange={(v) => setDays(Number(v))} label="Period" />
          </div>
          {t !== 'cost' ? (
            <div className="cx-bar cx-target">
              <span className="cx-target-l">Price for cost at</span>
              <Seg value={String(tgt)} onChange={(v) => setTarget(Number(v))} label="Cost target" options={targets.map((v) => [String(v), pct(v)])} />
              {Object.keys(edits).length ? <button type="button" className="cx-ghost" onClick={() => setEdits({})}>Reset edits</button> : null}
            </div>
          ) : null}
          <p className="cx-hint">{VIEWS[t].hint(st)}{t !== 'cost' ? ' Use − / + (or ↑ ↓) to step charm prices, or type any price.' : ''}</p>
          {note ? <p className="cx-hint cx-note">{note}</p> : null}
          {rows.length ? (
            <div className="cx-prods">
              <div className="cx-prod cx-prod-head">
                <input type="checkbox" className="cx-check" checked={allOn} disabled={!changedIds.length || !!bulk}
                  onChange={(e) => setSel(e.target.checked ? new Set(changedIds) : new Set())} aria-label="Select all changed prices" title="Select every changed price" />
                <span /><span>Product</span><span>New price</span><span>Cost %</span><span>Profit / sale</span><span>Break-even ROAS</span><span>Compare-at</span><span />
              </div>
              {list.map((p) => {
                const x = plan.get(p.product_id);
                return (
                  <ProductItem key={p.product_id} p={p} cur={cur} view={t} roasNow={roasNow} st={st}
                    price={x.price} edited={x.edited} suggested={x.suggested}
                    checked={sel.has(p.product_id) && x.changed} state={rowState[p.product_id] || {}}
                    onPrice={(v) => { setEdits((m) => ({ ...m, [p.product_id]: v })); setOne(p.product_id, true); setRow(p.product_id, { done: '', err: '' }); }}
                    onReset={() => setEdits((m) => { const n = { ...m }; delete n[p.product_id]; return n; })}
                    onCheck={(on) => setOne(p.product_id, on)}
                    onApply={() => applyPrices([p])}
                    onCost={() => applyCost(p)} />
                );
              })}
              {rows.length > PAGE ? <button type="button" className="cx-more" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all ${rows.length}`}</button> : null}
            </div>
          ) : <p className="cx-empty">{VIEWS[t].empty}</p>}
          {picked.length || bulk ? (
            <div className="cx-bulk" role="region" aria-label="Selected prices">
              <span title="Extra profit on the units sold this period, at the new prices"><b>{bulk ? `Saving ${bulk.done}/${bulk.total}…` : `${picked.length} selected`}</b>
                {!bulk && Math.abs(gain) >= 1 ? <small className={gain > 0 ? 'pos' : 'neg'}> {gain > 0 ? '+' : '−'}{money(Math.abs(gain), cur, 0)} profit</small> : null}</span>
              {!bulk ? <button type="button" className="cx-ghost" onClick={() => setSel(new Set())}>Clear</button> : null}
              <button type="button" className="cx-btn" disabled={!!bulk} onClick={() => applyPrices(pickedRows)}>Save {plural(picked.length, 'price')}</button>
            </div>
          ) : null}
          <dl className="cx-legend">
            <div><dt>Profit / sale</dt><dd>Price minus payment fees and product cost, before ads. The most you can spend on ads to get one sale.</dd></div>
            <div><dt>Break-even ROAS</dt><dd>Below this, ads cost more than the product earns. {roasNow != null ? <><span className="pos">Green</span>: your ROAS now covers it. <span className="neg">Red</span>: it doesn&rsquo;t.</> : null}</dd></div>
            <div><dt>Compare-at</dt><dd>Keeps the same % off, rounded up to $5, never over 50% off. A lower price keeps the old compare-at.</dd></div>
          </dl>
          <div className="cx-foot">
            {!r.catalog_ready ? <span>Photos, prices and status load on the next Refresh.</span> : null}
            {r.no_invoice ? <span>{plural(r.no_invoice, 'product')} not billed yet (Shopify cost used, marked est.)</span> : null}
            {r.inactive?.length ? <button type="button" className="cx-ghost" onClick={() => setShowOff(!showOff)}>{r.inactive.length} sold but not active</button> : null}
          </div>
          {showOff ? <p className="cx-foot">{r.inactive.map((p) => `${p.title} (${(p.status || '').toLowerCase()})`).join(' · ')}</p> : null}
        </>
      )}
    </section>
  );
}
