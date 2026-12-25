// P&L desk drawers: settings, invoices & COGS (match), fixed costs, variable costs, ad changes, import.
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { ChannelMark } from '../brand.jsx';
import { Seg } from '../Sheet.jsx';

const today = () => new Date().toISOString().slice(0, 10);
const CHANNEL_OPTS = [['google', 'Google'], ['shop', 'Shop'], ['meta', 'Meta'], ['email', 'Email']];
const FIXED_CATS = [['', '—'], ['platform', 'Platform'], ['apps', 'Apps'], ['software', 'Software'], ['wages', 'Wages'], ['services', 'Services'], ['banking', 'Banking'], ['other', 'Other']];
const money = (v, cur) => (v == null ? '' : `${Number(v) < 0 ? '−' : ''}${({ USD: '$', GBP: '£', CAD: '$', CNY: '¥', EUR: '€' })[cur] ?? ''}${Math.abs(Number(v)).toFixed(2)}`);

function useList(path, deps) {
  const [rows, setRows] = useState(null);
  const [err, setErr] = useState('');
  const load = () => api(path).then((r) => setRows(r)).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, deps); // eslint-disable-line react-hooks/exhaustive-deps
  return [rows, load, err, setErr];
}

function Row({ label, children, hint }) {
  return <label className="pnl-f"><span>{label}</span>{children}{hint ? <small>{hint}</small> : null}</label>;
}

