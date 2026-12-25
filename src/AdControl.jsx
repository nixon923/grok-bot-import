// R113: change a campaign's daily budget, or pause / resume it, from the Attribution table.
// Opens next to the cell on a computer and as a bottom sheet on a phone. Two taps for every
// change; the server re-reads the live value and checks its own limits before it writes.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { Icon } from './ui.jsx';

const STEPS = [['−20%', 0.8], ['+20%', 1.2], ['+50%', 1.5], ['2×', 2]];
const PLATFORM = { google: 'Google Ads', meta: 'Meta' };
const KIND = { daily: '/day', lifetime: ' lifetime', total: ' total' };
// Budgets are in the ad account's currency, which is often not the table's: always say which (CA$).
const fmtMoney = (v, currency) => new Intl.NumberFormat('en-US', currency ? { style: 'currency', currency } : { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
const round = (v) => (v >= 20 ? Math.round(v) : Math.round(v * 100) / 100);

export function BudgetCell({ row, onOpen }) {
  const has = row.budget != null;
  const text = has ? fmtMoney(row.budget, row.budget_currency) : (row.status && row.level === 'adset' ? 'On campaign' : '—');
  if (!row.status || !row.store) {
    return <td className="at-num at-bud" title={row.budget_sum ? 'Active daily budgets below, added up' : undefined}>{text}</td>;
  }
  const paused = row.status !== 'active';
  return (
    <td className={`at-num at-bud${paused ? ' off' : ''}`}>
      <button type="button" onClick={(e) => onOpen(row, e.currentTarget.getBoundingClientRect())} aria-label={`Budget and status for ${row.name}`}>
        <i className={`at-dot${paused ? '' : ' on'}`} title={row.status} />
        <span className={has && !row.budget_sum ? '' : 'dim'}>{text}</span>
      </button>
    </td>
  );
}

export function AdEditor({ row, anchor, locked, onClose, onChanged }) {
  const ref = useRef(null);
  const [value, setValue] = useState(row.budget != null && !row.budget_sum ? String(row.budget) : '');
  const [ask, setAsk] = useState(''); // '', 'budget', 'status'
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [pos, setPos] = useState(null);
  const where = PLATFORM[row.channel] || row.channel;
  const cur = row.budget_currency;
  const active = row.status === 'active';
  const canStatus = active || row.status === 'paused';
  const editable = row.budget != null && !row.budget_sum && !row.budget_shared && row.budget_kind === 'daily';
  const why = row.budget_shared ? 'Shared by several campaigns. Change it in Google Ads.'
    : row.budget_sum ? 'The budget is on the ad sets. Open the campaign to change it.'
      : row.budget == null ? (row.level === 'adset' ? 'The budget is on the campaign.' : 'The budget is on the ad sets.')
        : row.budget_kind !== 'daily' ? 'Only daily budgets can be changed here.' : '';
  const to = Number(value);
  const changed = editable && to > 0 && Math.abs(to - row.budget) >= 0.005;
  const pct = changed ? Math.round((to / row.budget - 1) * 100) : 0;

  useLayoutEffect(() => {
    if (!anchor || window.matchMedia('(max-width: 860px)').matches) return;
    const box = ref.current.getBoundingClientRect();
    const left = Math.min(Math.max(8, anchor.right - box.width), window.innerWidth - box.width - 8);
    const below = anchor.bottom + 4;
    setPos({ left, top: below + box.height > window.innerHeight - 8 ? Math.max(8, anchor.top - box.height - 4) : below });
  }, [anchor]);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !busy) onClose(); };
    document.addEventListener('keydown', onKey);
    ref.current?.focus();
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, busy]);

  const send = async (path, body, text) => {
    setBusy(true); setError('');
    try {
      const out = await api(`/api/attribution/${path}`, { method: 'POST', body: { store: row.store, channel: row.channel, level: row.level, id: row.id, ...body } });
      setDone(text(out)); setAsk('');
      onChanged();
    } catch (e) { setError(e.message || 'Could not save'); setAsk(''); }
    finally { setBusy(false); }
  };
  const saveBudget = (e) => {
    e?.preventDefault();
    if (!changed || busy) return;
    if (ask !== 'budget') { setAsk('budget'); setError(''); return; }
    send('budget', { to_value: to, expect_from: row.budget }, (o) => `${fmtMoney(o.from_value, o.currency)} → ${fmtMoney(o.to_value, o.currency)}/day in ${where}`);
  };
  const saveStatus = () => {
    if (busy) return;
    if (ask !== 'status') { setAsk('status'); setError(''); return; }
    send('status', { status: active ? 'paused' : 'active' }, (o) => `${o.status === 'active' ? 'Running' : 'Paused'} in ${where}`);
  };
  const pick = (v) => { setValue(String(v)); setAsk(''); setError(''); };

  return (
    <div className="at-ed-back" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="at-ed" ref={ref} role="dialog" aria-modal="true" aria-label={`${row.name}: budget and status`} tabIndex={-1} style={pos || undefined}>
        <div className="at-ed-top">
          <i className={`at-dot${active ? ' on' : ''}`} />
          <b title={row.name}>{row.name}</b>
          <button type="button" className="at-ed-x" onClick={onClose} aria-label="Close" disabled={busy}><Icon name="close" size={14} /></button>
        </div>
        {done ? <p className="at-ed-done"><Icon name="check" size={13} /> {done}</p> : (
          <>
            {editable ? (
              <form onSubmit={saveBudget}>
                <label className="at-ed-in">
                  <span>{cur}</span>
                  <input inputMode="decimal" value={value} disabled={Boolean(locked) || busy} aria-label="New daily budget" onChange={(e) => pick(e.target.value.replace(/[^\d.]/g, ''))} />
                  <span>/day</span>
                  {pct ? <em className={pct > 0 ? 'up' : 'down'}>{pct > 0 ? '+' : ''}{pct}%</em> : null}
                </label>
                {locked ? null : (
                  <div className="at-ed-steps">
                    {STEPS.map(([label, m]) => <button key={label} type="button" disabled={busy} onClick={() => pick(round(row.budget * m))}>{label}</button>)}
                  </div>
                )}
              </form>
            ) : (
              <p className="at-ed-note">{row.budget != null ? <b>{fmtMoney(row.budget, cur)}{KIND[row.budget_kind] || ''} · </b> : null}{why}</p>
            )}
            {locked ? <p className="at-ed-note">{locked}</p> : (
              <div className="at-ed-go">
                {ask ? <button type="button" className="ghost" disabled={busy} onClick={() => setAsk('')}>Cancel</button> : null}
                {canStatus && ask !== 'budget' ? (
                  <button type="button" className={ask === 'status' ? 'live' : 'ghost'} disabled={busy} onClick={saveStatus}>
                    {busy && ask === 'status' ? 'Saving…' : ask === 'status' ? `${active ? 'Pause' : 'Resume'} in ${where}` : active ? 'Pause' : 'Resume'}
                  </button>
                ) : null}
                {editable && ask !== 'status' ? (
                  <button type="button" className={ask === 'budget' ? 'live' : 'main'} disabled={!changed || busy} onClick={saveBudget}>
                    {busy && ask === 'budget' ? 'Saving…' : ask === 'budget' ? `Set ${fmtMoney(to, cur)} in ${where}` : 'Change budget'}
                  </button>
                ) : null}
              </div>
            )}
          </>
        )}
        {error ? <p className="at-ed-err" role="alert">{error}</p> : null}
      </div>
    </div>
  );
}
