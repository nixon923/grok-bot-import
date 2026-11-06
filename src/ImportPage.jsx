import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { money, when } from './format.js';
import { Banner } from './ui.jsx';

const SAMPLES = [
  {
    id: 'jacket',
    label: 'Adler House · winter jacket',
    body: {
      store: 'adler-house',
      supplier_url: 'https://detail.1688.com/offer/10001.html',
      supplier_image_url: '/placeholders/jacket.svg',
      cost_cny: 45,
      currency: 'CNY',
      keyword_title: "Women's Fleeced Hooded Cinched Waterproof Winter Jacket",
      variant_map: { Color: ['Black', 'Gray'], Size: ['S', 'M', 'L'] },
      aspect_ratio: '1:1',
      margin_pct: 55,
      keyword_volume: 12000,
      trend_score: 0.8,
      notes: 'Sample intake for the US shop.',
    },
  },
  {
    id: 'cushion',
    label: 'Adler House · linen cushion',
    body: {
      store: 'adler-house',
      supplier_url: 'https://detail.1688.com/offer/10002.html',
      supplier_image_url: '/placeholders/cushion.svg',
      cost_cny: 18,
      currency: 'CNY',
      keyword_title: 'Stonewashed Linen Cushion Cover',
      variant_map: { Color: ['Stone', 'Olive'] },
      aspect_ratio: '1:1',
      margin_pct: 55,
      keyword_volume: 2400,
      trend_score: 0.4,
      category: 'Home',
      notes: 'Home piece in a fashion shop. Category override: Home.',
    },
  },
  {
    id: 'knit',
    label: 'Adler Bay · wool sweater',
    body: {
      store: 'adler-bay',
      supplier_url: 'https://detail.1688.com/offer/10003.html',
      supplier_image_url: '/placeholders/knit.svg',
      cost_cny: 38,
      currency: 'CNY',
      keyword_title: "Women's Wool Blend Crewneck Sweater",
      variant_map: { Color: ['Black', 'Gray'], Size: ['S', 'M', 'L'] },
      aspect_ratio: '1:1',
      margin_pct: 55,
      keyword_volume: 8000,
      trend_score: 0.62,
      notes: 'Sample for the UK shop. The desk should say jumper, not sweater.',
    },
  },
];

const FILTERS = ['candidate', 'approved', 'generating', 'published', 'failed', 'rejected', 'all'];