// ── Settings ──────────────────────────────────────────────────────────────
export function SettingsPanel({ store, settings, currency, onSaved }) {
  const [s, setS] = useState(settings);
  const [msg, setMsg] = useState('');
  const [more, setMore] = useState(false);
  useEffect(() => setS(settings), [settings]);
  const set = (k) => (e) => setS({ ...s, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const pctIn = (k) => <input inputMode="decimal" value={s[k] == null ? '' : +(Number(s[k]) * 100).toFixed(3)} onChange={(e) => setS({ ...s, [k]: e.target.value === '' ? null : Number(e.target.value) / 100 })} />;
  const numIn = (k) => <input inputMode="decimal" value={s[k] ?? ''} onChange={set(k)} />;
  const sym = ({ USD: '$', GBP: '£' })[currency] || '';
  const save = async () => {
    setMsg('');
    try {
      await api('/api/pnl/desk/settings', { method: 'PUT', body: { store, settings: { ...s, targets: undefined } } });
      setMsg('Saved'); onSaved?.();
    } catch (e) { setMsg(e.message); }
  };
  const chans = s.channels || ['google'];
  const toggleChan = (c) => setS({ ...s, channels: chans.includes(c) ? chans.filter((x) => x !== c) : [...chans, c] });
  return (
    <div className="pnl-form">
      <h4>Channels <small>columns and overview for this store</small></h4>
      <div className="pnl-chips">
        {CHANNEL_OPTS.map(([id, label]) => (
          <label key={id} className={`pnl-chip${chans.includes(id) ? ' on' : ''}`}>
            <input type="checkbox" checked={chans.includes(id)} onChange={() => toggleChan(id)} />
            <ChannelMark id={id} size={13} />{label}
          </label>
        ))}
      </div>
      <h4>Product COGS check</h4>
      <div className="pnl-grid3">
        <Row label="Too high over %" hint="Raise price">{pctIn('cogs_high_pct')}</Row>
        <Row label="Low under %" hint="Room to lower">{pctIn('cogs_low_pct')}</Row>
        <Row label="Price at COGS %" hint="Blank = COGS target">{pctIn('price_target_pct')}</Row>
      </div>
      <h4>Shop campaigns <small>no API — cost per Shop order</small></h4>
      <div className="pnl-grid3">
        <Row label={`CAC ${sym}`} hint="0 = off">{numIn('shop_cac')}</Row>
        <Row label={`Small order CAC ${sym}`}>{numIn('shop_cac_small')}</Row>
        <Row label={`Small = under ${sym}`}>{numIn('shop_cac_small_under')}</Row>
      </div>
      <h4>Costs</h4>
      <div className="pnl-grid2">
        <Row label="COGS target %" hint="Orders with no invoice and no Shopify cost">{pctIn('cogs_target_pct')}</Row>
        <Row label="Media buyer fee %" hint="On Google spend">{pctIn('mb_fee_pct')}</Row>
        <Row label="Fee starts"><input type="date" value={s.mb_fee_from || ''} onChange={set('mb_fee_from')} /></Row>
        <Row label="PayPal fee %" hint={`+ ${sym}${s.paypal_fee_fixed ?? ''} per order`}>{pctIn('paypal_fee_pct')}</Row>
      </div>
      <h4>ROAS colours</h4>
      <div className="pnl-grid2">
        <Row label="Green from">{numIn('roas_good')}</Row>
        <Row label="Strong green from">{numIn('roas_great')}</Row>
      </div>
      <button type="button" className="pnl-link" onClick={() => setMore(!more)}>{more ? 'Fewer settings' : 'More settings'}</button>
      {more ? (
        <div className="pnl-grid2">
          <Row label="Ads FX">
            <select value={s.ads_fx_mode} onChange={set('ads_fx_mode')}><option value="daily">Daily (ECB)</option><option value="fixed">Fixed</option></select>
          </Row>
          <Row label="Fixed rate (CAD → store)">{numIn('ads_fx_fixed')}</Row>
          <Row label="Card FX fee %" hint="Bank fee on CAD Ads charges">{pctIn('ads_fx_fee_pct')}</Row>
          <Row label="Ads day">
            <select value={s.ads_day} onChange={set('ads_day')}><option value="shop">Shop timezone (hourly)</option><option value="ads">Ads account day</option></select>
          </Row>
          <Row label="PayPal fixed fee">{numIn('paypal_fee_fixed')}</Row>
          <Row label="Local currency fee %" hint="Estimate only — real Shopify fees include it">{pctIn('local_fx_fee_pct')}</Row>
          <Row label="COGS % applies to">
            <select value={s.cogs_on} onChange={set('cogs_on')}><option value="gross">Revenue + Shop</option><option value="net">After refunds</option></select>
          </Row>
          <Row label="Invoices start" hint="Top-ups stop counting from this day"><input type="date" value={s.invoice_start || ''} onChange={set('invoice_start')} /></Row>
          <Row label="Top-up pool">{<input value={s.topup_pool || ''} onChange={set('topup_pool')} />}</Row>
          <Row label="History fee %" hint="Imported sheet days">{pctIn('hist_fee_pct')}</Row>
          <Row label="History fee fixed / day">{numIn('hist_fee_fixed')}</Row>
          <label className="pnl-check"><input type="checkbox" checked={s.profit_minus_refunds !== false} onChange={set('profit_minus_refunds')} />Profit subtracts refunds</label>
        </div>
      ) : null}
      <div className="pnl-actions"><button type="button" className="pnl-btn pnl-primary" onClick={save}>Save</button><span className="pnl-meta">{msg}</span></div>
    </div>
  );
}

// ── Invoices & COGS ───────────────────────────────────────────────────────
// Orders = what customers bought (Shopify). Invoices = what the supplier charged
// per order. Each invoice line is matched to its order; that order's COGS becomes
// the invoice amount, and its products get a real cost per unit.
const STATE = {
  invoiced: ['Invoiced', 'pos'], missing: ['No invoice', 'neg'], waiting: ['Not shipped', ''], refunded: ['Refunded', ''],
  cancelled: ['Cancelled', ''], cancelled_shipped: ['Cancelled · shipped', 'neg'],
};
const pctS = (v, dp = 1) => (v == null ? '' : `${(Number(v) * 100).toFixed(dp)}%`);
const itemsText = (items = []) => items.map((i) => `${i.qty > 1 ? `${i.qty}× ` : ''}${i.title}${i.variant ? ` · ${i.variant}` : ''}`).join(', ');

export function StatusPill({ status }) {
  if (!status || status === 'ACTIVE') return null;
  return <small className={`pnl-pill ${status === 'DELETED' ? 'neg' : ''}`}>{status === 'DRAFT' ? 'Draft' : status === 'ARCHIVED' ? 'Archived' : status === 'DELETED' ? 'Deleted' : status.toLowerCase()}</small>;
}

function CheckSection({ tone, title, count, amount, currency, why, open, onToggle, action, children }) {
  return (
    <section className={`ic-sec ${count ? tone : 'ok'}`}>
      <button type="button" className="ic-head" onClick={count ? onToggle : undefined} aria-expanded={open} disabled={!count}>
        <i />
        <span className="ic-title"><b>{title}</b><small>{count ? why : 'All clear'}</small></span>
        {count ? <span className="ic-num"><b>{count}</b>{amount != null ? <small>{money(amount, currency)}</small> : null}</span> : null}
      </button>
      {count && action ? <div className="ic-act">{action}</div> : null}
      {count && open ? <div className="ic-list">{children}</div> : null}
    </section>
  );
}

/** Invoice check: three questions about the supplier's bills, each with one action. */
export function MatchView({ store, currency, month, onChanged }) {
  const [m, setM] = useState(null);
  const [p, setP] = useState(null);
  const [err, setErr] = useState('');
  const [open, setOpen] = useState('');
  const [busy, setBusy] = useState('');
  const load = () => {
    api(`/api/pnl/desk/match?store=${encodeURIComponent(store)}&month=${month}`).then(setM).catch((e) => setErr(e.message));
    api(`/api/pnl/desk/products?store=${encodeURIComponent(store)}&month=${month}&days=60`).then(setP).catch(() => setP(null));
  };
  useEffect(load, [store, month]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!m) return err ? <div className="pnl-err">{err}</div> : <div className="pnl-meta">Loading…</div>;
  const missing = m.orders.filter((o) => o.state === 'missing');
  const mistakes = [
    ...m.unmatched.map((l) => ({ key: `l${l.id}`, name: l.order_name, what: l.product || 'No such order in Shopify', ref: l.ref, amount: l.amount })),
    ...m.orders.filter((o) => o.state === 'cancelled_shipped').map((o) => ({ key: o.order_id, name: o.name, what: `Cancelled · ${itemsText(o.items) || ''}`, ref: '', amount: o.invoice })),
  ];
  const updates = p?.cost_updates || [];
  const shipped = m.orders.filter((o) => ['invoiced', 'missing'].includes(o.state)).length;
  const cover = shipped ? m.summary.invoiced / shipped : null;
  const sum = (list, k) => list.reduce((a, x) => a + (Number(x[k]) || 0), 0);
  const tog = (k) => setOpen(open === k ? '' : k);
  const setCost = async (list) => {
    const msg = list.length === 1
      ? `${list[0].title}\n\nShopify unit cost ${money(list[0].unit_cost_now, currency) || '—'} → ${money(list[0].cost_update, currency)} (what the supplier now charges).`
      : `Set the Shopify unit cost of ${list.length} products to what the supplier now charges?\n\n${list.slice(0, 12).map((x) => `${x.title}: ${money(x.unit_cost_now, currency) || '—'} → ${money(x.cost_update, currency)}`).join('\n')}`;
    if (!window.confirm(msg)) return;
    setErr('');
    for (const x of list) {
      setBusy(x.product_id);
      try { await api('/api/pnl/desk/products/apply', { method: 'POST', body: { store, product_id: x.product_id, unit_cost: x.cost_update, reason: 'Invoice cost' } }); }
      catch (e) { setErr(`${x.title}: ${e.message}`); break; }
    }
    setBusy(''); load(); onChanged?.();
  };
  return (
    <div className="ic">
      <div className="ic-cover">
        <b>{cover == null ? '—' : `${Math.round(cover * 100)}%`}</b>
        <span>of shipped orders this month have a supplier bill. Billed orders use the bill as their real product cost.</span>
      </div>

      <CheckSection tone="warn" title="Shipped, not billed yet" count={missing.length} amount={sum(missing, 'shopify_cost')} currency={currency}
        why="Profit uses Shopify's cost for now. Drop the bill when it comes." open={open === 'missing'} onToggle={() => tog('missing')}>
        {missing.slice(0, 100).map((o) => (
          <div key={o.order_id} className="ic-row"><b>{o.name}</b><span title={itemsText(o.items)}>{itemsText(o.items) || '—'}</span><em>{money(o.shopify_cost, currency) || '—'}</em></div>
        ))}
      </CheckSection>

      <CheckSection tone="neg" title="Billed by mistake?" count={mistakes.length} amount={sum(mistakes, 'amount')} currency={currency}
        why="Bills for orders that don't exist or were cancelled. Ask the supplier for this back." open={open === 'mistakes'} onToggle={() => tog('mistakes')}>
        {mistakes.map((x) => (
          <div key={x.key} className="ic-row"><b>{x.name}</b><span title={x.what}>{x.what}{x.ref ? ` · ${x.ref}` : ''}</span><em>{money(x.amount, currency)}</em></div>
        ))}
      </CheckSection>

      <CheckSection tone="warn" title="Supplier cost changed" count={updates.length} currency={currency}
        why="The bills don't match Shopify's cost. Update it so profit and prices stay right." open={open === 'cost'} onToggle={() => tog('cost')}
        action={updates.length > 1 ? <button type="button" className="pnl-btn pnl-sm" disabled={Boolean(busy)} onClick={() => setCost(updates)}>Update all</button> : null}>
        {updates.map((x) => (
          <div key={x.product_id} className="ic-row">
            <span title={x.title}>{x.title}</span>
            <em className="ic-dim">{money(x.unit_cost_now, currency) || '—'} → <b>{money(x.cost_update, currency)}</b></em>
            <button type="button" className="pnl-btn pnl-sm" disabled={Boolean(busy)} onClick={() => setCost([x])}>{busy === x.product_id ? '…' : 'Update'}</button>
          </div>
        ))}
      </CheckSection>
      {err ? <div className="pnl-err">{err}</div> : null}
    </div>
  );
}

export function CogsPanel({ store, currency, month, review, onFiles, onChanged, tab: tabIn = 'match', openInvoice = null }) {
  const [tab, setTab] = useState(review ? 'paste' : tabIn);
  useEffect(() => { if (review) setTab('paste'); }, [review]);
  useEffect(() => { if (!review) setTab(tabIn); }, [tabIn]); // eslint-disable-line react-hooks/exhaustive-deps
  const [stamp, setStamp] = useState(0);
  const fileRef = useRef(null);
  const changed = () => { setStamp((n) => n + 1); onChanged?.(); };
  return (
    <div className="pnl-form">
      <button type="button" className="pnl-dropzone" onClick={() => fileRef.current?.click()}>
        <b>Drop supplier invoice PDFs</b>
        <span>or anywhere on the P&L page · many at once · duplicates are skipped</span>
        <input ref={fileRef} type="file" accept="application/pdf" multiple hidden onChange={(e) => { if (e.target.files?.length) onFiles(e.target.files).then(changed); e.target.value = ''; }} />
      </button>
      <Seg value={tab} onChange={setTab} label="View" options={[['match', 'Check'], ['invoices', 'Invoices'], ['paste', 'Paste'], ['topups', 'Top-ups']]} />
      {tab === 'match' ? <MatchView key={`m${stamp}`} store={store} currency={currency} month={month} onChanged={changed} /> : null}
      {tab === 'invoices' ? <InvoiceList key={`i${stamp}`} store={store} currency={currency} onChanged={changed} openId={openInvoice} /> : null}
      {tab === 'paste' ? <PasteCosts store={store} currency={currency} review={review} onChanged={changed} /> : null}
      {tab === 'topups' ? <TopUps store={store} month={month} onChanged={changed} /> : null}
    </div>
  );
}

function InvoiceList({ store, currency, onChanged, openId = null }) {
  const [inv, loadInv, err] = useList(`/api/pnl/desk/invoices?store=${store}`, [store]);
  const [open, setOpen] = useState(openId);
  useEffect(() => { if (openId) setOpen(openId); }, [openId]);
  const del = async (id) => { if (!window.confirm('Delete this invoice? Its orders go back to the Shopify cost.')) return; await api(`/api/pnl/desk/invoices/${id}?store=${store}`, { method: 'DELETE' }); setOpen(null); loadInv(); onChanged?.(); };
  const view = (id) => setOpen(open === id ? null : id);
  const list = inv?.invoices || [];
  return (
    <div className="pnl-list">
      {list.map((i) => (
        <div key={i.id} className="pnl-li-wrap">
          <div className="pnl-li">
            <button type="button" className="pnl-link" onClick={() => view(i.id)}>{i.ref || `Invoice ${i.id}`}</button>
            <span className="pnl-meta">{i.supplier}</span>
            <span>{i.invoice_date || i.period_from}</span>
            <span>{i.line_count} orders{i.unmatched ? <em className="pnl-warn"> · {i.unmatched} no order</em> : null}</span>
            <span className="pnl-li-r">{money(i.total, i.currency)}</span>
            <button type="button" className="pnl-x" aria-label="Delete invoice" onClick={() => del(i.id)}>×</button>
          </div>
          {open === i.id ? <InvoiceOverview id={i.id} store={store} currency={currency} onChanged={onChanged} /> : null}
        </div>
      ))}
      {inv && !list.length ? <div className="pnl-meta">No invoices yet.</div> : null}
      {err ? <div className="pnl-err">{err}</div> : null}
    </div>
  );
}

// ── Invoice overview (R114) ───────────────────────────────────────────────
// One bill next to its Shopify orders: what the P&L estimated vs what the
// supplier really charged, profit before ads, and a price verdict per product.
const VERDICT = { raise: ['Raise price', 'neg'], room: ['Room to lower', 'pos'], ok: ['OK', ''], '': ['—', ''] };
const EST_SRC = { shopify: 'Shopify cost', est: 'target %', none: '—' };

export function InvoiceOverview({ id, store, currency, onChanged }) {
  const [ov, setOv] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  const [showOrders, setShowOrders] = useState(false);
  const load = () => api(`/api/pnl/desk/invoices/${id}/overview`).then(setOv).catch((e) => setErr(e.message));
  useEffect(() => { setOv(null); load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!ov) return err ? <div className="pnl-err">{err}</div> : <div className="pnl-meta">Loading…</div>;
  const cur = ov.currency || currency;
  const s = ov.summary;
  const apply = async (p, body, label) => {
    if (!window.confirm(`${p.title}\n\n${label}`)) return;
    setBusy(p.product_id); setErr('');
    try { await api('/api/pnl/desk/products/apply', { method: 'POST', body: { store, product_id: p.product_id, reason: `Invoice ${ov.invoice.ref || ov.invoice.id}`, ...body } }); await load(); onChanged?.(); }
    catch (e) { setErr(`${p.title}: ${e.message}`); }
    finally { setBusy(''); }
  };
  const diffCls = s.diff > 0.5 ? 'neg' : s.diff < -0.5 ? 'pos' : '';
  const beCls = s.be_roas != null && s.roas_now != null ? (s.roas_now >= s.be_roas ? 'pos' : 'neg') : '';
  return (
    <div className="inv-ov">
      {s.verdict ? <p className="inv-ov-say">{s.verdict}</p> : null}
      <div className="inv-ov-tiles">
        <div><span>Shopify orders</span><b>{money(s.revenue, cur)}</b><small>{s.orders} orders · {money(s.avg_order, cur)} avg{s.cancelled ? ` · ${s.cancelled} cancelled` : ''}</small></div>
        <div><span>True cost (bill)</span><b>{money(s.true_cost, cur)}</b><small>est {money(s.est_cost, cur)} · <em className={diffCls}>{s.diff > 0 ? '+' : ''}{money(s.diff, cur)}{s.diff_pct != null ? ` (${s.diff > 0 ? '+' : ''}${pctS(s.diff_pct, 0)})` : ''}</em></small></div>
        <div><span>COGS % of revenue</span><b className={s.cogs_pct_true > s.cogs_target + 0.02 ? 'neg' : ''}>{pctS(s.cogs_pct_true)}</b><small>est {pctS(s.cogs_pct_est)} · target {pctS(s.cogs_target, 0)}</small></div>
        <div><span>Profit before ads</span><b className={s.profit_before_ads < 0 ? 'neg' : ''}>{money(s.profit_before_ads, cur)}</b><small>{money(s.profit_per_order, cur)} / order · fees {money(s.fees, cur)}{s.refunds ? ` · refunds ${money(s.refunds, cur)}` : ''}</small></div>
        <div><span>Break-even ROAS</span><b className={beCls}>{s.be_roas ?? '—'}</b><small>{s.roas_now != null ? `ROAS now ${s.roas_now}` : 'ROAS now —'}</small></div>
      </div>
      {s.cost_split ? <div className="pnl-stats"><span>Bill split: product <b>{pctS(s.cost_split.product, 0)}</b></span><span>ship + fee <b>{pctS(s.cost_split.ship, 0)}</b></span><span>duty <b>{pctS(s.cost_split.duty, 0)}</b></span>{s.est_from_target ? <span>{s.est_from_target} estimated from target % (no Shopify cost)</span> : null}</div> : null}

      {ov.products.length ? (
        <div className="inv-ov-scroll"><table className="pnl-t pnl-t-in inv-ov-prod">
          <thead><tr>
            <th title="Products on this bill (cancelled orders left out)">Product</th>
            <th title="Units on this bill">Units</th>
            <th title="Price on Shopify now (before discounts)">Price</th>
            <th title="Cost per unit the P&L estimated before the bill">Est.</th>
            <th title="Cost per unit from the bill (landed: product, shipping, duty)">True</th>
            <th title="True cost ÷ what a sale brings in at today's price">COGS</th>
            <th title="Google ROAS this product needs to break even (fees, refunds, media buyer)">BE ROAS</th>
            <th title="Code-only: raise over the high %, room under the low %">Price check</th>
          </tr></thead>
          <tbody>
            {ov.products.map((p) => {
              const [label, tone] = VERDICT[p.verdict] || VERDICT[''];
              return (
                <tr key={p.product_id || p.title} className={p.verdict === 'raise' ? 'is-flag' : ''}>
                  <td className="pnl-t-name" title={p.title}>{p.title}<StatusPill status={p.status} /></td>
                  <td>{p.units}</td>
                  <td>{money(p.price_now, cur)}</td>
                  <td className="pnl-dim">{money(p.est_unit, cur)}</td>
                  <td className={p.cost_update && p.true_unit > (p.shopify_cost_now || 0) ? 'neg' : ''}>{money(p.true_unit, cur)}</td>
                  <td className={tone}>{pctS(p.cogs_pct_now)}</td>
                  <td>{p.be_roas ?? '—'}</td>
                  <td>
                    <div className="pnl-t-act">
                      <span className={`pnl-state ${tone}`}>{label}</span>
                      {p.suggested_price && p.product_id ? <button type="button" className="pnl-btn pnl-sm" disabled={Boolean(busy)} title={`COGS ${pctS(p.suggested_pct)} at the new price`}
                        onClick={() => apply(p, { price: p.suggested_price }, `Price ${money(p.price_now, cur)} → ${money(p.suggested_price, cur)} on every variant (compare-at kept, ≤ 50% off). COGS ${pctS(p.cogs_pct_now)} → ${pctS(p.suggested_pct)}.`)}>
                        {busy === p.product_id ? '…' : `→ ${money(p.suggested_price, cur)}`}</button> : null}
                      {p.cost_update && p.product_id ? <button type="button" className="pnl-btn pnl-sm" disabled={Boolean(busy)} title="Set Shopify's unit cost to the billed cost, so new orders estimate right"
                        onClick={() => apply(p, { unit_cost: p.cost_update }, `Shopify unit cost ${money(p.shopify_cost_now, cur) || '—'} → ${money(p.cost_update, cur)} (billed cost), so new orders estimate COGS right.`)}>
                        {`Cost ${money(p.cost_update, cur)}`}</button> : null}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table></div>
      ) : null}

      <button type="button" className="pnl-link" onClick={() => setShowOrders(!showOrders)}>{showOrders ? 'Hide' : 'Show'} {ov.orders.length} orders</button>
      {showOrders ? (
        <div className="inv-ov-scroll"><table className="pnl-t pnl-t-in">
          <thead><tr>
            <th>Order</th><th>Products</th><th title="Revenue after discounts (0 if cancelled)">Sold</th>
            <th title="What the P&L used before the bill">Est.</th><th title="Billed cost">True</th>
            <th title="Shopify fees">Fees</th><th title="Sold − refunds − fees − true cost">Profit</th><th>COGS</th>
          </tr></thead>
          <tbody>
            {ov.orders.map((o) => (
              <tr key={o.order} className={o.profit < 0 || o.other_invoices ? 'is-flag' : ''}>
                <td><b>{o.order}</b>{o.status !== 'paid' ? <small className="pnl-pill">{o.status.replace('_', ' ')}</small> : null}{o.other_invoices ? <small className="pnl-pill neg" title={`Also ${money(o.other_invoices, cur)} on another invoice`}>2 bills</small> : null}</td>
                <td className="pnl-t-name" title={itemsText(o.items)}>{itemsText(o.items) || '—'}</td>
                <td>{money(o.revenue, cur)}</td>
                <td className="pnl-dim" title={EST_SRC[o.est_source] || ''}>{money(o.est_cost, cur)}</td>
                <td className={o.diff > 0.5 ? 'neg' : ''}>{money(o.true_cost, cur)}</td>
                <td className="pnl-dim">{money(o.fees, cur)}</td>
                <td className={o.profit < 0 ? 'neg' : ''}>{money(o.profit, cur)}</td>
                <td>{pctS(o.cogs_pct)}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      ) : null}
      {ov.unmatched.length ? <p className="pnl-meta pnl-warn">No Shopify order for {ov.unmatched.length} line{ov.unmatched.length === 1 ? '' : 's'} ({money(s.unmatched_cost, cur)}): {ov.unmatched.slice(0, 8).map((u) => u.order).join(', ')}{ov.unmatched.length > 8 ? '…' : ''}</p> : null}
      {err ? <div className="pnl-err">{err}</div> : null}
    </div>
  );
}

function PasteCosts({ store, currency, review, onChanged }) {
  const [text, setText] = useState(review?.text || '');
  const [parsed, setParsed] = useState(null);
  const [err, setErr] = useState('');
  const [meta, setMeta] = useState({ ref: '', supplier: 'BuckyDrop', currency: 'USD', invoice_date: today(), fx_to_store: '' });
  useEffect(() => { if (review?.text) setText(review.text); }, [review]);
  const parse = async () => {
    setErr('');
    try {
      const r = await api('/api/pnl/desk/invoices/parse', { method: 'POST', body: { store, text } });
      setParsed(r);
      if (r.currency) setMeta((m) => ({ ...m, currency: r.currency }));
    } catch (e) { setErr(e.message); }
  };
  const save = async () => {
    setErr('');
    try {
      await api('/api/pnl/desk/invoices', { method: 'POST', body: { store, ...meta, ref: meta.ref || `${meta.supplier || 'costs'} ${today()} ${Date.now() % 100000}`, lines: parsed.lines } });
      setParsed(null); setText(''); onChanged?.();
    } catch (e) { setErr(e.message); }
  };
  return (
    <>
      <p className="pnl-meta">One order cost per line, e.g. BuckyDrop history. Order number, then the amount.</p>
      <textarea rows={5} placeholder={'#AH1301  12.40\n#AH1302  18.75'} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="pnl-actions"><button type="button" className="pnl-btn" onClick={parse} disabled={!text.trim()}>Read</button></div>
      {parsed ? (
        <>
          <div className="pnl-meta">{parsed.lines.length} orders · {money(parsed.sum, meta.currency)}{parsed.skipped ? ` · ${parsed.skipped} lines skipped` : ''}</div>
          <div className="pnl-grid3">
            <Row label="Supplier"><input value={meta.supplier} onChange={(e) => setMeta({ ...meta, supplier: e.target.value })} /></Row>
            <Row label="Currency"><input value={meta.currency} onChange={(e) => setMeta({ ...meta, currency: e.target.value.toUpperCase() })} /></Row>
            <Row label={`Rate → ${currency}`} hint="Blank = latest"><input inputMode="decimal" value={meta.fx_to_store} onChange={(e) => setMeta({ ...meta, fx_to_store: e.target.value })} disabled={meta.currency === currency} /></Row>
          </div>
          <div className="pnl-actions"><button type="button" className="pnl-btn pnl-primary" onClick={save} disabled={!parsed.lines.length}>Save {parsed.lines.length} order costs</button></div>
        </>
      ) : null}
      {err ? <div className="pnl-err">{err}</div> : null}
    </>
  );
}

function TopUps({ store, month, onChanged }) {
  const [tops, loadTops, err, setErr] = useList(`/api/pnl/desk/topups?store=${store}`, [store]);
  const [top, setTop] = useState({ date: today(), amount: '', currency: 'USD', shared: false });
  const changed = () => { loadTops(); onChanged?.(); };
  const addTop = async () => {
    setErr('');
    try { await api('/api/pnl/desk/topups', { method: 'POST', body: { store, ...top } }); setTop({ ...top, amount: '' }); changed(); }
    catch (e) { setErr(e.message); }
  };
  const monthTops = (tops?.topups || []).filter((t) => t.date.startsWith(month));
  return (
    <>
      <p className="pnl-meta">Old BuckyDrop prepay. Only used for days before invoices start (Settings).</p>
      <div className="pnl-list">
        {monthTops.map((t) => (
          <div key={t.id} className="pnl-li">
            <span>{t.date}</span><span>{money(t.amount, t.currency)}</span>
            <label className="pnl-check"><input type="checkbox" checked={Boolean(t.shared)} onChange={async (e) => { await api(`/api/pnl/desk/topups/${t.id}/shared`, { method: 'POST', body: { shared: e.target.checked } }); changed(); }} />shared</label>
            <button type="button" className="pnl-x" aria-label="Delete top-up" onClick={async () => { await api(`/api/pnl/desk/topups/${t.id}`, { method: 'DELETE' }); changed(); }}>×</button>
          </div>
        ))}
        {tops && !monthTops.length ? <div className="pnl-meta">None in {month}.</div> : null}
      </div>
      <div className="pnl-inline">
        <input type="date" value={top.date} onChange={(e) => setTop({ ...top, date: e.target.value })} />
        <input inputMode="decimal" placeholder="Amount" value={top.amount} onChange={(e) => setTop({ ...top, amount: e.target.value })} />
        <input value={top.currency} onChange={(e) => setTop({ ...top, currency: e.target.value.toUpperCase() })} style={{ width: 56 }} />
        <label className="pnl-check"><input type="checkbox" checked={top.shared} onChange={(e) => setTop({ ...top, shared: e.target.checked })} />shared</label>
        <button type="button" className="pnl-btn" onClick={addTop} disabled={!top.amount}>Add</button>
      </div>
      {err ? <div className="pnl-err">{err}</div> : null}
    </>
  );
}

// ── Fixed costs ───────────────────────────────────────────────────────────
const FIXED_IDEAS = ['Shopify plan', 'Apps', 'Software', 'API / AI', 'Domain & email', 'Bank fee'];
const CAT_LABEL = Object.fromEntries(FIXED_CATS.map(([v, l]) => [v, v ? l : 'Uncategorised']));
export function FixedPanel({ store, currency, month, onChanged, converted = [] }) {
  const [rows, load, err, setErr] = useList(`/api/pnl/desk/fixed?store=${store}`, [store]);
  const blank = { name: '', amount: '', currency: currency || 'USD', cadence: 'month', start_month: month, end_month: '', category: '' };
  const [f, setF] = useState(blank);
  const [showOld, setShowOld] = useState(false);
  useEffect(() => setF((x) => ({ ...x, currency: currency || x.currency })), [currency]);
  const save = async (body = f) => {
    setErr('');
    try { await api('/api/pnl/desk/fixed', { method: 'POST', body: { store, ...body } }); if (body === f) setF(blank); load(); onChanged?.(); }
    catch (e) { setErr(e.message); }
  };
  const del = async (c) => { if (!window.confirm(`Delete ${c.name}? To stop it from a month on, set “Until” instead.`)) return; await api(`/api/pnl/desk/fixed/${c.id}`, { method: 'DELETE' }); load(); onChanged?.(); };
  const costs = rows?.costs || [];
  const monthly = (c) => (c.cadence === 'year' ? c.amount / 12 : c.amount);
  const isOn = (c) => (!c.start_month || c.start_month <= month) && (!c.end_month || c.end_month >= month);
  const active = costs.filter(isOn);
  const old = costs.filter((c) => !isOn(c));
  // Monthly in store currency (ECB month rate) from the month payload; same-currency fallback.
  const conv = new Map(converted.map((c) => [c.id, c.monthly]));
  const inStore = (c) => (conv.has(c.id) ? conv.get(c.id) : c.currency === currency ? monthly(c) : 0);
  const groups = [...new Set(active.map((c) => c.category || ''))].map((k) => {
    const items = active.filter((c) => (c.category || '') === k).sort((a, b) => inStore(b) - inStore(a));
    return { k, items, sum: items.reduce((t, c) => t + inStore(c), 0) };
  }).sort((a, b) => b.sum - a.sum);
  const total = groups.reduce((t, g) => t + g.sum, 0);
  const item = (c) => (
    <div key={c.id} className={`pnl-li${isOn(c) ? '' : ' pnl-dim'}`}>
      <span className="pnl-li-name" title={c.note || undefined}>{c.name}{c.source !== 'desk' && c.source ? <small className="pnl-tag">{c.source === 'grok' ? 'QB' : c.source}</small> : null}</span>
      <select className="pnl-sel-sm" value={c.category || ''} aria-label="Category" onChange={(e) => save({ ...c, category: e.target.value })}>{FIXED_CATS.map(([v, l]) => <option key={v} value={v}>{v ? l : 'Type…'}</option>)}</select>
      <span className="pnl-meta">{c.start_month ? `${c.start_month}` : ''}{c.end_month ? ` → ${c.end_month}` : ''}</span>
      <span className="pnl-li-r"><span>{money(c.amount, c.currency)}<small className="pnl-meta">/{c.cadence === 'year' ? 'yr' : 'mo'}{c.currency !== currency ? ` ${c.currency}` : ''}</small></span>{isOn(c) && (c.currency !== currency || c.cadence === 'year') && conv.has(c.id) ? <small className="pnl-meta pnl-conv">≈ {money(conv.get(c.id), currency)}/mo</small> : null}</span>
      <button type="button" className="pnl-x" aria-label={`Delete ${c.name}`} onClick={() => del(c)}>×</button>
    </div>
  );
  return (
    <div className="pnl-form">
      <p className="pnl-meta">Costs that don&rsquo;t move with orders. Spread over each day of the month. Amounts in their own currency; the P&L converts at the ECB month rate.</p>
      {total ? <div className="pnl-stats"><span><b>{money(total, currency)}</b>/mo in {month}</span><span>{active.length} costs</span></div> : null}
      {groups.map((g) => (
        <div key={g.k} className="pnl-list pnl-list-fixed">
          <div className="pnl-li pnl-li-total"><span className="pnl-li-name">{CAT_LABEL[g.k] || g.k}<small className="pnl-meta"> · {g.items.length}</small></span><span className="pnl-li-r">{money(g.sum, currency)}<small className="pnl-meta">/mo</small></span></div>
          {g.items.map(item)}
        </div>
      ))}
      {rows && !costs.length ? <div className="pnl-meta">Nothing yet.</div> : null}
      {old.length ? <button type="button" className="pnl-link" onClick={() => setShowOld(!showOld)}>{showOld ? 'Hide' : 'Show'} {old.length} not in {month}</button> : null}
      {showOld ? <div className="pnl-list pnl-list-fixed">{old.map(item)}</div> : null}
      <h4>Add</h4>
      <div className="pnl-grid3">
        <Row label="Name"><input list="pnl-fixed-ideas" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Shopify plan" /></Row>
        <Row label="Amount"><input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Row>
        <Row label="Per"><select value={f.cadence} onChange={(e) => setF({ ...f, cadence: e.target.value })}><option value="month">Month</option><option value="year">Year</option></select></Row>
        <Row label="Currency"><select value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })}>{[...new Set([currency, 'USD', 'CAD', 'GBP'].filter(Boolean))].map((x) => <option key={x}>{x}</option>)}</select></Row>
        <Row label="Type"><select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{FIXED_CATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Row>
        <Row label="From"><input type="month" value={f.start_month} onChange={(e) => setF({ ...f, start_month: e.target.value })} /></Row>
        <Row label="Until" hint="Blank = ongoing"><input type="month" value={f.end_month} onChange={(e) => setF({ ...f, end_month: e.target.value })} /></Row>
      </div>
      <datalist id="pnl-fixed-ideas">{FIXED_IDEAS.map((x) => <option key={x} value={x} />)}</datalist>
      <div className="pnl-actions"><button type="button" className="pnl-btn pnl-primary" onClick={() => save()} disabled={!f.name || f.amount === ''}>Add</button></div>
      {err ? <div className="pnl-err">{err}</div> : null}
    </div>
  );
}

// ── Variable costs ────────────────────────────────────────────────────────
const VAR_KIND = [['once', 'One-off bill'], ['per_order', 'Per order'], ['per_refund', 'Per refund'], ['pct', '% of revenue']];
const VAR_CATS = [['', '—'], ['chargebacks', 'Chargebacks'], ['apps', 'Apps'], ['ai', 'AI'], ['phone', 'Phone'], ['shipping', 'Shipping'], ['samples', 'Samples'], ['contractors', 'Contractors'], ['other', 'Other']];
const VAR_PRESETS = [
  { label: 'chargeback.io auto-refund', name: 'chargeback.io auto-refund', kind: 'once', amount: 15, currency: 'USD', category: 'chargebacks' },
  { label: 'chargeback.io bill', name: 'chargeback.io', kind: 'once', amount: '', currency: 'USD', category: 'chargebacks' },
  { label: 'Kie credits', name: 'Kie credits', kind: 'once', amount: 50, currency: 'USD', category: 'ai' },
  { label: 'Phone top-up', name: 'Zadarma top-up', kind: 'once', amount: '', currency: 'USD', category: 'phone' },
];
const kindLabel = (k) => VAR_KIND.find(([v]) => v === k)?.[1] || k;
export function VariablePanel({ store, currency, month, onChanged }) {
  const [rows, load, err, setErr] = useList(`/api/pnl/desk/variable?store=${store}`, [store]);
  const blank = { name: '', kind: 'once', amount: '', qty: 1, currency: currency || 'USD', date: today().startsWith(month) ? today() : `${month}-01`, start_month: month, end_month: '', category: '' };
  const [f, setF] = useState(blank);
  const [all, setAll] = useState(false);
  useEffect(() => setF((x) => ({ ...x, currency: currency || x.currency })), [currency]);
  const save = async () => {
    setErr('');
    const body = { store, ...f, amount: f.kind === 'pct' ? Number(f.amount) / 100 : f.amount };
    try { await api('/api/pnl/desk/variable', { method: 'POST', body }); setF(blank); load(); onChanged?.(); }
    catch (e) { setErr(e.message); }
  };
  const del = async (id) => { await api(`/api/pnl/desk/variable/${id}?store=${store}`, { method: 'DELETE' }); load(); onChanged?.(); };
  const costs = rows?.costs || [];
  const shown = all ? costs : costs.filter((c) => (c.kind === 'once' ? c.date.startsWith(month) : (!c.start_month || c.start_month <= month) && (!c.end_month || c.end_month >= month)));
  const once = f.kind === 'once';
  return (
    <div className="pnl-form">
      <p className="pnl-meta">Costs that come with orders but are not ads, COGS or payment fees. They come off profit on their day. The Shopify chargeback fee is already in Fees.</p>
      <div className="pnl-list">
        {shown.map((c) => (
          <div key={c.id} className="pnl-li">
            <span className="pnl-li-name" title={c.note || undefined}>{c.name}{c.category ? <small className="pnl-meta"> · {c.category}</small> : null}</span>
            <span className="pnl-meta">{c.kind === 'once' ? c.date : `${kindLabel(c.kind)}${c.start_month ? ` · ${c.start_month}` : ''}${c.end_month ? ` → ${c.end_month}` : ''}`}</span>
            <span className="pnl-li-r">{c.kind === 'pct' ? `${+(c.amount * 100).toFixed(2)}%` : <>{c.qty > 1 ? `${+c.qty} × ` : ''}{money(c.amount, c.currency)}</>}</span>
            <button type="button" className="pnl-x" aria-label={`Delete ${c.name}`} onClick={() => del(c.id)}>×</button>
          </div>
        ))}
        {rows && !shown.length ? <div className="pnl-meta">None in {month}.</div> : null}
      </div>
      {costs.length > shown.length || all ? <button type="button" className="pnl-link" onClick={() => setAll(!all)}>{all ? `Only ${month}` : `All ${costs.length}`}</button> : null}
      <h4>Add</h4>
      <div className="pnl-chips">{VAR_PRESETS.map((p) => <button key={p.label} type="button" className="pnl-chip" onClick={() => setF({ ...blank, ...p })}>{p.label}</button>)}</div>
      <div className="pnl-grid3">
        <Row label="Name"><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="chargeback.io auto-refund" /></Row>
        <Row label="How"><select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{VAR_KIND.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Row>
        <Row label={f.kind === 'pct' ? 'Percent' : 'Amount'} hint={f.kind === 'per_order' ? 'each order' : f.kind === 'per_refund' ? 'each refund' : f.kind === 'pct' ? 'of revenue + Shop' : null}><input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Row>
        {once ? <Row label="Times" hint="e.g. 3 auto-refunds"><input inputMode="numeric" value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} /></Row> : null}
        {once ? <Row label="Date"><input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Row> : null}
        {!once ? <Row label="From"><input type="month" value={f.start_month} onChange={(e) => setF({ ...f, start_month: e.target.value })} /></Row> : null}
        {!once ? <Row label="Until" hint="Blank = ongoing"><input type="month" value={f.end_month} onChange={(e) => setF({ ...f, end_month: e.target.value })} /></Row> : null}
        {f.kind !== 'pct' ? <Row label="Currency"><select value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })}>{[...new Set([currency, 'USD', 'CAD', 'GBP'].filter(Boolean))].map((x) => <option key={x}>{x}</option>)}</select></Row> : null}
        <Row label="Type"><select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{VAR_CATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Row>
      </div>
      <div className="pnl-actions"><button type="button" className="pnl-btn pnl-primary" onClick={save} disabled={!f.name || f.amount === ''}>Add</button></div>
      {err ? <div className="pnl-err">{err}</div> : null}
    </div>
  );
}

// ── Ad changes ────────────────────────────────────────────────────────────
const KINDS = [['budget', 'Budget'], ['troas', 'tROAS'], ['bid', 'Bid'], ['pause', 'Pause'], ['enable', 'Enable'], ['creative', 'Creative'], ['note', 'Note']];
export function ChangesPanel({ store, month, date, adsCurrency, onChanged }) {
  const [rows, load, err, setErr] = useList(`/api/pnl/desk/changes?store=${store}&from=${month}-01&to=${month}-31`, [store, month]);
  const [f, setF] = useState({ date: date || today(), channel: 'google', kind: 'budget', campaign: '', from_value: '', to_value: '', note: '' });
  useEffect(() => { if (date) setF((x) => ({ ...x, date })); }, [date]);
  const add = async () => {
    setErr('');
    try { await api('/api/pnl/desk/changes', { method: 'POST', body: { store, ...f } }); setF({ ...f, from_value: '', to_value: '', note: '' }); load(); onChanged?.(); }
    catch (e) { setErr(e.message); }
  };
  const del = async (id) => { await api(`/api/pnl/desk/changes/${id}`, { method: 'DELETE' }); load(); onChanged?.(); };
  const valued = ['budget', 'troas', 'bid'].includes(f.kind);
  return (
    <div className="pnl-form">
      <div className="pnl-grid2">
        <Row label="Date"><input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Row>
        <Row label="Channel">
          <select value={f.channel} onChange={(e) => setF({ ...f, channel: e.target.value })}><option value="google">Google</option><option value="meta">Meta</option><option value="shop">Shop</option><option value="other">Other</option></select>
        </Row>
        <Row label="Change"><select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{KINDS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></Row>
        <Row label="Campaign"><input value={f.campaign} onChange={(e) => setF({ ...f, campaign: e.target.value })} placeholder="optional" /></Row>
        {valued ? <Row label={f.kind === 'budget' ? `From (${adsCurrency || 'CAD'}/day)` : 'From'}><input inputMode="decimal" value={f.from_value} onChange={(e) => setF({ ...f, from_value: e.target.value })} /></Row> : null}
        {valued ? <Row label="To"><input inputMode="decimal" value={f.to_value} onChange={(e) => setF({ ...f, to_value: e.target.value })} /></Row> : null}
      </div>
      <Row label="Note"><input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="Why" /></Row>
      <div className="pnl-actions"><button type="button" className="pnl-btn pnl-primary" onClick={add}>Log change</button><span className="pnl-meta">Google budget, tROAS and pause changes sync on Refresh.</span></div>
      {err ? <div className="pnl-err">{err}</div> : null}
      <div className="pnl-list">
        {(rows?.changes || []).map((c) => (
          <div key={c.id} className="pnl-li">
            <span>{c.date}</span>
            <span className="pnl-tag">{ChannelMark({ id: c.channel, size: 12 }) || c.channel}</span>
            <span>{c.kind}{c.from_value != null || c.to_value != null ? ` ${c.from_value ?? ''}→${c.to_value ?? ''}` : ''}</span>
            <span>{c.campaign}</span>
            <span className="pnl-meta">{c.note}</span>
            <span className="pnl-meta">{c.source}{c.author && c.author !== c.source ? ` · ${c.author}` : ''}</span>
            <button type="button" className="pnl-link pnl-neg" onClick={() => del(c.id)}>Delete</button>
          </div>
        ))}
        {rows && !rows.changes.length ? <div className="pnl-meta">No changes logged this month.</div> : null}
      </div>
    </div>
  );
}

// ── Import ────────────────────────────────────────────────────────────────
export function ImportPanel({ store, month, onImported }) {
  const [m, setM] = useState(month);
  const [text, setText] = useState('');
  const [shared, setShared] = useState(false);
  const [msg, setMsg] = useState('');
  useEffect(() => setM(month), [month]);
  const run = async (preview) => {
    setMsg('');
    try {
      const r = await api('/api/pnl/desk/import/paste', { method: 'POST', body: { store, month: m, text, preview, topup_shared: shared } });
      setMsg(preview ? `${r.rows.length} days found${r.fx ? ` · FX ${r.fx}` : ''} · ready to import` : `Imported ${r.days} days · ${r.cells} cells · ${r.topups} top-ups · ${r.actions} actions`);
      if (!preview) onImported?.();
    } catch (e) { setMsg(e.message); }
  };
  const seed = async () => {
    if (!window.confirm('Re-import the saved Aug–Dec sheet history? Manual cells stay.')) return;
    const r = await api('/api/pnl/desk/import/seed', { method: 'POST', body: { store } });
    setMsg(r.status === 'ok' ? `Re-imported ${r.months.length} months` : r.error || r.status); onImported?.();
  };
  return (
    <div className="pnl-form">
      <p className="pnl-meta">In Google Sheets open the month tab, select all (⌘A / Ctrl+A), copy, paste here. Only Revenue, Refunds, GAds CAD, Shop Rev / Ads, Top-ups, CPC and Action are read — formulas are recomputed. Live data still wins; differences show as sheet diffs.</p>
      <div className="pnl-inline">
        <input type="month" value={m} onChange={(e) => setM(e.target.value)} />
        <label className="pnl-check"><input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />top-ups were shared between stores</label>
      </div>
      <textarea rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste the tab here" />
      <div className="pnl-actions">
        <button type="button" className="pnl-btn" onClick={() => run(true)} disabled={!text.trim()}>Check</button>
        <button type="button" className="pnl-btn pnl-primary" onClick={() => run(false)} disabled={!text.trim()}>Import {m}</button>
        <button type="button" className="pnl-link" onClick={seed}>Re-import saved history</button>
      </div>
      {msg ? <div className="pnl-meta">{msg}</div> : null}
    </div>
  );
}
