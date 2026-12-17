import { useCallback, useEffect, useState } from 'react';
import { api } from '../api.js';

const CATS = [
  ['all', 'All'], ['no_consent', 'Held: no consent'], ['one_per_click', 'One per click'],
  ['rejected', 'Rejected'], ['retrying', 'Retrying'], ['no_click_id', 'No Google click'], ['skipped', 'Skipped'],
];
const COLOR = {
  no_consent: '#8b949e', one_per_click: '#d29922', rejected: '#f85149', retrying: '#d29922',
  no_click_id: '#6e7681', skipped: '#484f58',
};
const WINDOW = 14;
const th = { fontWeight: 500, padding: '4px 8px', textAlign: 'left', color: '#8b949e', whiteSpace: 'nowrap' };
const td = { padding: '4px 8px', verticalAlign: 'top' };

// Plans that a real re-send would actually send to Google.
const sendable = (p) => (p.action === 'queue' || p.action === 'requeue') && p.new_status === 'queued';

export function ReconciliationPanel({ store, refreshKey = 0, onChanged }) {
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState('all');
  const [plans, setPlans] = useState({}); // order_name -> last dry-run plan
  const [preview, setPreview] = useState(null); // last dry run response
  const [allDry, setAllDry] = useState(false);
  const [confirm, setConfirm] = useState(null); // { names, ids }
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const load = useCallback(() => {
    api(`/api/tracking/reconciliation/${store}?days=${WINDOW}`).then(setData).catch(() => setData(null));
  }, [store]);
  useEffect(() => {
    setPlans({}); setPreview(null); setAllDry(false); setConfirm(null); setMsg(''); setErr('');
  }, [store]);
  useEffect(() => { load(); }, [load, refreshKey]);

  async function repair({ dryRun, orders }) {
    setBusy(true); setErr(''); setMsg('');
    try {
      const body = { days: WINDOW, dry_run: dryRun, protect_consent: true };
      if (orders) body.order_ids = orders.map((o) => o.order_id).filter(Boolean);
      const r = await api(`/api/tracking/repair/${store}`, { method: 'POST', body });
      return r;
    } catch (e) {
      setErr(String(e?.message || 'Could not reach the server. Nothing was changed.'));
      return null;
    } finally { setBusy(false); }
  }

  async function dryRun(orders) {
    const r = await repair({ dryRun: true, orders });
    if (!r) return;
    const next = orders ? { ...plans } : {};
    for (const p of r.orders || []) next[p.order_name] = p;
    setPlans(next); setPreview(r);
    if (!orders) setAllDry(true);
  }

  async function doResend() {
    const orders = confirm.orders;
    setConfirm(null);
    const r = await repair({ dryRun: false, orders });
    if (!r) return;
    setPreview(null); setPlans({}); setAllDry(false);
    const sent = (r.orders || []).filter(sendable).length;
    setMsg(`Re-sent ${sent} order${sent === 1 ? '' : 's'} to Google. They are queued and upload on the next queue run.`);
    load(); onChanged?.();
  }

  if (!data) return null;
  const rows = data.orders || [];
  const count = (c) => (c === 'all' ? rows.length : rows.filter((o) => o.category === c).length);
  const shown = filter === 'all' ? rows : rows.filter((o) => o.category === filter);
  const eligibleAll = (preview?.orders || []).filter(sendable);
  const resendableRows = shown.filter((o) => o.resendable && o.order_id);

  return (
    <div style={{ marginTop: 24, fontSize: 12 }}>
      <div style={{ color: '#8b949e', marginBottom: 8 }}>
        ⚠ = at least one Google order was not accepted, orders are missing from the tracker, or capture is under 90%.
      </div>
      <h3 style={{ fontSize: 14, margin: '0 0 8px' }}>Orders not sent to Google · last {data.days} days</h3>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
        {CATS.map(([id, label]) => (
          <button key={id} className={filter === id ? 'btn btn-sm active' : 'btn btn-sm'} onClick={() => setFilter(id)}>
            {label} {count(id)}
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
        <button className="btn btn-sm" disabled={busy} onClick={() => dryRun(null)}>Dry run all eligible</button>
        <button
          className="btn btn-sm btn-primary"
          disabled={busy || !allDry || eligibleAll.length === 0}
          onClick={() => setConfirm({ orders: null, names: eligibleAll.map((p) => p.order_name) })}
        >
          Re-send all eligible{allDry ? ` (${eligibleAll.length})` : ''}
        </button>
        <span style={{ color: '#8b949e' }}>Consent-held and accepted orders are never re-sent.</span>
      </div>

      {err && <div style={{ color: '#ff7b72', marginBottom: 8 }}>{err}</div>}
      {msg && <div style={{ color: '#3fb950', marginBottom: 8 }}>{msg}</div>}

      {confirm && (
        <div style={{ background: '#161b22', border: '1px solid #9e6a03', borderRadius: 6, padding: 12, marginBottom: 10 }}>
          <div style={{ marginBottom: 8 }}>
            Re-send {confirm.names.length} order{confirm.names.length === 1 ? '' : 's'} to Google? {confirm.names.join(', ')}
          </div>
          <button className="btn btn-sm" onClick={() => setConfirm(null)}>Cancel</button>{' '}
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={doResend}>Confirm re-send</button>
        </div>
      )}

      {preview && (
        <div style={{ background: '#0d1117', border: '1px solid #30363d', borderRadius: 6, padding: 10, marginBottom: 10, overflowX: 'auto' }}>
          <div style={{ marginBottom: 6 }}>
            Dry run — nothing written. <b>{(preview.orders || []).filter(sendable).length}</b> orders would be re-sent.
          </div>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <tbody>
              {(preview.orders || []).filter((p) => p.action !== 'unchanged').map((p) => (
                <tr key={`${p.order_id}-${p.order_name}`} style={{ borderTop: '1px solid #21262d' }}>
                  <td style={td}>{p.order_name}</td>
                  <td style={td}>{p.current || '—'} → {p.new_status || p.action}</td>
                  <td style={td}>{p.action}</td>
                  <td style={td}>{p.upload || ''}</td>
                  <td style={{ ...td, color: '#8b949e' }}>{p.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {rows.length === 0 ? (
        <div style={{ color: '#8b949e' }}>Every order in this window was sent. Nothing to fix.</div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>{['Order', 'Date', 'Value', 'Click', 'Status', 'Reason', ''].map((h) => <th key={h} style={th}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {shown.map((o) => {
                const plan = plans[o.order_name];
                const canSend = o.resendable && plan && sendable(plan);
                return (
                  <tr key={`${o.order_id}-${o.order_name}`} style={{ borderTop: '1px solid #21262d' }}>
                    <td style={td}>{o.order_name}</td>
                    <td style={td}>{o.order_date}</td>
                    <td style={td}>{o.value == null ? '—' : `${o.value} ${o.currency}`}</td>
                    <td style={td}>{o.click_id_type || '—'}</td>
                    <td style={td}>{o.status}</td>
                    <td style={td}>
                      <span style={{ background: COLOR[o.category] || '#484f58', color: '#0d1117', borderRadius: 3, padding: '1px 6px', fontWeight: 600 }}>{o.label}</span>
                      <div style={{ color: '#8b949e', marginTop: 2, minWidth: 200 }}>{o.explanation}</div>
                    </td>
                    <td style={{ ...td, whiteSpace: 'nowrap' }}>
                      {o.resendable && o.order_id && (
                        <button className="btn btn-sm" disabled={busy} onClick={() => dryRun([o])}>Dry run</button>
                      )}{' '}
                      {canSend && (
                        <button className="btn btn-sm btn-primary" disabled={busy}
                          onClick={() => setConfirm({ orders: [o], names: [o.order_name] })}>Re-send</button>
                      )}
                      {o.resendable && plan && !canSend && (
                        <span style={{ color: '#8b949e' }}> would not send ({plan.reason || plan.action})</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {resendableRows.length === 0 && shown.length > 0 && (
            <div style={{ color: '#8b949e', marginTop: 6 }}>No orders in this view can be re-sent.</div>
          )}
        </div>
      )}
    </div>
  );
}
