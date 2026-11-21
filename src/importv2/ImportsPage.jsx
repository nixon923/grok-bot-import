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
  ['all', 'All'],
  ['review', 'Review'],
  ['ready', 'Ready'],
  ['failed', 'Failed'],
  ['done', 'Done'],
];

// review = check + doubt in the DB
const REVIEW_DB_LANES = ['check', 'doubt'];

const LANE_COLORS = {
  all: 'var(--lane-all, #60a5fa)',
  review: 'var(--lane-review, #fbbf24)',
  ready: 'var(--lane-ready, #34d399)',
  check: 'var(--lane-check, #fbbf24)',
  doubt: 'var(--lane-doubt, #c084fc)',
  failed: 'var(--lane-failed, #f87171)',
  done: 'var(--lane-done, #94a3b8)',
  pushing: 'var(--lane-pushing, #38bdf8)',
};

function flagDot(lane) {
  const c = LANE_COLORS[lane] || '#777';
  return { display: 'inline-block', width: 6, height: 6, borderRadius: '50%', background: c, marginRight: 4 };
}

const FX_CNY_USD = 6.858;

function pipelineImgUrl(img, jobId) {
  if (!img) return '';
  return img.pipeline_url || (img.filename && jobId ? `/m/pipeline/${jobId}/${img.filename}` : '') || img.url || '';
}

function buildPanelImages(payload, jobId) {
  const out = [];
  const seen = new Set();
  const add = (url, meta = {}) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push({ url, ...meta });
  };
  for (const g of payload.generated_images || []) add(g.url, g);
  for (const img of payload.image_pipeline?.gallery || []) {
    add(pipelineImgUrl(img, jobId), img);
  }
  const supplier = Array.isArray(payload.images) ? payload.images : (payload.images?.gallery || []);
  for (const img of supplier) {
    const url = typeof img === 'string' ? img : img?.url;
    add(url, typeof img === 'object' ? img : {});
  }
  return out;
}

function reviewEconomics(payload, copy) {
  const costCny = Number(payload.cost_cny || payload.price_cny || payload.scraped?.cost_cny || 0);
  const cogsUsd = costCny > 0 ? costCny / FX_CNY_USD : null;
  const price = Number(copy.price || copy.sale_price || 0);
  const shipping = 7.99;
  let beroas = null;
  let cogsPct = null;
  if (cogsUsd > 0 && price > 0) {
    const gross = price + shipping;
    const fees = gross * 0.029 + 0.3;
    const net = gross - fees;
    const profit = net - cogsUsd;
    beroas = profit > 0 ? Math.round((net / profit) * 100) / 100 : null;
    cogsPct = Math.round((cogsUsd / gross) * 1000) / 10;
  }
  return { cogsUsd, price, beroas, cogsPct, weightG: payload.weight_g || payload.weightG };
}

function stageLabel(job) {
  const stage = job.stage || '';
  if (job.lane === 'pushing') return 'pushing';
  if (stage === 'queued') return 'fetching';
  if (stage === 'processed') {
    if (job.lane === 'ready') return 'ready';
    if (job.lane === 'done') return 'done';
    if (job.lane === 'failed') return 'failed';
    return job.lane || 'review';
  }
  if (stage === 'failed') return 'failed';
  if (stage === 'done') return 'done';
  return stage || job.lane || '—';
}

