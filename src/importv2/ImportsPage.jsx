/**
 * Import v2 — Imports page.
 * Store tabs, lane chips with counts, 50-card batch grid, two-pane product view.
 * Keyboard: J/K move, X toggle, Enter open, A approve, Esc close panel.
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { money } from '../format.js';
import { Banner, Chip, Tabs } from '../ui.jsx';

const LANES = [
  ['ready', 'Ready'],
  ['check', 'Check'],
  ['doubt', 'Doubts'],
  ['failed', 'Failed'],
  ['done', 'Done'],
];

const LANE_COLORS = {
  ready: 'var(--lane-ready, #34d399)',
  check: 'var(--lane-check, #fbbf24)',
  doubt: 'var(--lane-doubt, #c084fc)',
  failed: 'var(--lane-failed, #f87171)',
  done: 'var(--lane-done, #94a3b8)',
};

function flagDot(lane) {
  const c = LANE_COLORS[lane] || '#777';
  return { display: 'inline-block', width: 6, height: 6, borderRadius: '50%', background: c, marginRight: 4 };
}

export function ImportsPage() {
  const [stores, setStores] = useState([]);
  const [store, setStore] = useState('');
  const [lane, setLane] = useState('ready');
  const [counts, setCounts] = useState({});
  const [jobs, setJobs] = useState([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [cursor, setCursor] = useState(0);
  const [openJob, setOpenJob] = useState(null);
  const listRef = useRef(null);

  // Load stores
  useEffect(() => {
    api('/api/stores').then((body) => setStores(body.stores || [])).catch(() => {});
  }, []);

  // Load counts
  useEffect(() => {
    const params = store ? `?store=${store}` : '';
    api(`/api/v2/imports/counts${params}`)
      .then((body) => setCounts(body.counts || {}))
      .catch(() => {});
  }, [store]);

  // Load jobs
  useEffect(() => {
    let stop = false;
    async function load() {
      try {
        const params = new URLSearchParams();
        if (store) params.set('store', store);
        if (lane) params.set('lane', lane);
        params.set('limit', '50');
        const body = await api(`/api/v2/imports?${params}`);
        if (!stop) {
          setJobs(body.jobs || []);
          setCursor(0);
          setSelected(new Set());
        }
      } catch (err) {
        if (!stop) setError(err.message);
      }
    }
    load();
    const timer = setInterval(load, 8000);
    return () => { stop = true; clearInterval(timer); };
  }, [store, lane]);

  // Keyboard
  useEffect(() => {
    function onKey(e) {
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        setOpenJob(null);
        return;
      }
      if (openJob) {
        if (e.key === 'ArrowLeft') { e.preventDefault(); stepPanel(-1); }
        if (e.key === 'ArrowRight') { e.preventDefault(); stepPanel(1); }
        return;
      }

      if ((e.key === 'j' || e.key === 'J' || e.key === 'ArrowDown') && jobs.length) {
        e.preventDefault();
        setCursor((c) => Math.min(jobs.length - 1, c + 1));
      } else if ((e.key === 'k' || e.key === 'K' || e.key === 'ArrowUp') && jobs.length) {
        e.preventDefault();
        setCursor((c) => Math.max(0, c - 1));
      } else if (e.key === 'x' || e.key === 'X') {
        const job = jobs[cursor];
        if (job) toggleSelect(job.id);
      } else if (e.key === 'Enter') {
        const job = jobs[cursor];
        if (job) setOpenJob(job);
      } else if (e.key === 'a') {
        approveSelected();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  function stepPanel(delta) {
    if (!openJob) return;
    const idx = jobs.findIndex((j) => j.id === openJob.id);
    const next = jobs[idx + delta];
    if (next) setOpenJob(next);
  }

  function toggleSelect(id) {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function approveSelected() {
    const ids = selected.size ? [...selected] : jobs.filter((_, i) => i === cursor).map((j) => j.id);
    if (!ids.length) return;
    setBusy(true);
    setError('');
    try {
      const body = await api('/api/v2/review/approve', { method: 'POST', body: { ids } });
      setNotice(`${body.approved || ids.length} sent to Shopify as drafts.`);
      // Refresh
      const params = new URLSearchParams();
      if (store) params.set('store', store);
      if (lane) params.set('lane', lane);
      params.set('limit', '50');
      const fresh = await api(`/api/v2/imports?${params}`);
      setJobs(fresh.jobs || []);
      setSelected(new Set());
      const cp = store ? `?store=${store}` : '';
      const c = await api(`/api/v2/imports/counts${cp}`);
      setCounts(c.counts || {});
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // Auto-check ready cards
  useEffect(() => {
    if (lane === 'ready' && jobs.length) {
      setSelected(new Set(jobs.map((j) => j.id)));
    }
  }, [lane, jobs]);

  // Parse job payload for display
  function jobDisplay(job) {
    let payload = {};
    try { payload = JSON.parse(job.payload_json || '{}'); } catch {}
    const copy = payload.copy || {};
    const title = copy.title || payload.title_en || payload.title || 'Untitled';
    const price = copy.price || payload.price || '';
    const compareAt = copy.compare_at || '';
    const image = payload.images?.gallery?.[0]?.url || payload.image_url || '';
    return { title, price, compareAt, image, copy, payload };
  }

  const storeOptions = [['', 'All'], ...stores.map((s) => [s.slug, s.name])];
  const laneOptions = LANES.map(([id, label]) => [id, `${label} ${counts[id] || 0}`]);

  return (
    <div className="iv2-page">
      {/* Store segmented control */}
      <div className="iv2-controls">
        <Tabs label="Store" value={store} options={storeOptions} onChange={setStore} />
      </div>

      {/* Lane chips */}
      <div className="iv2-lanes">
        {LANES.map(([id, label]) => (
          <Chip key={id} pressed={lane === id} onClick={() => setLane(id)}>
            <span style={flagDot(id)} />
            {label}
            <em className="iv2-count">{counts[id] || 0}</em>
          </Chip>
        ))}
      </div>

      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>

      <div className={`iv2-body ${openJob ? 'panel-open' : ''}`}>
        {/* Doubts lane: one-at-a-time stack */}
        {lane === 'doubt' ? (
          <DoubtStack store={store} onAnswered={() => {
            const cp = store ? `?store=${store}` : '';
            api(`/api/v2/imports/counts${cp}`).then((b) => setCounts(b.counts || {})).catch(() => {});
          }} />
        ) : null}

        {/* Card grid (non-doubt lanes) */}
        <div className="iv2-grid" ref={listRef} style={lane === 'doubt' ? { display: 'none' } : undefined}>
          {!jobs.length ? <p className="empty subtle">No imports in this lane.</p> : null}
          {jobs.map((job, i) => {
            const { title, price, image } = jobDisplay(job);
            const on = i === cursor;
            const checked = selected.has(job.id);
            return (
              <article
                key={job.id}
                className={`iv2-card ${on ? 'focused' : ''} ${checked ? 'checked' : ''}`}
                tabIndex={on ? 0 : -1}
                onFocus={() => setCursor(i)}
                onClick={() => setOpenJob(job)}
              >
                <label className="iv2-card-check" onClick={(e) => e.stopPropagation()}>
                  <input type="checkbox" checked={checked} onChange={() => toggleSelect(job.id)} />
                </label>
                {image ? (
                  <img className="iv2-card-img" src={image} alt="" loading="lazy" />
                ) : (
                  <div className="iv2-card-img ph">{(title || '?')[0]}</div>
                )}
                <div className="iv2-card-info">
                  <p className="iv2-card-title">{title}</p>
                  {price ? <p className="iv2-card-price">${price}</p> : null}
                  <p className="iv2-card-store">{job.store_slug}</p>
                  {job.flags_json && job.flags_json !== '[]' ? <span style={flagDot(job.lane)} title={job.lane} /> : null}
                </div>
              </article>
            );
          })}
        </div>

        {/* Product panel (two-pane on desktop, pushed on mobile) */}
        {openJob ? (
          <V2Panel
            job={openJob}
            display={jobDisplay(openJob)}
            onClose={() => setOpenJob(null)}
            onPrev={() => stepPanel(-1)}
            onNext={() => stepPanel(1)}
            index={jobs.findIndex((j) => j.id === openJob.id)}
            total={jobs.length}
          />
        ) : null}
      </div>

      {/* Approve bar */}
      {selected.size > 0 && !openJob ? (
        <div className="iv2-approve-bar">
          <strong>{selected.size} selected</strong>
          <button className="ui-btn solid" type="button" disabled={busy} onClick={approveSelected}>
            Approve {selected.size} → Shopify drafts
          </button>
          <button className="ui-btn ghost" type="button" onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      ) : null}
    </div>
  );
}

