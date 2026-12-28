// R115 — the two P&L views that answer "what did my products really cost?"
//   OrdersVsInvoices — the month's orders: estimated (Shopify) vs actual (supplier
//                      invoice) cost, newest first. Tap an order to see its products.
//   InvoiceSummary   — the same view for one dropped invoice PDF.
//   ProductPrices    — per product: price, real cost, profit per sale, break-even
//                      ROAS, and the one price (or cost) change to make.
// Words carry the sign: "$12.75 more" (red, paid more) / "$1.25 less" (green, saved).
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import { Seg } from '../Sheet.jsx';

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
const VIEWS = {
  under: { label: 'Raise price', hint: (st) => `Product cost is over ${pct(st.cogs_high_pct)} of the price. Raising it protects your profit.`, empty: 'Nothing to raise. Every product is under the cost ceiling.' },
  over: { label: 'Can lower', hint: (st) => `Product cost is under ${pct(st.cogs_low_pct)} of the price. A lower price can sell more and still hit target.`, empty: 'Nothing to lower.' },
  cost: { label: 'Fix cost', hint: () => "Shopify's cost doesn't match the supplier invoices. Fix it so new orders show the right profit.", empty: 'Every Shopify cost matches the invoices.' },
  all: { label: 'All', hint: () => 'Every active product that sold, most sold first.', empty: 'No products sold in this period.' },
};

