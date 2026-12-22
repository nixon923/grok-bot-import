// R107 P&L desk drawers: settings, COGS (invoices + legacy top-ups), ad changes, import.
import { useEffect, useState } from 'react';
import { api } from '../api.js';

const today = () => new Date().toISOString().slice(0, 10);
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
export function SettingsPanel({ store, settings, onSaved }) {
  const [s, setS] = useState(settings);
  const [msg, setMsg] = useState('');
  useEffect(() => setS(settings), [settings]);
  const set = (k) => (e) => setS({ ...s, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
  const pctIn = (k) => <input inputMode="decimal" value={s[k] == null ? '' : +(Number(s[k]) * 100).toFixed(3)} onChange={(e) => setS({ ...s, [k]: e.target.value === '' ? null : Number(e.target.value) / 100 })} />;
  const save = async () => {
    setMsg('');
    try {
      await api('/api/pnl/desk/settings', { method: 'PUT', body: { store, settings: { ...s, targets: undefined } } });
      setMsg('Saved'); onSaved?.();
    } catch (e) { setMsg(e.message); }
  };
  return (
    <div className="pnl-form">
      <div className="pnl-grid2">
        <Row label="COGS target %" hint="Estimate when no invoice or top-up covers a day">{pctIn('cogs_target_pct')}</Row>
        <Row label="COGS applies to">
          <select value={s.cogs_on} onChange={set('cogs_on')}><option value="gross">Revenue + Shop</option><option value="net">After refunds</option></select>
        </Row>
        <Row label="Invoices start" hint="First order day billed by invoice; earlier months use top-ups"><input type="date" value={s.invoice_start || ''} onChange={set('invoice_start')} /></Row>
        <Row label="Top-up pool" hint="Stores in the same pool split shared top-ups by revenue"><input value={s.topup_pool || ''} onChange={set('topup_pool')} /></Row>
        <Row label="Media buyer fee %">{pctIn('mb_fee_pct')}</Row>
        <Row label="Fee starts"><input type="date" value={s.mb_fee_from || ''} onChange={set('mb_fee_from')} /></Row>
        <Row label="Ads FX">
          <select value={s.ads_fx_mode} onChange={set('ads_fx_mode')}><option value="daily">Daily (ECB)</option><option value="fixed">Fixed</option></select>
        </Row>
        <Row label="Fixed rate (CAD → store)"><input inputMode="decimal" value={s.ads_fx_fixed ?? ''} onChange={set('ads_fx_fixed')} /></Row>
        <Row label="Card FX fee %" hint="Bank fee on CAD Ads charges">{pctIn('ads_fx_fee_pct')}</Row>
        <Row label="Ads day">
          <select value={s.ads_day} onChange={set('ads_day')}><option value="shop">Shop timezone (hourly)</option><option value="ads">Ads account day</option></select>
        </Row>
        <Row label="History fee %" hint="Imported days: (Rev + Shop) × % + fixed">{pctIn('hist_fee_pct')}</Row>
        <Row label="History fee fixed / day"><input inputMode="decimal" value={s.hist_fee_fixed ?? ''} onChange={set('hist_fee_fixed')} /></Row>
        <Row label="ROAS green at"><input inputMode="decimal" value={s.roas_good ?? ''} onChange={set('roas_good')} /></Row>
        <Row label="ROAS dark green at"><input inputMode="decimal" value={s.roas_great ?? ''} onChange={set('roas_great')} /></Row>
      </div>
      <label className="pnl-check"><input type="checkbox" checked={s.profit_minus_refunds !== false} onChange={set('profit_minus_refunds')} />Profit subtracts refunds (the old sheet did not)</label>
      <div className="pnl-actions"><button type="button" className="pnl-btn pnl-primary" onClick={save}>Save</button><span className="pnl-meta">{msg}</span></div>
    </div>
  );
}

// ── COGS: invoices + top-ups ──────────────────────────────────────────────
export function CogsPanel({ store, currency, month, onChanged }) {
  const [inv, loadInv, err, setErr] = useList(`/api/pnl/desk/invoices?store=${store}`, [store]);
  const [tops, loadTops] = useList(`/api/pnl/desk/topups?store=${store}`, [store]);
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState(null);
  const [meta, setMeta] = useState({ ref: '', supplier: '', currency: currency || 'USD', invoice_date: today(), period_from: '', period_to: '', fx_to_store: '' });
  const [top, setTop] = useState({ date: today(), amount: '', currency: 'USD', shared: false });
  const [open, setOpen] = useState(null);
  const changed = () => { loadInv(); loadTops(); onChanged?.(); };

  const parse = async () => {
    setErr('');
    try {
      const r = await api('/api/pnl/desk/invoices/parse', { method: 'POST', body: { store, text } });
      setParsed(r);
      if (r.currency) setMeta((m) => ({ ...m, currency: r.currency }));
    } catch (e) { setErr(e.message); }
  };
  const onPdf = async (file) => {
    if (!file) return;
    setErr('');
    try {
      const res = await fetch(`/api/pnl/desk/invoices/pdf?store=${encodeURIComponent(store)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/pdf', 'X-Admin-Password': sessionStorage.getItem('moar.admin') || '' },
        body: file,
      });
      const r = await res.json();
      if (!res.ok) throw new Error(r.error || 'Upload failed');
      if (!r.readable || !r.lines.length) { setErr('Could not read lines from this PDF. Copy the text from the PDF (or WhatsApp) and paste it here, or send it to Claude with pnl_add_invoice.'); setText(r.text || ''); return; }
      setText(r.text); setParsed(r);
      setMeta((m) => ({ ...m, ref: m.ref || file.name.replace(/\.pdf$/i, ''), currency: r.currency || m.currency }));
    } catch (e) { setErr(e.message); }
  };
  const save = async () => {
    setErr('');
    try {
      await api('/api/pnl/desk/invoices', { method: 'POST', body: { store, ...meta, lines: parsed.lines } });
      setParsed(null); setText(''); changed();
    } catch (e) { setErr(e.message); }
  };
  const del = async (id) => { if (!window.confirm('Delete this invoice?')) return; await api(`/api/pnl/desk/invoices/${id}?store=${store}`, { method: 'DELETE' }); changed(); };
  const view = async (id) => { const r = await api(`/api/pnl/desk/invoices/${id}`); setOpen(r.invoice); };
  const addTop = async () => {
    setErr('');
    try { await api('/api/pnl/desk/topups', { method: 'POST', body: { store, ...top } }); setTop({ ...top, amount: '' }); changed(); }
    catch (e) { setErr(e.message); }
  };
  const monthTops = (tops?.topups || []).filter((t) => t.date.startsWith(month));

  return (
    <div className="pnl-form">
      <h4>Supplier invoice <small>exact COGS per order</small></h4>
      <textarea rows={5} placeholder={'Paste the invoice text — one order and its cost per line, e.g.\n#AH1301  12.40\n#AH1302  2026-12-19  18.75'} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="pnl-actions">
        <button type="button" className="pnl-btn" onClick={parse} disabled={!text.trim()}>Read lines</button>
        <label className="pnl-btn pnl-file">PDF<input type="file" accept="application/pdf" onChange={(e) => onPdf(e.target.files?.[0])} /></label>
      </div>
      {parsed ? (
        <>
          <div className="pnl-meta">{parsed.lines.length} lines · sum {money(parsed.sum, meta.currency)}{parsed.total != null ? ` · invoice total ${money(parsed.total, meta.currency)}${Math.abs(parsed.total - parsed.sum) > 0.01 ? ' ⚠ differs' : ''}` : ''}{parsed.skipped ? ` · ${parsed.skipped} lines skipped` : ''}</div>
          <div className="pnl-lines">
            {parsed.lines.slice(0, 200).map((l, i) => <div key={i}><span>{l.order_name}</span><span>{l.date}</span><span>{money(l.amount, meta.currency)}</span></div>)}
          </div>
          <div className="pnl-grid2">
            <Row label="Invoice #"><input value={meta.ref} onChange={(e) => setMeta({ ...meta, ref: e.target.value })} /></Row>
            <Row label="Supplier"><input value={meta.supplier} onChange={(e) => setMeta({ ...meta, supplier: e.target.value })} /></Row>
            <Row label="Currency"><input value={meta.currency} onChange={(e) => setMeta({ ...meta, currency: e.target.value.toUpperCase() })} /></Row>
            <Row label={`Rate → ${currency}`} hint="Blank = latest ECB rate"><input inputMode="decimal" value={meta.fx_to_store} onChange={(e) => setMeta({ ...meta, fx_to_store: e.target.value })} disabled={meta.currency === currency} /></Row>
            <Row label="Covers orders from" hint="Days fully invoiced show exact COGS"><input type="date" value={meta.period_from} onChange={(e) => setMeta({ ...meta, period_from: e.target.value })} /></Row>
            <Row label="to"><input type="date" value={meta.period_to} onChange={(e) => setMeta({ ...meta, period_to: e.target.value })} /></Row>
          </div>
          <div className="pnl-actions"><button type="button" className="pnl-btn pnl-primary" onClick={save} disabled={!parsed.lines.length}>Save invoice</button></div>
        </>
      ) : null}
      {err ? <div className="pnl-err">{err}</div> : null}

      <div className="pnl-list">
        {(inv?.invoices || []).map((i) => (
          <div key={i.id} className="pnl-li">
            <button type="button" className="pnl-link" onClick={() => view(i.id)}>{i.ref || `Invoice ${i.id}`}</button>
            <span>{i.period_from ? `${i.period_from} → ${i.period_to}` : i.invoice_date}</span>
            <span>{money(i.total, i.currency)}</span>
            <span>{i.line_count} orders{i.unmatched ? ` · ${i.unmatched} unmatched` : ''}</span>
            <button type="button" className="pnl-link pnl-neg" onClick={() => del(i.id)}>Delete</button>
          </div>
        ))}
        {inv && !inv.invoices.length ? <div className="pnl-meta">No invoices yet. Claude can also add them with the pnl_add_invoice tool.</div> : null}
      </div>
      {open ? (
        <div className="pnl-lines">
          {open.lines.map((l) => <div key={l.id}><span>{l.order_name}</span><span title={l.date_source}>{l.order_date || 'no date'}</span><span>{money(l.amount, open.currency)}</span></div>)}
        </div>
      ) : null}

      <h4>Top-ups <small>legacy BuckyDrop prepay · {month}</small></h4>
      <div className="pnl-list">
        {monthTops.map((t) => (
          <div key={t.id} className="pnl-li">
            <span>{t.date}</span><span>{money(t.amount, t.currency)}</span>
            <label className="pnl-check"><input type="checkbox" checked={Boolean(t.shared)} onChange={async (e) => { await api(`/api/pnl/desk/topups/${t.id}/shared`, { method: 'POST', body: { shared: e.target.checked } }); changed(); }} />shared</label>
            <span className="pnl-meta">{t.source}</span>
            <button type="button" className="pnl-link pnl-neg" onClick={async () => { await api(`/api/pnl/desk/topups/${t.id}`, { method: 'DELETE' }); changed(); }}>Delete</button>
          </div>
        ))}
        {tops && !monthTops.length ? <div className="pnl-meta">None this month.</div> : null}
      </div>
      <div className="pnl-inline">
        <input type="date" value={top.date} onChange={(e) => setTop({ ...top, date: e.target.value })} />
        <input inputMode="decimal" placeholder="Amount" value={top.amount} onChange={(e) => setTop({ ...top, amount: e.target.value })} />
        <input value={top.currency} onChange={(e) => setTop({ ...top, currency: e.target.value.toUpperCase() })} style={{ width: 56 }} />
        <label className="pnl-check"><input type="checkbox" checked={top.shared} onChange={(e) => setTop({ ...top, shared: e.target.checked })} />shared</label>
        <button type="button" className="pnl-btn" onClick={addTop} disabled={!top.amount}>Add</button>
      </div>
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
      <div className="pnl-actions"><button type="button" className="pnl-btn pnl-primary" onClick={add}>Log change</button><span className="pnl-meta">Google budget, tROAS and pause changes also sync on Rebuild month and in the daily sync.</span></div>
      {err ? <div className="pnl-err">{err}</div> : null}
      <div className="pnl-list">
        {(rows?.changes || []).map((c) => (
          <div key={c.id} className="pnl-li">
            <span>{c.date}</span>
            <span className="pnl-tag">{c.channel}</span>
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