export function ImportsPage() {
  const [stores, setStores] = useState([]);
  const [store, setStore] = useState('');
  const [lane, setLane] = useState('review');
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
  const loadJobs = useRef(null);
  useEffect(() => {
    let stop = false;
    async function load() {
      try {
        const params = new URLSearchParams();
        if (store) params.set('store', store);
        if (lane === 'review') params.set('lane', 'review');
        else if (lane && lane !== 'all') params.set('lane', lane);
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
    loadJobs.current = load;
    return () => { stop = true; };
  }, [store, lane]);

  useEffect(() => {
    const active = jobs.some((j) => j.lane === 'pushing' || ['queued', 'processing', 'copy', 'cropping', 'fetching'].includes(j.stage));
    const ms = active ? 3000 : 8000;
    const timer = setInterval(() => loadJobs.current?.(), ms);
    return () => clearInterval(timer);
  }, [jobs]);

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
        if (e.key === 'ArrowLeft' || e.key === 'k' || e.key === 'K') { e.preventDefault(); stepPanel(-1); }
        if (e.key === 'ArrowRight' || e.key === 'j' || e.key === 'J') { e.preventDefault(); stepPanel(1); }
        if (e.key === 'a' || e.key === 'A') { e.preventDefault(); approveSelected([openJob.id]); }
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

  async function refreshOpenJob() {
    if (!openJob) return;
    try {
      const params = new URLSearchParams();
      if (store) params.set('store', store);
      params.set('limit', '50');
      const fresh = await api(`/api/v2/imports?${params}`);
      const freshJobs = fresh.jobs || [];
      setJobs(freshJobs);
      const refreshed = freshJobs.find((j) => j.id === openJob.id);
      if (refreshed) setOpenJob(refreshed);
    } catch {}
  }

  async function approveSelected(explicitIds) {
    const ids = Array.isArray(explicitIds) && explicitIds.length
      ? explicitIds
      : selected.size ? [...selected] : jobs.filter((_, i) => i === cursor).map((j) => j.id);
    const openIdx = openJob ? jobs.findIndex((j) => j.id === openJob.id) : -1;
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
      const freshJobs = fresh.jobs || [];
      setJobs(freshJobs);
      setSelected(new Set());
      // In the product view: auto-advance to the next product in this lane
      if (openJob && ids.includes(openJob.id)) {
        const stay = freshJobs.find((j) => j.id === openJob.id);
        setOpenJob(stay || freshJobs[Math.min(Math.max(openIdx, 0), freshJobs.length - 1)] || null);
      }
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
    const title = copy.title || payload.title_en || payload.title || job.title || 'Untitled';
    const price = copy.price || payload.price || '';
    const compareAt = copy.compare_at || '';
    const panelImages = buildPanelImages(payload, job.id);
    const image = panelImages[0]?.url || payload.image_url || job.image_url || '';
    return { title, price, compareAt, image, panelImages, copy, payload };
  }

  async function deleteJobs(ids) {
    if (!ids.length) return;
    const msg = ids.length === 1
      ? 'Delete this import? This cannot be undone.'
      : `Delete ${ids.length} imports? This cannot be undone.`;
    if (!window.confirm(msg)) return;
    setBusy(true);
    try {
      if (ids.length === 1) {
        await api(`/api/v2/imports/${ids[0]}`, { method: 'DELETE' });
      } else {
        await api('/api/v2/imports/bulk-delete', { method: 'POST', body: { ids } });
      }
      setNotice(`Deleted ${ids.length} import(s).`);
      if (openJob && ids.includes(openJob.id)) setOpenJob(null);
      await loadJobs.current?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // Merge check+doubt into review for display counts
  const displayCounts = { ...counts, review: (counts.check || 0) + (counts.doubt || 0) + (counts.processing || 0) };
  const storeOptions = [['', 'All'], ...stores.map((s) => [s.slug, s.name])];
  const laneOptions = LANES.map(([id, label]) => [id, `${label} ${displayCounts[id] || 0}`]);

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
            <em className="iv2-count">{displayCounts[id] || 0}</em>
          </Chip>
        ))}
      </div>

      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>

      <div className={`iv2-body ${openJob ? 'panel-open' : ''}`}>
        {/* Card grid (always visible) */}
        <div className="iv2-grid" ref={listRef}>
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
                  <p className="iv2-card-store">{job.store_slug} · {stageLabel(job)}</p>
                  {job.lane === 'pushing' ? <span className="iv2-pushing" title="Pushing to Shopify…">⏳</span> : null}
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
            onRefresh={refreshOpenJob}
            onApprove={() => approveSelected([openJob.id])}
            busy={busy}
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
          <button className="ui-btn ghost" type="button" disabled={busy} onClick={() => deleteJobs([...selected])}>Delete</button>
        </div>
      ) : null}
    </div>
  );
}

const REGEN_INIT = { loading: false, hint: '', versions: [], showHint: false };

