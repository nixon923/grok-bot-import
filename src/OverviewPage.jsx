import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';

function Ring({ today, goal, name, week, month, onGoalEdit }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(goal || ''));
  const inputRef = useRef(null);

  const size = 88;
  const r = 36;
  const circ = 2 * Math.PI * r;
  const pct = goal > 0 ? Math.min(1, today / goal) : 0;
  const dash = pct * circ;

  useEffect(() => {
    if (editing && inputRef.current) inputRef.current.select();
  }, [editing]);

  function commit() {
    const val = parseInt(draft, 10);
    if (!Number.isNaN(val) && val > 0) onGoalEdit(val);
    setEditing(false);
  }

  return (
    <div className="ov-ring-card">
      <div className="ov-ring-svg" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
          <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth="7" />
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke="var(--accent)"
            strokeWidth="7"
            strokeLinecap="round"
            strokeDasharray={`${dash} ${circ}`}
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
            style={{ transition: 'stroke-dasharray 0.4s ease' }}
          />
        </svg>
        <div className="ov-ring-inner">
          <span className="ov-ring-pct">{goal > 0 ? `${Math.round(pct * 100)}%` : '—'}</span>
          <span className="ov-ring-count">{today}/{goal || '?'}</span>
        </div>
      </div>
      <p className="ov-ring-name">{name}</p>
      <p className="ov-ring-stats">
        <span>Wk: {week}</span>
        <span>Mo: {month}</span>
      </p>
      {editing ? (
        <div className="ov-goal-edit">
          <input
            ref={inputRef}
            type="number"
            min="1"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false); }}
            onBlur={commit}
            className="ov-goal-input"
          />
        </div>
      ) : (
        <button type="button" className="ov-goal-btn" onClick={() => { setDraft(String(goal || '')); setEditing(true); }}>
          Goal: {goal || 'set'}
        </button>
      )}
    </div>
  );
}

export function OverviewPage() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState('');

  useEffect(() => {
    api('/api/overview')
      .then(setData)
      .catch((err) => setError(err.message));
  }, []);

  async function setGoal(slug, weekly) {
    setSaving(slug);
    try {
      await api('/api/settings', { method: 'PUT', body: { store_slug: slug, picks_per_week: weekly } });
      const fresh = await api('/api/overview');
      setData(fresh);
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving('');
    }
  }

  if (error) return <p className="empty subtle" role="alert">{error}</p>;

  if (!data) {
    return (
      <div className="ov-page">
        <div className="ov-rings">
          {[1, 2].map((i) => <div key={i} className="ov-ring-card skel" style={{ height: 180 }} />)}
        </div>
      </div>
    );
  }

  const stores = data.stores || [];
  const pushed = data.pushed || {};
  const goals = data.goals || {};
  const queue = data.queue || {};

  return (
    <div className="ov-page">
      <div className="ov-rings">
        {stores.map((store) => {
          const p = pushed[store.slug] || {};
          const g = goals[store.slug] || {};
          const daily = g.daily || 0;
          const weekly = g.weekly || 0;
          return (
            <Ring
              key={store.slug}
              today={p.today || 0}
              goal={daily}
              name={store.name}
              week={p.this_week || 0}
              month={p.this_month || 0}
              onGoalEdit={(newDaily) => {
                // convert daily to weekly for the API (5 working days)
                const newWeekly = newDaily * 5;
                setGoal(store.slug, newWeekly);
              }}
              saving={saving === store.slug}
            />
          );
        })}
      </div>

      <div className="ov-queue-chips">
        <div className="ov-chip">
          <span className="ov-chip-count">{queue.processing ?? 0}</span>
          <span className="ov-chip-label">Processing</span>
        </div>
        <div className="ov-chip">
          <span className="ov-chip-count">{queue.in_review ?? 0}</span>
          <span className="ov-chip-label">In Review</span>
        </div>
        <div className="ov-chip ov-chip-fail">
          <span className="ov-chip-count">{queue.failed ?? 0}</span>
          <span className="ov-chip-label">Failed</span>
        </div>
      </div>
    </div>
  );
}