function V2Panel({ job, display, onClose, onPrev, onNext, index, total }) {
  const { title, copy, payload, image } = display;
  const flags = (() => { try { return JSON.parse(job.flags_json || '[]'); } catch { return []; } })();
  const images = payload.images?.gallery || [];
  const [shot, setShot] = useState(0);
  const activeImg = images[shot]?.url || image;

  useEffect(() => setShot(0), [job.id]);

  return (
    <aside className="iv2-panel">
      <header className="iv2-panel-head">
        <button type="button" className="iv2-back" onClick={onClose}>
          <span aria-hidden>‹</span> Back
        </button>
        <span className="iv2-pos">{index + 1} / {total}</span>
        <div className="iv2-nav">
          <button type="button" onClick={onPrev} disabled={index <= 0}>←</button>
          <button type="button" onClick={onNext} disabled={index >= total - 1}>→</button>
        </div>
      </header>

      <div className="iv2-panel-body">
        {/* Images */}
        <div className="iv2-panel-images">
          {activeImg ? (
            <img className="iv2-panel-hero" src={activeImg} alt="" />
          ) : (
            <div className="iv2-panel-hero ph">{(title || '?')[0]}</div>
          )}
          {images.length > 1 ? (
            <div className="iv2-panel-strip">
              {images.map((img, i) => (
                <button
                  key={img.id || i}
                  type="button"
                  className={`iv2-thumb ${i === shot ? 'active' : ''}`}
                  onClick={() => setShot(i)}
                >
                  <img src={img.url || ''} alt="" loading="lazy" />
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {/* Details */}
        <div className="iv2-panel-details">
          <h2>{title}</h2>
          <dl className="iv2-dl">
            <div><dt>Store</dt><dd>{job.store_slug}</dd></div>
            <div><dt>Lane</dt><dd><span style={flagDot(job.lane)} />{job.lane}</dd></div>
            <div><dt>Confidence</dt><dd>{Math.round((job.confidence || 0) * 100)}%</dd></div>
            {copy.seo_title ? <div><dt>SEO Title</dt><dd>{copy.seo_title}</dd></div> : null}
            {copy.keyword_phrase ? <div><dt>Keywords</dt><dd>{copy.keyword_phrase}</dd></div> : null}
            {copy.brand_name ? <div><dt>Brand</dt><dd>{copy.brand_name}</dd></div> : null}
            {copy.description_tone ? <div><dt>Tone</dt><dd>{copy.description_tone}</dd></div> : null}
          </dl>

          {/* Description */}
          {copy.description_html ? (
            <div className="iv2-desc" dangerouslySetInnerHTML={{ __html: copy.description_html }} />
          ) : null}

          {/* Hooks */}
          {copy.hooks?.length ? (
            <div className="iv2-hooks">
              <p className="iv2-hooks-label">Alt hooks</p>
              {copy.hooks.map((h, i) => (
                <p key={i} className="iv2-hook"><strong>{h.tone}:</strong> {h.hook}</p>
              ))}
            </div>
          ) : null}

          {/* Flags */}
          {flags.length ? (
            <div className="iv2-flags">
              {flags.map((f, i) => (
                <p key={i} className={`iv2-flag ${f.type}`}>
                  <span style={flagDot(f.type === 'hard' ? 'failed' : 'check')} />
                  {f.message || f.code}
                </p>
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </aside>
  );
}

/**
 * Doubts stack — one question at a time with big tap answers.
 */
function DoubtStack({ store, onAnswered }) {
  const [doubts, setDoubts] = useState([]);
  const [busy, setBusy] = useState(false);
  const [remember, setRemember] = useState(true);

  useEffect(() => {
    const params = store ? `?store=${store}` : '';
    api(`/api/v2/doubts${params}`).then((b) => setDoubts(b.doubts || [])).catch(() => {});
  }, [store]);

  const current = doubts[0];
  if (!current) return <div className="iv2-doubts-empty"><p className="empty subtle">No open doubts.</p></div>;

  const options = (() => { try { return JSON.parse(current.options_json || '[]'); } catch { return []; } })();

  async function answer(text) {
    setBusy(true);
    try {
      await api(`/api/v2/doubts/${current.id}/answer`, {
        method: 'POST',
        body: { answer: text, remember },
      });
      setDoubts((d) => d.slice(1));
      onAnswered?.();
    } catch {}
    setBusy(false);
  }

  return (
    <div className="iv2-doubt-stack">
      <div className="iv2-doubt-card">
        <p className="iv2-doubt-store">{current.store_slug}</p>
        <h3 className="iv2-doubt-q">{current.question}</h3>
        <div className="iv2-doubt-options">
          {options.map((opt) => (
            <button key={opt} type="button" className="iv2-doubt-btn" disabled={busy} onClick={() => answer(opt)}>
              {opt}
            </button>
          ))}
        </div>
        <label className="iv2-doubt-remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          Remember this answer
        </label>
        <p className="iv2-doubt-remain">{doubts.length} remaining</p>
      </div>
    </div>
  );
}
