import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner, Button, Chip } from './ui.jsx';

const FILTERS = [['all', 'All'], ['mine', 'Mine'], ['failed', 'Failed']];

export function QueuePage() {
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState('');
  const [picked, setPicked] = useState([]);

  async function load(next = filter) {
    const body = await api(`/api/queue?filter=${next}`);
    setData(body);
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
    const timer = setInterval(() => load().catch(() => {}), 5000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);

  function toggle(id) {
    setPicked((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  }

  const groups = data?.grouped || { in_progress: [], needs_you: [], done_today: [] };
  const visible = filter === 'all' ? null : (data?.jobs || []);

  return (
    <div className="hub-page">
      <div className="command">
        <div className="hud">
          <p className="count">{data?.needs_you ?? '—'}<span>need you</span></p>
          <div className="seg">
            {FILTERS.map(([id, label]) => (
              <Chip key={id} pressed={filter === id} onClick={() => setFilter(id)}>{label}</Chip>
            ))}
          </div>
          <Button kind="ghost" onClick={() => api('/api/queue/retry', { method: 'POST', body: { ids: picked } }).then(() => load()).catch((err) => setError(err.message))}>Retry</Button>
          <Button kind="ghost" onClick={() => api('/api/queue/approve', { method: 'POST', body: { ids: picked } }).then(() => load()).catch((err) => setError(err.message))}>Approve</Button>
        </div>
      </div>
      <Banner>{error}</Banner>
      {filter === 'all' ? (
        <>
          <Group title="In progress" jobs={groups.in_progress} picked={picked} onToggle={toggle} />
          <Group title="Needs you" jobs={groups.needs_you} picked={picked} onToggle={toggle} />
          <Group title="Done today" jobs={groups.done_today} picked={picked} onToggle={toggle} />
        </>
      ) : (
        <Group title={filter} jobs={visible} picked={picked} onToggle={toggle} />
      )}
    </div>
  );
}

function Group({ title, jobs, picked, onToggle }) {
  return (
    <section className="queue-group">
      <h2>{title}</h2>
      {!jobs?.length ? <p className="empty">Nothing here.</p> : null}
      <ul className="queue-list">
        {(jobs || []).map((job) => (
          <li key={job.id}>
            <label>
              <input type="checkbox" checked={picked.includes(job.id)} onChange={() => onToggle(job.id)} />
              {job.image_url ? <img src={job.image_url} alt="" width="48" height="48" /> : <span className="ph" />}
              <span>
                <strong>{job.title || job.url}</strong>
                <span className="queue-meta">{job.store} · {elapsed(job.created_at)} · {job.tokens_used} tok</span>
              </span>
              <Chip>{job.stage.replaceAll('_', ' ')}</Chip>
            </label>
            {job.error ? <p className="warn">{job.error}</p> : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

function elapsed(iso) {
  const ms = Date.now() - Date.parse(iso || '');
  if (!Number.isFinite(ms) || ms < 0) return '';
  const min = Math.round(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m`;
  return `${Math.round(min / 60)}h`;
}