function ProductItem({ p, cur, store, view, roasNow, onApplied }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  const [err, setErr] = useState('');
  const showPrice = p.suggested_price && view !== 'cost';
  const showCost = p.cost_update != null && (view === 'cost' || (view === 'all' && !p.suggested_price));
  const raise = showPrice && p.suggested_price > p.price_now;
  const gain = showPrice && p.suggested_profit != null && p.profit_unit != null ? p.suggested_profit - p.profit_unit : null;
  const c = p.cogs_pct_now ?? p.cogs_pct_actual;
  const cTone = p.flag === 'high' ? 'neg' : p.flag === 'low' ? 'pos' : '';
  const beTone = p.be_roas == null ? (p.profit_unit != null && p.profit_unit <= 0 ? 'neg' : '') : roasNow == null ? '' : roasNow >= p.be_roas ? 'pos' : 'neg';
  const apply = async (kind) => {
    const isPrice = kind === 'price';
    const lines = isPrice
      ? [`Price ${money(p.price_now, cur)} → ${money(p.suggested_price, cur)} on every variant.`,
        p.suggested_profit != null ? `Profit per sale ${money(p.profit_unit, cur)} → ${money(p.suggested_profit, cur)}` : '',
        p.suggested_be_roas != null ? `Break-even ROAS ${roas(p.be_roas)} → ${roas(p.suggested_be_roas)}` : '',
        'Compare-at keeps the same % off.']
      : [`Shopify cost ${money(p.unit_cost_now, cur) || '—'} → ${money(p.cost_update, cur)} (what the supplier charges now).`, 'New orders then show the right profit.'];
    if (!window.confirm(`${p.title}\n\n${lines.filter(Boolean).join('\n')}`)) return;
    setBusy(true); setErr('');
    try {
      await api('/api/pnl/desk/products/apply', { method: 'POST', body: { store, product_id: p.product_id, price: isPrice ? p.suggested_price : null, unit_cost: isPrice ? null : p.cost_update, reason: isPrice ? 'Price check' : 'Invoice cost' } });
      setDone(isPrice ? `Now ${money(p.suggested_price, cur)}` : `Cost ${money(p.cost_update, cur)}`);
      onApplied?.();
    } catch (e) { setErr(e.message); } finally { setBusy(false); }
  };
  return (
    <div className="cx-prod">
      <Thumb src={p.image} title={p.title} size={48} />
      <div className="cx-prod-name">
        <b title={p.title}>{p.title}</b>
        <small>{plural(p.units, 'sold', 'sold')}{p.status && p.status !== 'ACTIVE' ? ` · ${p.status.toLowerCase()}` : ''}</small>
      </div>
      <div className="cx-num" data-l="Price">{money(p.price_now, cur)}</div>
      <div className="cx-num" data-l="Cost">
        {p.unit_cost != null ? money(p.unit_cost, cur) : <span className="cx-dim">—</span>}
        {p.cost_update != null ? <small className="warn">Shopify says {money(p.unit_cost_now, cur) || 'none'}</small>
          : c != null ? <small className={cTone}>{pct(c)} of price</small> : null}
      </div>
      <div className="cx-num" data-l="Profit / sale">
        <span className={p.profit_unit != null && p.profit_unit <= 0 ? 'neg' : ''}>{p.profit_unit != null ? money(p.profit_unit, cur) : '—'}</span>
        {p.cost_source === 'shopify' ? <small className="cx-dim" title="No supplier invoice for this product yet">est.</small> : null}
      </div>
      <div className="cx-num" data-l="Break-even ROAS"><span className={beTone}>{p.be_roas != null ? roas(p.be_roas) : p.profit_unit != null && p.profit_unit <= 0 ? 'Loss' : '—'}</span></div>
      <div className="cx-prod-act">
        {done ? <span className="cx-done">{done}</span> : (
          <>
            {showPrice ? (
              <button type="button" className={`cx-btn${raise ? ' is-raise' : ''}`} disabled={busy} onClick={() => apply('price')}>
                {busy ? '…' : `${raise ? 'Raise' : 'Lower'} to ${money(p.suggested_price, cur)}`}
              </button>
            ) : null}
            {showPrice && gain != null ? <small className={gain > 0 ? 'pos' : 'cx-dim'}>{gain > 0 ? `+${money(gain, cur)}` : `−${money(Math.abs(gain), cur)}`} a sale</small> : null}
            {showCost ? <button type="button" className="cx-btn is-ghost" disabled={busy} onClick={() => apply('cost')}>{busy ? '…' : `Set cost ${money(p.cost_update, cur)}`}</button> : null}
          </>
        )}
        {err ? <small className="neg">{err}</small> : null}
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
  const load = useCallback(() => {
    setErr('');
    api(`/api/pnl/desk/products?store=${encodeURIComponent(store)}&month=${month}${days ? `&days=${days}` : ''}`).then(setR).catch((e) => setErr(e.message));
  }, [store, month, days]);
  useEffect(() => { load(); }, [load]);
  const st = r?.settings || {};
  const byUnits = (list) => [...list].sort((a, b) => b.units - a.units || String(a.title).localeCompare(String(b.title)));
  const lists = useMemo(() => {
    const active = (r?.products || []).filter((p) => !['DRAFT', 'ARCHIVED', 'DELETED'].includes(p.status));
    return { under: byUnits(r?.high || []), over: byUnits(r?.low || []), cost: byUnits(r?.cost_updates || []), all: byUnits(active) };
  }, [r]);
  const t = tab || (lists.under.length ? 'under' : lists.cost.length ? 'cost' : 'all');
  const rows = lists[t] || [];
  const list = all ? rows : rows.slice(0, PAGE);
  const roasNow = r?.roas_now ?? null;
  return (
    <section className="pv-card cx cx-card pv-prods">
      <header>
        <h3>Product prices</h3>
        <span>{roasNow != null ? <>ROAS now <b>{roas(roasNow)}</b> · </> : null}target cost {pct(st.price_target_pct)} of price</span>
      </header>
      {err ? <div className="pnl-err">{err}</div> : null}
      {!r ? <p className="cx-empty">Loading…</p> : !r.lines_ready ? <p className="cx-empty">Products appear after the next Refresh.</p> : (
        <>
          <div className="cx-bar">
            <Seg value={t} onChange={(v) => { setTab(v); setAll(false); }} label="Products" options={Object.keys(VIEWS).map((k) => [k, VIEWS[k].label, lists[k].length])} />
            <Seg value={String(days)} options={[['0', 'Month'], ['60', '60 days']]} onChange={(v) => setDays(Number(v))} label="Period" />
          </div>
          <p className="cx-hint">{VIEWS[t].hint(st)}</p>
          {rows.length ? (
            <div className="cx-prods">
              <div className="cx-prod cx-prod-head" aria-hidden="true">
                <span /><span>Product</span><span>Price</span><span>Cost</span><span>Profit / sale</span><span>Break-even ROAS</span><span />
              </div>
              {list.map((p) => <ProductItem key={p.product_id} p={p} cur={currency} store={store} view={t} roasNow={roasNow} onApplied={load} />)}
              {rows.length > PAGE ? <button type="button" className="cx-more" onClick={() => setAll(!all)}>{all ? 'Show less' : `Show all ${rows.length}`}</button> : null}
            </div>
          ) : <p className="cx-empty">{VIEWS[t].empty}</p>}
          <dl className="cx-legend">
            <div><dt>Profit / sale</dt><dd>Price minus payment fees and product cost, before ads. The most you can spend on ads to get one sale.</dd></div>
            <div><dt>Break-even ROAS</dt><dd>Below this, ads cost more than the product earns. {roasNow != null ? <><span className="pos">Green</span>: your ROAS now covers it. <span className="neg">Red</span>: it doesn&rsquo;t.</> : null}</dd></div>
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