export function ImportPage() {
  const [rows, setRows] = useState(null);
  const [counts, setCounts] = useState({});
  const [stores, setStores] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [storeFilter, setStoreFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('candidate');
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState('review');
  const [cursorId, setCursorId] = useState(null);

  async function reload() {
    const params = new URLSearchParams();
    if (statusFilter !== 'all') params.set('status', statusFilter);
    if (storeFilter !== 'all') params.set('store', storeFilter);
    const data = await api(`/api/candidates?${params}`);
    setRows(data.candidates);
    setCounts(data.counts || {});
    return data.candidates;
  }

  useEffect(() => {
    let stop = false;
    async function loadStores() {
      while (!stop) {
        try {
          const data = await api('/api/stores');
          if (!stop) setStores(data.stores);
          return;
        } catch (err) {
          if (!stop) setError(err.message);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    }
    loadStores();
    return () => {
      stop = true;
    };
  }, []);

  useEffect(() => {
    setCursorId(null);
  }, [storeFilter, statusFilter, query]);

  useEffect(() => {
    let stop = false;
    let timer;
    async function tick() {
      try {
        const params = new URLSearchParams();
        if (statusFilter !== 'all') params.set('status', statusFilter);
        if (storeFilter !== 'all') params.set('store', storeFilter);
        const data = await api(`/api/candidates?${params}`);
        if (stop) return;
        setRows(data.candidates);
        setCounts(data.counts || {});
        const live = data.candidates.some((row) =>
          row.status === 'generating' || ['queued', 'running'].includes(row.latest_job?.status));
        timer = setTimeout(tick, live ? 1000 : 4000);
      } catch (err) {
        if (stop) return;
        setError(err.message);
        timer = setTimeout(tick, 4000);
      }
    }
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [storeFilter, statusFilter]);

  const visible = useMemo(() => {
    const list = (rows || []).filter((row) => {
      if (!query) return true;
      return `${row.keyword_title} ${row.notes}`.toLowerCase().includes(query.toLowerCase());
    });
    return list.slice().sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
  }, [rows, query]);

  const current = visible.find((row) => row.id === cursorId) || visible[0] || null;

  async function act(id, run) {
    setBusy(id);
    setError('');
    try {
      await run();
      await reload();
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setBusy('');
    }
  }

  function neighbor(id, delta) {
    const ids = visible.map((row) => row.id);
    const pos = ids.indexOf(id);
    if (pos < 0) return visible[0]?.id || null;
    return ids[pos + delta] || null;
  }

  async function decide(id, path) {
    const nextId = neighbor(id, 1) || neighbor(id, -1);
    try {
      await act(id, () => api(path, { method: 'POST' }));
      setCursorId(nextId);
    } catch {
      setCursorId(id);
    }
  }

  async function runJob(id) {
    const nextId = neighbor(id, 1) || neighbor(id, -1);
    try {
      await act(id, () => api('/api/jobs', { method: 'POST', body: { candidate_id: id } }));
      setCursorId(nextId);
    } catch {
      setCursorId(id);
    }
  }

  function skip(delta) {
    if (!current) return;
    const ids = visible.map((row) => row.id);
    const pos = Math.max(0, ids.indexOf(current.id));
    const next = visible[(pos + delta + visible.length) % visible.length];
    if (next) setCursorId(next.id);
  }

  return (
    <div className={mode === 'review' ? 'import-review' : ''}>
      <header className="page-head tight">
        <div>
          <p className="kicker">01 — Review</p>
          <h1>Import</h1>
          <p className="deck">You decide. Bots use the API. Swipe right or press Y for yes, swipe left or press N for no.</p>
        </div>
        <div className="head-tools">
          <p className="remain" aria-live="polite">{rows ? `${visible.length} left` : '…'}</p>
          <details className="menu">
            <summary className="btn ghost">Sample</summary>
            <div>
              {SAMPLES.map((sample) => (
                <button
                  key={sample.id}
                  type="button"
                  disabled={busy === 'sample'}
                  onClick={() => act('sample', async () => {
                    const created = await api('/api/candidates', { method: 'POST', body: sample.body });
                    setStoreFilter('all');
                    setStatusFilter('candidate');
                    setQuery('');
                    setMode('review');
                    setCursorId(created.id);
                  })}
                >
                  {sample.label}
                </button>
              ))}
            </div>
          </details>
        </div>
      </header>

      <Banner>{error}</Banner>

      <div className="toolbar">
        <div className="filters" role="tablist" aria-label="Shop">
          <button type="button" className={storeFilter === 'all' ? 'on' : ''} onClick={() => setStoreFilter('all')}>All shops</button>
          {stores.map((store) => (
            <button
              key={store.slug}
              type="button"
              className={storeFilter === store.slug ? 'on' : ''}
              onClick={() => setStoreFilter(store.slug)}
            >
              {store.name}
            </button>
          ))}
        </div>
        <div className="filters mode-toggle" role="tablist" aria-label="Layout">
          <button type="button" className={mode === 'review' ? 'on' : ''} onClick={() => setMode('review')}>One by one</button>
          <button type="button" className={mode === 'list' ? 'on' : ''} onClick={() => setMode('list')}>List</button>
        </div>
      </div>
      <div className="filters status-row">
        {FILTERS.map((status) => (
          <button
            key={status}
            type="button"
            className={statusFilter === status ? 'on' : ''}
            onClick={() => setStatusFilter(status)}
          >
            {status} {counts[status] || 0}
          </button>
        ))}
      </div>
      <label className="search">
        <span className="sr">Search titles</span>
        <input
          value={query}
          placeholder="Search titles"
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>

      {rows === null ? <p className="muted">Loading the queue…</p> : null}
      {rows && visible.length === 0 ? (
        <div className="empty">
          <h2>{statusFilter === 'candidate' ? 'Nothing waiting for a yes or no.' : 'Nothing in this view.'}</h2>
          <p>Drop in a sample, or have a bot <span className="mono">POST /bot/v1/candidates</span>. This page is for you. Bots never use it.</p>
        </div>
      ) : null}

      {mode === 'review' && current ? (
        <ReviewCard
          row={current}
          index={visible.findIndex((row) => row.id === current.id)}
          total={visible.length}
          busy={busy === current.id}
          onDecide={decide}
          onSkip={skip}
          onRun={() => runJob(current.id)}
        />
      ) : null}

      {mode === 'list' && visible.length > 0 ? (
        <div className="compact-list">
          {visible.map((row) => (
            <CompactRow
              key={row.id}
              row={row}
              busy={busy === row.id}
              onOpen={() => {
                setCursorId(row.id);
                setMode('review');
              }}
              onDecide={decide}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ReviewCard({ row, index, total, busy, onDecide, onSkip, onRun }) {
  const start = useRef(null);
  const showYes = ['candidate', 'rejected', 'failed'].includes(row.status);
  const showNo = ['candidate', 'approved', 'failed'].includes(row.status);
  const showRun = ['approved', 'failed', 'published'].includes(row.status);
  const yesLabel = row.status === 'candidate' ? 'Yes' : 'Restore';

  useEffect(() => {
    function onKey(event) {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
      if ((event.key === 'y' || event.key === 'Y') && showYes) {
        event.preventDefault();
        onDecide(row.id, `/api/candidates/${row.id}/approve`);
      } else if ((event.key === 'n' || event.key === 'N') && showNo) {
        event.preventDefault();
        onDecide(row.id, `/api/candidates/${row.id}/reject`);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        onSkip(1);
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        onSkip(-1);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [row.id, showYes, showNo, onDecide, onSkip]);

  function onTouchStart(event) {
    const touch = event.changedTouches[0];
    start.current = { x: touch.clientX, y: touch.clientY };
  }

  function onTouchEnd(event) {
    if (!start.current || busy) return;
    const touch = event.changedTouches[0];
    const dx = touch.clientX - start.current.x;
    const dy = touch.clientY - start.current.y;
    start.current = null;
    if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy)) return;
    if (dx > 0 && showYes) onDecide(row.id, `/api/candidates/${row.id}/approve`);
    else if (dx < 0 && showNo) onDecide(row.id, `/api/candidates/${row.id}/reject`);
    else onSkip(dx < 0 ? 1 : -1);
  }

  return (
    <article
      className="review"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      <Photo row={row} />
      <div className="review-copy">
        <div className="row">
          <span className="store-badge">{row.store_name || row.store}</span>
          <span className="pill" data-status={row.status}>{row.status}</span>
        </div>
        <p className="meta">{index + 1} of {total} · {row.market} · {row.language}</p>
        <h2>{row.keyword_title}</h2>
        <div className="stat-row">
          <Stat label="Cost" value={row.cost_cny ? `${row.currency} ${Number(row.cost_cny).toFixed(2)}` : null} />
          <Stat label="Margin" value={row.margin_pct != null ? `${row.margin_pct}%` : null} />
          <Stat label="Retail" value={row.pricing ? money(row.pricing.currency_symbol, row.pricing.retail) : null} />
          <Stat label="Volume" value={row.keyword_volume ? row.keyword_volume.toLocaleString() : null} />
          <Stat label="Trend" value={row.trend_score != null ? Number(row.trend_score).toFixed(2) : null} />
        </div>
        {row.category ? <p className="meta">{row.category}</p> : null}
        {!row.shopify_connected && showRun ? <p className="hint">No Shopify token on this shop yet. Yes still records the decision.</p> : null}
        {row.latest_job?.error ? <p className="banner bad">{row.latest_job.error}</p> : null}
        {row.latest_job?.result?.copy?.chosen_title ? (
          <p className="chosen">Desk title: {row.latest_job.result.copy.chosen_title}</p>
        ) : null}
        <div className="review-actions">
          {showYes ? (
            <button className="btn yes" type="button" disabled={busy} onClick={() => onDecide(row.id, `/api/candidates/${row.id}/approve`)}>
              {yesLabel}
            </button>
          ) : null}
          {showNo ? (
            <button className="btn no" type="button" disabled={busy} onClick={() => onDecide(row.id, `/api/candidates/${row.id}/reject`)}>
              No
            </button>
          ) : null}
          {row.status === 'generating' ? (
            <button className="btn" type="button" disabled>Working…</button>
          ) : null}
          {showRun ? (
            <button className="btn" type="button" disabled={busy} onClick={() => onRun()}>
              {row.status === 'published' ? 'Push another draft' : 'Generate & push'}
            </button>
          ) : null}
        </div>
        <p className="hint">Arrows skip without deciding. <a href={row.supplier_url} target="_blank" rel="noreferrer">Supplier</a></p>
        {row.latest_job ? (
          <details>
            <summary>Job {row.latest_job.id} · {row.latest_job.status} · {when(row.latest_job.updated_at)}</summary>
            <pre className="log">{(row.latest_job.logs || []).map((line) => `${line.t.slice(11, 19)}  ${line.message}`).join('\n')}</pre>
          </details>
        ) : null}
      </div>
    </article>
  );
}

function CompactRow({ row, busy, onOpen, onDecide }) {
  const showYes = ['candidate', 'rejected', 'failed'].includes(row.status);
  const showNo = ['candidate', 'approved', 'failed'].includes(row.status);
  return (
    <article className="compact-row">
      <button className="shot-btn" type="button" onClick={onOpen}>
        <Photo row={row} compact />
      </button>
      <button className="compact-main" type="button" onClick={onOpen}>
        <strong>{row.keyword_title}</strong>
        <span>{row.store_name} · {row.status}{row.keyword_volume ? ` · vol ${row.keyword_volume.toLocaleString()}` : ''}</span>
      </button>
      <div className="compact-actions">
        {showYes ? (
          <button className="btn yes" type="button" disabled={busy} onClick={() => onDecide(row.id, `/api/candidates/${row.id}/approve`)}>Yes</button>
        ) : null}
        {showNo ? (
          <button className="btn no" type="button" disabled={busy} onClick={() => onDecide(row.id, `/api/candidates/${row.id}/reject`)}>No</button>
        ) : null}
      </div>
    </article>
  );
}

function Photo({ row, compact }) {
  const [broken, setBroken] = useState(false);
  if (row.supplier_image_url && !broken) {
    return (
      <img
        className={compact ? 'shot tiny' : 'review-photo'}
        src={row.supplier_image_url}
        alt={row.keyword_title}
        onError={() => setBroken(true)}
      />
    );
  }
  return <div className={compact ? 'ph tiny' : 'ph review-photo'} aria-hidden="true">{(row.store_name || 'M').slice(0, 1)}</div>;
}

function Stat({ label, value }) {
  if (value == null || value === '') return null;
  return (
    <div className="stat">
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}
