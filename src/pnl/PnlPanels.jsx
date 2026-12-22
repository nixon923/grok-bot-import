// P&L desk drawers: settings, invoices & COGS, fixed costs, ad changes, import.
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { ChannelMark } from '../brand.jsx';

const today = () => new Date().toISOString().slice(0, 10);
const CHANNEL_OPTS = [['google', 'Google'], ['shop', 'Shop'], ['meta', 'Meta'], ['email', 'Email']];
const FIXED_CATS = [['', '—'], ['platform', 'Platform'], ['apps', 'Apps'], ['software', 'Software'], ['wages', 'Wages'], ['services', 'Services'], ['banking', 'Banking'], ['other', 'Other']];
const money = (v, cur) => (v == null ? '' : `${({ USD: '$', GBP: '£', CAD: '$', CNY: '¥', EUR: '€' })[cur] ?? ''}${Number(v).toFixed(2)}`);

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
export function CogsPanel({ store, currency, month, overview, review, onFiles, onChanged }) {
  const [inv, loadInv, err, setErr] = useList(`/api/pnl/desk/invoices?store=${store}`, [store]);
  const [tops, loadTops] = useList(`/api/pnl/desk/topups?store=${store}`, [store]);
  const [text, setText] = useState(review?.text || '');
  const [parsed, setParsed] = useState(null);
  const [meta, setMeta] = useState({ ref: '', supplier: 'BuckyDrop', currency: 'USD', invoice_date: today(), fx_to_store: '' });
  const [top, setTop] = useState({ date: today(), amount: '', currency: 'USD', shared: false });
  const [open, setOpen] = useState(null);
  const [legacy, setLegacy] = useState(false);
  const [paste, setPaste] = useState(Boolean(review));
  const fileRef = useRef(null);
  useEffect(() => { if (review?.text) { setText(review.text); setPaste(true); } }, [review]);
  const changed = () => { loadInv(); loadTops(); onChanged?.(); };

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
      setParsed(null); setText(''); setPaste(false); changed();
    } catch (e) { setErr(e.message); }
  };
  const del = async (id) => { if (!window.confirm('Delete this invoice?')) return; await api(`/api/pnl/desk/invoices/${id}?store=${store}`, { method: 'DELETE' }); setOpen(null); changed(); };
  const view = async (id) => { if (open?.id === id) { setOpen(null); return; } const r = await api(`/api/pnl/desk/invoices/${id}`); setOpen(r.invoice); };
  const addTop = async () => {
    setErr('');
    try { await api('/api/pnl/desk/topups', { method: 'POST', body: { store, ...top } }); setTop({ ...top, amount: '' }); changed(); }
    catch (e) { setErr(e.message); }
  };
  const monthTops = (tops?.topups || []).filter((t) => t.date.startsWith(month));
  const c = overview?.cogs || {};
  const list = inv?.invoices || [];

  return (
    <div className="pnl-form">
      <button type="button" className="pnl-dropzone" onClick={() => fileRef.current?.click()}>
        <b>Drop WinWin PDFs here</b>
        <span>or anywhere on the P&L page · many at once · duplicates are skipped</span>
        <input ref={fileRef} type="file" accept="application/pdf" multiple hidden onChange={(e) => { if (e.target.files?.length) onFiles(e.target.files).then(changed); e.target.value = ''; }} />
      </button>
      {c.orders_costed ? (
        <div className="pnl-cover">
          <div className="pnl-cover-bar"><i style={{ width: `${Math.round((c.invoiced_pct || 0) * 100)}%` }} /></div>
          <span><b>{c.orders_invoiced || 0}</b> of {c.orders_costed} orders invoiced this month · the rest use the Shopify product cost{c.cancelled ? ` · ${c.cancelled} cancelled` : ''}{c.cancelled_lost ? ` (${money(c.cancelled_lost, currency)} shipped before cancel)` : ''}</span>
        </div>
      ) : null}

      <div className="pnl-list">
        {list.map((i) => (
          <div key={i.id} className="pnl-li-wrap">
            <div className="pnl-li">
              <button type="button" className="pnl-link" onClick={() => view(i.id)}>{i.ref || `Invoice ${i.id}`}</button>
              <span className="pnl-meta">{i.supplier}</span>
              <span>{i.invoice_date || i.period_from}</span>
              <span>{i.line_count} orders{i.unmatched ? <em className="pnl-warn"> · {i.unmatched} unmatched</em> : null}</span>
              <span className="pnl-li-r">{money(i.total, i.currency)}</span>
              <button type="button" className="pnl-x" aria-label="Delete invoice" onClick={() => del(i.id)}>×</button>
            </div>
            {open?.id === i.id ? (
              <div className="pnl-lines">
                {open.lines.map((l) => (
                  <div key={l.id}>
                    <span>{l.order_name}</span>
                    <span title={l.product || ''}>{l.product ? l.product.slice(0, 28) : (l.order_date || '—')}</span>
                    <span title={l.product_cost != null ? `Product ${l.product_cost} · Ship+fee ${l.service_fee} · Duty ${l.duty}` : undefined}>{money(l.amount, open.currency)}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ))}
        {inv && !list.length ? <div className="pnl-meta">No invoices yet.</div> : null}
      </div>

      <button type="button" className="pnl-link" onClick={() => setPaste(!paste)}>{paste ? 'Hide' : 'Paste order costs'} <small className="pnl-meta">— e.g. BuckyDrop history: one “order cost” per line</small></button>
      {paste ? (
        <>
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
        </>
      ) : null}
      {err ? <div className="pnl-err">{err}</div> : null}

      <button type="button" className="pnl-link" onClick={() => setLegacy(!legacy)}>{legacy ? 'Hide' : 'Top-ups'} <small className="pnl-meta">— old BuckyDrop prepay, only for days without orders data</small></button>
      {legacy ? (
        <>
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
        </>
      ) : null}
    </div>
  );
}

// ── Fixed costs ───────────────────────────────────────────────────────────
const FIXED_IDEAS = ['Shopify plan', 'Apps', 'chargeback.io', 'Software', 'API / AI', 'Domain & email'];
export function FixedPanel({ store, currency, month, onChanged }) {
  const [rows, load, err, setErr] = useList(`/api/pnl/desk/fixed?store=${store}`, [store]);
  const blank = { name: '', amount: '', currency: currency || 'USD', cadence: 'month', start_month: month, end_month: '', category: '' };
  const [f, setF] = useState(blank);
  useEffect(() => setF((x) => ({ ...x, currency: currency || x.currency })), [currency]);
  const save = async () => {
    setErr('');
    try { await api('/api/pnl/desk/fixed', { method: 'POST', body: { store, ...f } }); setF(blank); load(); onChanged?.(); }
    catch (e) { setErr(e.message); }
  };
  const del = async (id) => { await api(`/api/pnl/desk/fixed/${id}`, { method: 'DELETE' }); load(); onChanged?.(); };
  const costs = rows?.costs || [];
  const monthly = (c) => (c.cadence === 'year' ? c.amount / 12 : c.amount);
  const active = costs.filter((c) => (!c.start_month || c.start_month <= month) && (!c.end_month || c.end_month >= month));
  const sum = active.filter((c) => c.currency === currency).reduce((t, c) => t + monthly(c), 0);
  const otherCur = active.some((c) => c.currency !== currency);
  return (
    <div className="pnl-form">
      <p className="pnl-meta">Monthly costs that are not per order. Spread evenly over each day, so daily profit is real profit. Grok can keep these in sync from QuickBooks.</p>
      <div className="pnl-list">
        {costs.map((c) => (
          <div key={c.id} className={`pnl-li${active.includes(c) ? '' : ' pnl-dim'}`}>
            <span className="pnl-li-name">{c.name}{c.category ? <small className="pnl-meta"> · {c.category}</small> : null}{c.source === 'grok' ? <small className="pnl-tag"> QuickBooks</small> : null}</span>
            <span className="pnl-meta">{c.start_month ? `from ${c.start_month}` : ''}{c.end_month ? ` to ${c.end_month}` : ''}</span>
            <span className="pnl-li-r">{money(c.amount, c.currency)}<small className="pnl-meta">/{c.cadence === 'year' ? 'yr' : 'mo'}</small></span>
            <button type="button" className="pnl-x" aria-label={`Delete ${c.name}`} onClick={() => del(c.id)}>×</button>
          </div>
        ))}
        {rows && !costs.length ? <div className="pnl-meta">Nothing yet.</div> : null}
        {active.length ? <div className="pnl-li pnl-li-total"><span className="pnl-li-name">{month}{otherCur ? <small className="pnl-meta"> · other currencies convert at the ECB rate</small> : null}</span><span className="pnl-li-r">{money(sum, currency)}<small className="pnl-meta">/mo</small></span><span className="pnl-x" /></div> : null}
      </div>
      <div className="pnl-grid3">
        <Row label="Name"><input list="pnl-fixed-ideas" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Shopify plan" /></Row>
        <Row label="Amount"><input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Row>
        <Row label="Per">
          <select value={f.cadence} onChange={(e) => setF({ ...f, cadence: e.target.value })}><option value="month">Month</option><option value="year">Year</option></select>
        </Row>
        <Row label="Currency"><select value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })}>{[...new Set([currency, 'USD', 'CAD', 'GBP'].filter(Boolean))].map((x) => <option key={x}>{x}</option>)}</select></Row>
        <Row label="Type"><select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{FIXED_CATS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Row>
        <Row label="From"><input type="month" value={f.start_month} onChange={(e) => setF({ ...f, start_month: e.target.value })} /></Row>
        <Row label="Until" hint="Blank = ongoing"><input type="month" value={f.end_month} onChange={(e) => setF({ ...f, end_month: e.target.value })} /></Row>
      </div>
      <datalist id="pnl-fixed-ideas">{FIXED_IDEAS.map((x) => <option key={x} value={x} />)}</datalist>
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
