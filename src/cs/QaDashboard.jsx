import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Seg } from '../Sheet.jsx';

const pct = (value) => (value === null || value === undefined ? '—' : `${Math.round(value * 100)}%`);
const mins = (value) => {
  if (value === null || value === undefined) return '—';
  return value >= 120 ? `${(value / 60).toFixed(1)}h` : `${Math.round(value)}m`;
};
const SOURCES = ['claude', 'gemini', 'template', 'mock'];

function editCell(metrics) {
  const by = metrics.draft_edit_rate?.by_source || {};
  const parts = SOURCES.filter((s) => by[s]).map((s) => `${s} ${pct(by[s].rate)} (${by[s].sent})`);
  return parts.length ? parts.join(' · ') : '—';
}

function warnCell(metrics) {
  const reasons = Object.entries(metrics.qa_warnings?.by_reason || {}).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([r, n]) => `${r} ×${n}`);
  return `${metrics.qa_warnings?.count || 0}${reasons.length ? ` · ${reasons.join(', ')}` : ''}`;
}

// Manager QA view: numbers only, one row per store plus Total. Stacked on mobile.
export function QaDashboard() {
  const [days, setDays] = useState('7');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    setData(null);
    api(`/api/cs/qa-metrics?days=${days}`).then((body) => { if (alive) { setData(body); setError(''); } }).catch((err) => { if (alive) setError(err.message || 'Could not load QA metrics.'); });
    return () => { alive = false; };
  }, [days]);

  const rows = data ? [...data.stores.map((s) => ({ ...s, label: s.display_name || s.store_slug })), { ...data.total, label: 'Total', total: true }] : [];
  const columns = [
    ['Handled', (m) => m.tickets_handled],
    ['First reply', (m) => mins(m.median_first_response_minutes)],
    ['SLA hit', (m) => pct(m.sla_hit_rate)],
    ['Draft edited', editCell],
    ['Escalated', (m) => `${pct(m.escalation_rate)} (${m.tickets_escalated}/${m.tickets_received})`],
    ['QA warnings', warnCell],
    ['Auto-sent', (m) => m.auto_sent],
    ['Scheduled', (m) => m.scheduled_sent],
  ];

  return (
    <div className="cs-qa">
      <div className="cs-qa-bar">
        <Seg label="Window" value={days} options={[['7', '7 days'], ['30', '30 days']]} onChange={setDays} />
      </div>
      {error ? <p className="spy2-error" role="alert">{error}</p> : null}
      {!data && !error ? <p className="spy2-empty">Loading…</p> : null}
      {data ? (
        <table className="cs-qa-table">
          <thead><tr><th>Store</th>{columns.map(([label]) => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label} className={row.total ? 'cs-qa-total' : ''}>
                <th scope="row">{row.label}</th>
                {columns.map(([label, cell]) => <td key={label} data-label={label}>{cell(row)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}
