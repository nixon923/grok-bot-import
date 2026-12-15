// Minimal P&L daily run panel.
import { useStores } from './useStores.js';
import { useEffect, useState } from 'react';
import { api } from './api.js';

function fmt(val, sym = '$') {
  if (val == null) return '—';
  const n = parseFloat(val);
  if (isNaN(n)) return String(val);
  return `${sym}${Math.abs(n).toFixed(2)}`;
}

function RunRow({ run }) {
  const statusColor = run.status === 'ok' ? 'good' : run.status === 'error' ? 'warn' : '';
  return (
    <tr>
      <td>{run.store}</td>
      <td>{run.date}</td>
      <td>{run.mode}</td>
      <td className={statusColor}>{run.status}</td>
      <td style={{ maxWidth: 400, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }}>
        {run.recap_text?.split('\n')[0] || run.error || ''}
      </td>
      <td style={{ color: 'var(--fg3)', fontSize: '0.8em' }}>{run.started_at?.slice(0, 16)}</td>
    </tr>
  );
}

export function PnlPanel() {
  const { stores, first } = useStores();
  const [storeSel, setStore] = useState('');
  const store = storeSel || first;
  const [date, setDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
  });
  const [dryRun, setDryRun] = useState(true);
  const [rebuildTab, setRebuildTab] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [runs, setRuns] = useState([]);

  async function loadRuns() {
    try {
      const data = await api('/pnl/runs?limit=20');
      setRuns(data.runs || []);
    } catch {
      /* non-fatal */
    }
  }

  useEffect(() => { loadRuns(); }, []);

  async function handleRun(e) {
    e.preventDefault();
    setRunning(true);
    setResult(null);
    setError(null);
    try {
      const data = await api('/pnl/run', {
        method: 'POST',
        body: JSON.stringify({ store, date, dryRun, rebuildTab }),
      });
      setResult(data);
      loadRuns();
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div style={{ padding: '1.5rem', maxWidth: 900 }}>
      <h2 style={{ marginBottom: '1rem', fontSize: '1.1rem', fontWeight: 600 }}>P&amp;L Daily Run</h2>

      <form onSubmit={handleRun} style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: '1.5rem' }}>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: '0.8rem', color: 'var(--fg2)' }}>
          Store
          <select value={store} onChange={(e) => setStore(e.target.value)} style={{ minWidth: 160 }}>
            {stores.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: '0.8rem', color: 'var(--fg2)' }}>
          Date
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.85rem' }}>
          <input type="checkbox" checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} />
          Dry run
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.85rem' }}>
          <input type="checkbox" checked={rebuildTab} onChange={(e) => setRebuildTab(e.target.checked)} />
          Rebuild tab
        </label>
        <button type="submit" disabled={running} className="btn">
          {running ? 'Running…' : 'Run'}
        </button>
      </form>

      {error && (
        <div style={{ background: 'var(--red-muted)', border: '1px solid var(--red)', borderRadius: 6, padding: '0.75rem 1rem', marginBottom: '1rem', fontSize: '0.85rem' }}>
          {error}
        </div>
      )}

      {result && (
        <div style={{ marginBottom: '1.5rem' }}>
          <div style={{ display: 'flex', gap: '1rem', marginBottom: '0.5rem', fontSize: '0.8rem', color: 'var(--fg2)' }}>
            <span>Run #{result.runId}</span>
            <span className={result.skipped ? 'warn' : 'good'}>{result.skipped ? 'Skipped (already done)' : (result.dryRun ? 'Dry run' : 'Live run')}</span>
          </div>
          <pre style={{ background: 'var(--bg2)', borderRadius: 6, padding: '0.75rem 1rem', fontSize: '0.82rem', whiteSpace: 'pre-wrap', margin: 0 }}>
            {result.recap || '(no recap)'}
          </pre>
          {result.row?._dryRunWrites?.length > 0 && (
            <div style={{ marginTop: '0.5rem', fontSize: '0.8rem', color: 'var(--fg2)' }}>
              Planned writes: {result.row._dryRunWrites.map((w) => `${w.cell}=${w.new}`).join(', ')}
            </div>
          )}
        </div>
      )}

      {runs.length > 0 && (
        <>
          <h3 style={{ fontSize: '0.9rem', marginBottom: '0.5rem', fontWeight: 600 }}>Recent Runs</h3>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', fontSize: '0.82rem', borderCollapse: 'collapse' }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border)', color: 'var(--fg2)' }}>
                  <th style={{ textAlign: 'left', padding: '4px 8px' }}>Store</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px' }}>Date</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px' }}>Mode</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px' }}>Status</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px' }}>Summary</th>
                  <th style={{ textAlign: 'left', padding: '4px 8px' }}>Started</th>
                </tr>
              </thead>
              <tbody>
                {runs.map((r) => <RunRow key={r.id} run={r} />)}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