function V2Panel({ job, display, onClose, onPrev, onNext, onRefresh, onApprove, busy, index, total }) {
  const { title, copy, payload, image, panelImages: initialImages } = display;
  const flags = (() => { try { return JSON.parse(job.flags_json || '[]'); } catch { return []; } })();
  const econ = reviewEconomics(payload, copy);
  const [panelImages, setPanelImages] = useState(initialImages || []);
  const [shot, setShot] = useState(0);
  const activeImg = panelImages[shot]?.url || image;
  const sizeChartHtml = payload.ai_size_chart_html || copy.size_chart_html || '';
  const sizeChartImg = payload.size_chart_image_url || payload.sizeChartImageUrl || '';

  // Copy tools state
  const [brandName, setBrandName] = useState(copy.brand_name || '');
  const [shuffling, setShuffling] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [regenImg, setRegenImg] = useState(false);
  const [regen, setRegen] = useState({
    title: { ...REGEN_INIT },
    description: { ...REGEN_INIT },
    seo_title: { ...REGEN_INIT },
  });

  useEffect(() => {
    setShot(0);
    setPanelImages(initialImages || buildPanelImages(payload, job.id));
    setBrandName(copy.brand_name || '');
    setRegen({ title: { ...REGEN_INIT }, description: { ...REGEN_INIT }, seo_title: { ...REGEN_INIT } });

    // Load saved versions for each field
    const fields = ['title', 'description', 'seo_title'];
    fields.forEach(async (field) => {
      try {
        const r = await api(`/api/v2/versions/${job.id}/${field}`);
        const vers = (r.versions || []).map((v) => ({ id: v.id, body: v.body, chosen: !!v.chosen }));
        if (vers.length) {
          setRegen((s) => ({ ...s, [field]: { ...s[field], versions: vers } }));
        }
      } catch {}
    });
  }, [job.id]);

  function getActiveBody(field) {
    const chosen = regen[field]?.versions.find((v) => v.chosen);
    if (chosen) return chosen.body;
    if (field === 'description') return copy.description_html || '';
    if (field === 'title') return copy.title || '';
    if (field === 'seo_title') return copy.seo_title || '';
    return '';
  }

  function patchRegen(field, patch) {
    setRegen((s) => ({ ...s, [field]: { ...s[field], ...patch } }));
  }

  async function doRegen(field) {
    patchRegen(field, { loading: true });
    try {
      const r = await api(`/api/v2/regen/${job.id}/field`, {
        method: 'POST',
        body: { field, hint: regen[field].hint },
      });
      patchRegen(field, {
        loading: false,
        versions: [{ id: r.version_id, body: r.body, chosen: true },
          ...regen[field].versions.map((v) => ({ ...v, chosen: false }))].slice(0, 5),
      });
      onRefresh?.();
    } catch {
      patchRegen(field, { loading: false });
    }
  }

  async function chooseVersion(field, versionId) {
    try {
      await api(`/api/v2/regen/${job.id}/choose`, { method: 'POST', body: { version_id: versionId, field } });
      patchRegen(field, { versions: regen[field].versions.map((v) => ({ ...v, chosen: v.id === versionId })) });
      onRefresh?.();
    } catch {}
  }

  async function expandHook(tone) {
    patchRegen('description', { loading: true });
    try {
      const r = await api(`/api/v2/regen/${job.id}/tone`, { method: 'POST', body: { tone } });
      await api(`/api/v2/tone-choice/${job.id}`, { method: 'POST', body: { tone } });
      patchRegen('description', {
        loading: false,
        versions: [{ id: r.version_id, body: r.body, chosen: true },
          ...regen.description.versions.map((v) => ({ ...v, chosen: false }))].slice(0, 5),
      });
      onRefresh?.();
    } catch {
      patchRegen('description', { loading: false });
    }
  }

  async function doRegenImage() {
    setRegenImg(true);
    try {
      const r = await api(`/api/v2/regen/${job.id}/image`, { method: 'POST' });
      if (r.url) {
        const newImg = { id: r.token, url: r.url, mock: r.mock };
        setPanelImages((imgs) => [newImg, ...imgs]);
        setShot(0);
      }
    } catch {}
    setRegenImg(false);
  }

  async function doShuffle() {
    setShuffling(true);
    try {
      const r = await api(`/api/v2/shuffle-brand/${job.id}`, { method: 'POST' });
      setBrandName(r.brand_name);
      onRefresh?.();
    } catch {}
    setShuffling(false);
  }

  async function doRetry() {
    setRetrying(true);
    try {
      const pipelineFailed = job.stage === 'failed' && !job.shopify_push_error;
      if (pipelineFailed || job.lane === 'doubt') {
        await api(`/api/v2/reprocess/${job.id}`, { method: 'POST' });
      } else {
        await api(`/api/v2/retry/${job.id}`, { method: 'POST' });
      }
      onRefresh?.();
    } catch {}
    setRetrying(false);
  }

  async function doDelete() {
    if (!window.confirm('Delete this import? This cannot be undone.')) return;
    try {
      await api(`/api/v2/imports/${job.id}`, { method: 'DELETE' });
      onClose();
      onRefresh?.();
    } catch {}
  }

  return (
    <section className="iv2-panel" aria-label="Product review">
      <header className="iv2-panel-head">
        <button type="button" className="iv2-back" onClick={onClose}>
          <span aria-hidden>‹</span> Back
        </button>
        <span className="iv2-pos">{index + 1} / {total}</span>
        {onApprove && job.lane !== 'done' && job.lane !== 'pushing' ? (
          <button type="button" className="ui-btn solid iv2-panel-approve" disabled={busy} onClick={onApprove} title="Approve → Shopify draft (A)">
            Approve
          </button>
        ) : null}
        <button type="button" className="ui-btn ghost iv2-panel-delete" onClick={doDelete} title="Delete import">Delete</button>
        <span className="iv2-stage-chip">{stageLabel(job)}</span>
        <div className="iv2-nav">
          <button type="button" onClick={onPrev} disabled={index <= 0}>←</button>
          <button type="button" onClick={onNext} disabled={index >= total - 1}>→</button>
        </div>
      </header>

      <div className="iv2-panel-body iv2-panel-shopify">
        {/* Images */}
        <div className="iv2-panel-images">
          {activeImg ? (
            <img className="iv2-panel-hero" src={activeImg} alt="" />
          ) : (
            <div className="iv2-panel-hero ph">{(title || '?')[0]}</div>
          )}
          <div className="iv2-panel-img-actions">
            <button type="button" className="iv2-regen-btn" disabled={regenImg} onClick={doRegenImage} title="Regenerate image">
              {regenImg ? '…' : '↺ Regen image'}
            </button>
            {panelImages[shot]?.mock ? <span className="iv2-mock-label">(mock)</span> : null}
          </div>
          {panelImages.length > 1 ? (
            <div className="iv2-panel-strip">
              {panelImages.map((img, i) => (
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
          {/* Pipeline image review: kept + dropped strips */}
          <PipelineImageStrips jobId={job.id} pipeline={payload.image_pipeline} onRefresh={onRefresh} onReprocess={() => doRetry()} />
        </div>

        {/* Details */}
        <div className="iv2-panel-details">
          <h2>{getActiveBody('title') || title}</h2>
          <dl className="iv2-dl">
            <div><dt>Store</dt><dd>{job.store_slug}</dd></div>
            <div><dt>Lane</dt><dd><span style={flagDot(job.lane)} />{job.lane}</dd></div>
            <div><dt>Confidence</dt><dd>{Math.round((job.confidence || 0) * 100)}%</dd></div>
            {copy.keyword_phrase ? <div><dt>Keywords</dt><dd>{copy.keyword_phrase}</dd></div> : null}
            {econ.cogsUsd != null ? <div><dt>COGS</dt><dd>${econ.cogsUsd.toFixed(2)}{econ.cogsPct != null ? ` (${econ.cogsPct}%)` : ''}</dd></div> : null}
            {econ.price > 0 ? <div><dt>Price</dt><dd>${econ.price.toFixed(2)}</dd></div> : null}
            {econ.beroas != null ? <div><dt>BEROAS</dt><dd>{econ.beroas}</dd></div> : null}
            {econ.weightG ? <div><dt>Weight</dt><dd>{econ.weightG}g</dd></div> : null}
          </dl>
          {sizeChartHtml ? (
            <div className="iv2-size-chart-preview">
              <p className="iv2-copy-label">Size chart</p>
              <div dangerouslySetInnerHTML={{ __html: sizeChartHtml }} />
            </div>
          ) : sizeChartImg ? (
            <div className="iv2-size-chart-preview">
              <p className="iv2-copy-label">Size chart image</p>
              <img src={sizeChartImg} alt="Size chart" className="iv2-size-chart-img" loading="lazy" />
              <button type="button" className="ui-btn ghost" onClick={doRetry}>Retry extraction</button>
            </div>
          ) : null}
          <ColourRenames job={job} payload={payload} onRefresh={onRefresh} />

          {/* Copy tools */}
          <div className="iv2-copy-tools">
            {/* Brand + Shuffle */}
            <div className="iv2-brand-row">
              <span className="iv2-copy-label">Brand</span>
              <strong className="iv2-brand-name">{brandName}</strong>
              <button type="button" className="iv2-regen-btn" disabled={shuffling} onClick={doShuffle} title="Shuffle brand">
                {shuffling ? '…' : '↺'}
              </button>
            </div>

            {/* Title */}
            <RegenField
              label="Title"
              value={getActiveBody('title')}
              state={regen.title}
              onRegen={() => doRegen('title')}
              onHint={(h) => patchRegen('title', { hint: h })}
              onToggleHint={() => patchRegen('title', { showHint: !regen.title.showHint })}
              onChoose={(id) => chooseVersion('title', id)}
            />

            {/* Description + hook expand */}
            <RegenField
              label="Description"
              value={getActiveBody('description')}
              isHtml
              state={regen.description}
              onRegen={() => doRegen('description')}
              onHint={(h) => patchRegen('description', { hint: h })}
              onToggleHint={() => patchRegen('description', { showHint: !regen.description.showHint })}
              onChoose={(id) => chooseVersion('description', id)}
            />
            {copy.hooks?.length ? (
              <div className="iv2-hook-row">
                <span className="iv2-copy-label">Expand</span>
                {copy.hooks.map((h) => (
                  <button key={h.tone} type="button" className="iv2-hook-btn"
                    disabled={regen.description.loading}
                    onClick={() => expandHook(h.tone)}>
                    {h.tone}
                  </button>
                ))}
              </div>
            ) : null}

            {/* SEO Title */}
            <RegenField
              label="SEO Title"
              value={getActiveBody('seo_title')}
              state={regen.seo_title}
              onRegen={() => doRegen('seo_title')}
              onHint={(h) => patchRegen('seo_title', { hint: h })}
              onToggleHint={() => patchRegen('seo_title', { showHint: !regen.seo_title.showHint })}
              onChoose={(id) => chooseVersion('seo_title', id)}
            />

            {/* Retry on failed / Re-run on doubt */}
            {(job.lane === 'failed' || job.lane === 'doubt') ? (
              <div className="iv2-retry-row">
                {job.shopify_push_error ? (
                  <p className="iv2-push-error">{job.shopify_push_error}</p>
                ) : null}
                <button type="button" className="ui-btn solid iv2-retry-btn" disabled={retrying} onClick={doRetry}>
                  {retrying ? 'Re-running…' : job.lane === 'failed' ? 'Retry → Shopify' : 'Re-run pipeline'}
                </button>
              </div>
            ) : null}
          </div>

          {/* Inline doubts + flags */}
          <PanelDoubts jobId={job.id} onResolved={() => {
            onRefresh?.();
          }} />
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
    </section>
  );
}

function ColourRenames({ job, payload, onRefresh }) {
  const colours = payload._cleanedColours || [];
  const chips = payload.learned_chips || [];
  const [drafts, setDrafts] = useState(colours);
  useEffect(() => { setDrafts(colours); }, [job.id, colours.join('|')]);
  if (!colours.length) return null;

  async function commit(index, raw) {
    const before = colours[index];
    const after = String(raw ?? drafts[index] ?? '').trim();
    if (!before || !after || before === after) return;
    try {
      await api(`/api/v2/jobs/${job.id}/images`, {
        method: 'POST',
        body: { action: 'rename_variant', before, after },
      });
      onRefresh?.();
    } catch { /* keep the draft */ }
  }

  return (
    <div className="iv2-colours">
      <span className="iv2-copy-label">Colours</span>
      {colours.map((name, i) => {
        const learned = chips.some((c) => c.kind === 'variant_rename' && (c.to === name || c.from === name));
        return (
          <label key={`${name}-${i}`} className="iv2-colour-row">
            <input
              value={drafts[i] ?? name}
              onChange={(e) => setDrafts((rows) => rows.map((row, j) => (j === i ? e.target.value : row)))}
              onBlur={(e) => commit(i, e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            />
            {learned ? <span className="iv2-learned-chip">learned</span> : null}
          </label>
        );
      })}
    </div>
  );
}

function RegenField({ label, value, isHtml, state, onRegen, onHint, onToggleHint, onChoose }) {
  return (
    <div className="iv2-copy-field">
      <div className="iv2-copy-field-head">
        <span className="iv2-copy-label">{label}</span>
        <button type="button" className="iv2-regen-btn" disabled={state.loading} onClick={onRegen}>
          {state.loading ? '…' : '↺'}
        </button>
        <button type="button" className="iv2-hint-toggle" onClick={onToggleHint}>hint</button>
      </div>
      {state.showHint ? (
        <input
          type="text"
          className="iv2-hint-input"
          placeholder="Optional hint…"
          value={state.hint}
          onChange={(e) => onHint(e.target.value)}
        />
      ) : null}
      <div className="iv2-copy-value">
        {isHtml
          ? <div dangerouslySetInnerHTML={{ __html: value }} />
          : <span>{value}</span>}
      </div>
      {state.versions.length > 0 ? (
        <div className="iv2-versions">
          {state.versions.map((v, i) => (
            <button
              key={v.id}
              type="button"
              className={`iv2-version-btn ${v.chosen ? 'chosen' : ''}`}
              onClick={() => onChoose(v.id)}
            >
              v{i + 1}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Inline doubt chips — shown in the product panel instead of a separate stack.
 */
function PanelDoubts({ jobId, onResolved }) {
  const [doubts, setDoubts] = useState([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api(`/api/v2/doubts?job=${jobId}`).then((b) => {
      setDoubts((b.doubts || []).filter((d) => d.intake_job_id === jobId));
    }).catch(() => {});
  }, [jobId]);

  if (!doubts.length) return null;

  async function answer(doubt, text) {
    setBusy(true);
    try {
      await api(`/api/v2/doubts/${doubt.id}/answer`, {
        method: 'POST', body: { answer: text, remember: true },
      });
      setDoubts((d) => d.filter((dd) => dd.id !== doubt.id));
      onResolved?.();
    } catch {}
    setBusy(false);
  }

  return (
    <div className="iv2-panel-doubts">
      {doubts.map((d) => {
        const options = (() => { try { return JSON.parse(d.options_json || '[]'); } catch { return []; } })();
        return (
          <div key={d.id} className="iv2-panel-doubt-row">
            <span className="iv2-panel-doubt-q">{d.question}</span>
            <span className="iv2-panel-doubt-opts">
              {options.map((opt) => (
                <button key={opt} type="button" className="iv2-panel-doubt-btn" disabled={busy}
                  onClick={() => answer(d, opt)}>{opt}</button>
              ))}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Doubts stack — one question at a time with big tap answers (legacy, kept for reference).
 */
function DoubtStack({ store, onAnswered }) {
  const [doubts, setDoubts] = useState([]);
  const [busy, setBusy] = useState(false);
  const [remember, setRemember] = useState(true);
  const [typed, setTyped] = useState('');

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
      setTyped('');
      onAnswered?.();
    } catch {}
    setBusy(false);
  }

  return (
    <div className="iv2-doubt-stack">
      <div className="iv2-doubt-card">
        {current.product_image ? (
          <img className="iv2-doubt-img" src={current.product_image} alt="" />
        ) : null}
        {current.product_title ? (
          <p className="iv2-doubt-title">{current.product_title}</p>
        ) : null}
        <p className="iv2-doubt-store">{current.store_slug}</p>
        <h3 className="iv2-doubt-q">{current.question}</h3>
        <div className="iv2-doubt-options">
          {options.map((opt) => (
            <button key={opt} type="button" className="iv2-doubt-btn" disabled={busy} onClick={() => answer(opt)}>
              {opt}
            </button>
          ))}
        </div>
        <form
          className="iv2-doubt-answer"
          onSubmit={(e) => { e.preventDefault(); if (typed.trim()) answer(typed.trim()); }}
        >
          <input
            className="iv2-doubt-input"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="Or type your answer"
            disabled={busy}
          />
          <button type="submit" className="iv2-doubt-send" disabled={busy || !typed.trim()}>Send</button>
        </form>
        <label className="iv2-doubt-remember">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          Remember this answer
        </label>
        <p className="iv2-doubt-remain">{doubts.length} remaining</p>
      </div>
    </div>
  );
}

// ── Pipeline image strips (kept / dropped) ────────────────────────────────

const REASON_LABELS = {
  chinese_text: 'Chinese text', other_text_or_logo: 'Text/Logo', other_brand_logo: 'Brand logo',
  low_quality: 'Low quality', text_graphic: 'Text graphic', collage: 'Collage', packaging: 'Packaging',
  other: 'Other type', too_small: 'Too small', fetch_failed: 'Failed to fetch',
  manual_drop: 'Dropped', exact_dupe_of: 'Duplicate', cant_frame: "Can't frame", low_res_after_crop: 'Low res', crop_failed: 'Crop failed',
};

function PipelineImageStrips({ jobId, pipeline, onRefresh, onReprocess }) {
  const [showDropped, setShowDropped] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!pipeline || !pipeline.gallery?.length) return null;

  const gallery = pipeline.gallery || [];
  const dropped = pipeline.dropped || [];

  async function imageAction(action, imageId) {
    setBusy(true);
    try {
      await api(`/api/v2/jobs/${jobId}/images`, {
        method: 'POST', body: { action, imageId },
      });
      onRefresh?.();
    } catch { /* ignore */ }
    setBusy(false);
  }

  async function switchShape(shape) {
    setBusy(true);
    try {
      await api(`/api/v2/jobs/${jobId}/images`, {
        method: 'POST', body: { action: 'shape', shape },
      });
      onRefresh?.();
    } catch { /* ignore */ }
    setBusy(false);
  }

  const currentShape = pipeline.shape || '4:5';
  const SHAPES = ['1:1', '4:5', '2:3', '3:4'];

  return (
    <div className="iv2-pipeline-strips">
      <div className="iv2-strip-header">
        Kept ({gallery.length})
        <span className="iv2-shape-picker" style={{ marginLeft: 12 }}>
          {SHAPES.map((s) => (
            <button key={s} type="button" disabled={busy}
              className={`iv2-shape-btn ${s === currentShape ? 'active' : ''}`}
              onClick={() => switchShape(s)} title={`${s} shape`}>
              {s}
            </button>
          ))}
          {pipeline.shape_reason && <span className="iv2-shape-reason" title={pipeline.shape_reason}>ℹ</span>}
        </span>
      </div>
      <div className="iv2-pipeline-kept">
        {gallery.map((img, i) => (
          <div key={img.id} className="iv2-pipeline-thumb">
            {pipelineImgUrl(img, jobId) ? <img src={pipelineImgUrl(img, jobId)} alt={img.alt || ''} loading="lazy" />
              : img.url ? <img src={img.url} alt={img.alt || ''} loading="lazy" referrerPolicy="no-referrer" />
              : <div className="iv2-pipeline-ph" />}
            <div className="iv2-pipeline-meta">
              {i === 0 && <span className="iv2-hero-star" title="Hero">★</span>}
              <span className="iv2-type-chip">{img.type}</span>
              {img.view && img.view !== 'na' && <span className="iv2-view-chip">{img.view}</span>}
            </div>
            <div className="iv2-pipeline-actions">
              {i > 0 && <button type="button" disabled={busy} onClick={() => imageAction('hero', img.id)} title="Make hero">★</button>}
              <button type="button" disabled={busy} onClick={() => imageAction('drop', img.id)} title="Drop">✕</button>
            </div>
          </div>
        ))}
      </div>
      {dropped.length > 0 && (
        <>
          <button type="button" className="iv2-strip-toggle" onClick={() => setShowDropped(!showDropped)}>
            {showDropped ? '▾' : '▸'} Dropped ({dropped.length})
          </button>
          {showDropped && (
            <div className="iv2-pipeline-dropped">
              {dropped.map((img) => (
                <div key={img.id} className="iv2-pipeline-thumb dropped">
                  {pipelineImgUrl(img, jobId) ? <img src={pipelineImgUrl(img, jobId)} alt="" loading="lazy" />
                    : img.url ? <img src={img.url} alt="" loading="lazy" referrerPolicy="no-referrer" />
                    : <div className="iv2-pipeline-ph" />}
                  {(() => { const r = img.reason || img.drop_reason || ''; const k = String(r).split(':')[0]; return <span className="iv2-reason-chip" title={r}>{REASON_LABELS[k] || k || 'Dropped'}</span>; })()}
                  <button type="button" disabled={busy} onClick={() => imageAction('keep', img.id)} title="Keep">+</button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
