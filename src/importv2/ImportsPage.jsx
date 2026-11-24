/**
 * Import v2 — Imports page.
 * Store tabs, lane chips with counts, 50-card batch grid, two-pane product view.
 * Keyboard: J/K move, X toggle, Enter open, A approve, Esc close panel.
 */
import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Banner, Chip, Tabs } from '../ui.jsx';
import { buildPanelImages, preserveShotIndex, pipelineImgUrl } from '../../server/importv2/panelImages.js';
import { queueReviewJobs, jobIsFlagged } from '../../server/importv2/reviewQueue.js';
import { sanitizeSizeChartHtml } from '../../server/importv2/sizeChart.js';
import { findCategory } from '../../server/importv2/categories.js';
import { clampCropBox } from '../../server/importv2/cropMath.js';
import { computeReviewEconomics } from '../../server/importv2/pipelineEconomics.js';

// Two-tab system: In Progress and Review
const TABS = [
  ['progress', 'In Progress'],
  ['review', 'Review'],
];

// review = check + doubt in the DB (kept for compat)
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

function reviewEconomics(payload, copy, priceOverride, store) {
  return computeReviewEconomics(payload, copy, priceOverride, store || {
    shipping_local: 0,
    market: 'US',
    cny_per_currency: 6.858,
  });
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
  const [tab, setTab] = useState('progress'); // 'progress' | 'review'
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
        // In Progress: all jobs not in done/check/doubt/ready lanes
        // Review: check + doubt + ready lanes
        if (tab === 'review') params.set('lane', 'review');
        // For 'progress' we load all and filter client-side to show non-done
        params.set('limit', '50');
        const body = await api(`/api/v2/imports?${params}`);
        if (!stop) {
          setJobs(body.jobs || []);
          setCursor(0);
          setSelected(new Set());
          setError('');
        }
      } catch (err) {
        // Only show persistent errors for user-initiated loads, not background polls
        if (!stop && err.message && !err.message.includes('not reachable')) setError(err.message);
      }
    }
    load();
    loadJobs.current = load;
    return () => { stop = true; };
  }, [store, tab]);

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

  const reviewQueue = queueReviewJobs(jobs);

  function stepPanel(delta) {
    if (!openJob) return;
    const idx = reviewQueue.findIndex((j) => j.id === openJob.id);
    const next = reviewQueue[idx + delta];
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
      if (tab === 'review') params.set('lane', 'review');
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

  // Auto-check ready cards in review tab
  useEffect(() => {
    if (tab === 'review' && jobs.length) {
      const readyIds = jobs.filter((j) => j.lane === 'ready').map((j) => j.id);
      if (readyIds.length) setSelected(new Set(readyIds));
    }
  }, [tab, jobs]);

  // Parse job payload for display
  function jobDisplay(job) {
    let payload = {};
    try { payload = JSON.parse(job.payload_json || '{}'); } catch {}
    const copy = payload.copy || {};
    const title = copy.title || payload.title_en || payload.title || job.title || 'Untitled';
    const price = copy.price || payload.price || '';
    const compareAt = copy.compare_at || '';
    const panelImages = buildPanelImages(payload, job.id);
    const supplierThumb =
      panelImages[0]?.url ||
      payload.image_url ||
      job.image_url ||
      (Array.isArray(payload.images) ? (typeof payload.images[0] === 'string' ? payload.images[0] : payload.images[0]?.url) : '') ||
      payload.hero_image_url ||
      payload.mainImage ||
      (Array.isArray(payload.mainImages) ? payload.mainImages[0] : '') ||
      '';
    return { title, price, compareAt, image: supplierThumb, panelImages, copy, payload };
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
  const reviewCount = (counts.check || 0) + (counts.doubt || 0) + (counts.ready || 0);
  const progressCount = (counts.processing || 0) + (counts.failed || 0);
  const storeOptions = [['', 'All'], ...stores.map((s) => [s.slug, s.name])];

  // Filter jobs by tab
  const REVIEW_LANE_SET = new Set(['check', 'doubt', 'ready']);
  const displayJobs = tab === 'review'
    ? queueReviewJobs(jobs)
    : jobs.filter((j) => !REVIEW_LANE_SET.has(j.lane) && j.lane !== 'done');

  return (
    <div className="iv2-page">
      {/* Store segmented control */}
      <div className="iv2-controls">
        <Tabs label="Store" value={store} options={storeOptions} onChange={setStore} />
      </div>

      {/* Two tabs: In Progress / Review */}
      <div className="iv2-lanes">
        {TABS.map(([id, label]) => {
          const count = id === 'review' ? reviewCount : progressCount;
          return (
            <Chip key={id} pressed={tab === id} onClick={() => setTab(id)}>
              <span style={flagDot(id === 'review' ? 'review' : 'all')} />
              {label}
              <em className="iv2-count">{count || 0}</em>
            </Chip>
          );
        })}
      </div>

      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>

      <div className={`iv2-body ${openJob ? 'panel-open' : ''}`}>
        {/* Card grid (always visible) */}
        <div className="iv2-grid" ref={listRef}>
          {!displayJobs.length ? <p className="empty subtle">No imports here.</p> : null}
          {displayJobs.map((job, i) => {
            const { title, price, compareAt: cardCompare, image } = jobDisplay(job);
            const on = i === cursor;
            const checked = selected.has(job.id);
            const jobFlags = (() => { try { return JSON.parse(job.flags_json || '[]'); } catch { return []; } })();
            const hasEstCogs = jobFlags.some((f) => f.code === 'estimated_cogs');
            const hasNoImgs = jobFlags.some((f) => f.code === 'needs_supplier_images');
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
                  <div className="iv2-card-price-row">
                    {price ? <span className="iv2-card-price">${price}</span> : null}
                    {cardCompare && Number(cardCompare) > Number(price) ? <span className="iv2-card-compare">${cardCompare}</span> : null}
                  </div>
                  {/* Flag badges for Review tab */}
                  {tab === 'review' && (hasEstCogs || hasNoImgs) ? (
                    <div className="iv2-flag-row">
                      {hasEstCogs ? <span className="iv2-flag-chip iv2-flag-cogs">Est. COGS</span> : null}
                      {hasNoImgs ? <span className="iv2-flag-chip iv2-flag-imgs">No supplier imgs</span> : null}
                    </div>
                  ) : null}
                  {/* Retry button for failed jobs in progress tab */}
                  {tab === 'progress' && (job.lane === 'failed' || job.stage === 'failed') ? (
                    <div className="iv2-card-retry-row">
                      <button
                        type="button"
                        className="iv2-retry-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          api(`/api/v2/imports/${job.id}/retry`, { method: 'POST', body: {} })
                            .then(() => loadJobs.current?.())
                            .catch((err) => setError(err.message));
                        }}
                      >Retry</button>
                    </div>
                  ) : null}
                  <AgentSteps job={job} compact />
                </div>
              </article>
            );
          })}
        </div>

        {/* Product panel (two-pane on desktop, pushed on mobile) */}
        {openJob ? (
          <V2Panel
            job={openJob}
            store={stores.find((s) => s.slug === openJob.store_slug)}
            display={jobDisplay(openJob)}
            onClose={() => setOpenJob(null)}
            onPrev={() => stepPanel(-1)}
            onNext={() => stepPanel(1)}
            onJump={setOpenJob}
            onRefresh={refreshOpenJob}
            onApprove={() => approveSelected([openJob.id])}
            busy={busy}
            index={reviewQueue.findIndex((j) => j.id === openJob.id)}
            total={reviewQueue.length}
            queueItems={reviewQueue.map((j) => ({ job: j, ...jobDisplay(j) }))}
          />
        ) : null}
      </div>

      {/* Approve bar — only in Review tab */}
      {tab === 'review' && selected.size > 0 && !openJob ? (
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

const DESCRIPTION_ANGLES = ['Witty', 'Luxury', 'Persuasive', 'Emotional', 'Craftsmanship', 'Fashion', 'Comfort'];

const AGENT_STEPS = [
  { key: 'fetch', label: 'Fetching supplier', stages: ['queued', 'fetching'] },
  { key: 'copy', label: 'Writing copy', stages: ['copy'] },
  { key: 'crop', label: 'Cropping images', stages: ['cropping'] },
  { key: 'ready', label: 'Ready', stages: ['processed'] },
];

function agentStepState(job) {
  const stage = job.stage || '';
  const lane = job.lane || '';
  if (lane === 'done' || lane === 'pushing') return { current: 'done', failed: false };
  if (stage === 'failed' || lane === 'failed') return { current: 'failed', failed: true, failedAt: stage || 'fetch' };
  for (let i = 0; i < AGENT_STEPS.length; i++) {
    if (AGENT_STEPS[i].stages.includes(stage)) return { current: AGENT_STEPS[i].key, failed: false, idx: i };
  }
  if (stage === 'processed' || lane === 'ready' || lane === 'check' || lane === 'doubt') return { current: 'ready', failed: false, idx: 3 };
  return { current: 'fetch', failed: false, idx: 0 };
}

function AgentSteps({ job, compact }) {
  const state = agentStepState(job);
  if (state.current === 'done') return null;
  if (state.current === 'ready' && compact) {
    return <span className="iv2-step-done-label">{job.store_slug}</span>;
  }
  const currentIdx = state.idx ?? 0;
  const isFailed = state.failed;

  if (compact) {
    const activeStep = AGENT_STEPS[currentIdx] || AGENT_STEPS[0];
    const pct = isFailed ? 100 : Math.round((currentIdx / (AGENT_STEPS.length - 1)) * 100);
    return (
      <>
        <div className="iv2-card-progress">
          <div className={`iv2-card-progress-bar ${isFailed ? 'failed' : ''}`} style={{ width: `${pct}%` }} />
        </div>
        <p className="iv2-card-step">{isFailed ? 'Failed' : activeStep.label}</p>
      </>
    );
  }

  return (
    <div className="iv2-steps">
      {AGENT_STEPS.map((step, i) => {
        let icon = 'pending';
        if (isFailed && i === currentIdx) icon = 'retry';
        else if (i < currentIdx) icon = 'done';
        else if (i === currentIdx) icon = 'spin';
        return (
          <div key={step.key} className={`iv2-step ${icon}`}>
            <span className={`iv2-step-icon ${icon}`} />
            <span className="iv2-step-label">{step.label}</span>
          </div>
        );
      })}
    </div>
  );
}

function V2Panel({ job, store, display, onClose, onPrev, onNext, onJump, onRefresh, onApprove, busy, index, total, queueItems }) {
  const { title, copy, payload, image, panelImages: initialImages, compareAt: displayCompare } = display;
  const flags = (() => { try { return JSON.parse(job.flags_json || '[]'); } catch { return []; } })();
  const [panelImages, setPanelImages] = useState(initialImages || []);
  const [shot, setShot] = useState(0);
  const activeImg = panelImages[shot]?.url || image;
  const sizeChartHtml = sanitizeSizeChartHtml(payload.ai_size_chart_html || copy.size_chart_html || '');
  const sizeChartImg = payload.size_chart_image_url || payload.sizeChartImageUrl || '';
  const compareAt = Number(copy.compare_at || displayCompare || 0);
  const taxonomyGid = job.suggested_taxonomy_gid || payload.suggested_taxonomy_gid || '';
  const categoryLabel = findCategory(payload.stage1?.category)?.id || payload.stage1?.category || '';

  const [brandName, setBrandName] = useState(copy.brand_name || '');
  const [shuffling, setShuffling] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [priceOpen, setPriceOpen] = useState(false);
  const [draftTitle, setDraftTitle] = useState(copy.title || title || '');
  const [draftSeo, setDraftSeo] = useState(copy.seo_title || '');
  const [draftPrice, setDraftPrice] = useState(String(copy.price || copy.sale_price || ''));
  const [draftCompare, setDraftCompare] = useState(compareAt > 0 ? String(compareAt) : '');
  const [draftCostCny, setDraftCostCny] = useState(String(payload.cost_cny || ''));
  const [draftWeightG, setDraftWeightG] = useState(
    String(reviewEconomics(payload, copy, undefined, store).weightG || payload.weight_g || ''),
  );
  const [saveState, setSaveState] = useState({ status: 'idle', message: '' });
  const [regen, setRegen] = useState({
    title: { ...REGEN_INIT },
    description: { ...REGEN_INIT },
    seo_title: { ...REGEN_INIT },
  });
  const [draftGmc, setDraftGmc] = useState(copy.gmc_description || '');
  const legacyDescOptions = (copy.description_options || []).length > 1;
  const activeDescAngle = copy.description_angle || copy.description_tone || 'Persuasive';
  const prevJobIdRef = useRef(job.id);
  const shotRef = useRef(0);
  shotRef.current = shot;

  useEffect(() => {
    const imgs = initialImages?.length ? initialImages : buildPanelImages(payload, job.id);
    const prevUrl = panelImages[shotRef.current]?.url;
    setPanelImages(imgs);
    if (prevJobIdRef.current !== job.id) {
      setShot(0);
      prevJobIdRef.current = job.id;
    } else if (prevUrl) {
      const nextIdx = imgs.findIndex((im) => im.url === prevUrl);
      setShot(nextIdx >= 0 ? nextIdx : preserveShotIndex(shotRef.current, panelImages, imgs));
    }
  }, [job.id, initialImages, payload]);

  useEffect(() => {
    setBrandName(copy.brand_name || '');
    setDraftTitle(copy.title || title || '');
    setDraftSeo(copy.seo_title || '');
    setDraftPrice(String(copy.price || copy.sale_price || ''));
    setDraftCompare(compareAt > 0 ? String(compareAt) : '');
    setDraftCostCny(String(copy.cost_cny || payload.cost_cny || payload.unitPriceRMB || ''));
    setDraftWeightG(String(econ.weightG || ''));
    setDraftGmc(copy.gmc_description || '');
    setRegen({ title: { ...REGEN_INIT }, description: { ...REGEN_INIT }, seo_title: { ...REGEN_INIT } });
    ['title', 'description', 'seo_title'].forEach(async (field) => {
      try {
        const r = await api(`/api/v2/versions/${job.id}/${field}`);
        const vers = (r.versions || []).map((v) => ({ id: v.id, body: v.body, chosen: !!v.chosen }));
        if (vers.length) {
          setRegen((s) => ({ ...s, [field]: { ...s[field], versions: vers } }));
        }
      } catch {}
    });
  }, [job.id, copy, title, compareAt, payload.cost_cny, payload.unitPriceRMB]);

  function getActiveBody(field) {
    const chosen = regen[field]?.versions.find((v) => v.chosen);
    if (chosen) return chosen.body;
    if (field === 'description') return copy.description_html || '';
    if (field === 'title') return draftTitle || copy.title || '';
    if (field === 'seo_title') return draftSeo || copy.seo_title || '';
    return '';
  }

  const salePrice = Number(draftPrice) || Number(copy.price || copy.sale_price || 0) || 0;
  const liveCost = Number(draftCostCny);
  const liveWeight = Number(draftWeightG);
  const livePayload = {
    ...payload,
    cost_cny: liveCost > 0 ? liveCost : payload.cost_cny,
    unitPriceRMB: liveCost > 0 ? liveCost : payload.unitPriceRMB,
    weight_g: liveWeight > 0 ? liveWeight : payload.weight_g,
  };
  const econ = reviewEconomics(livePayload, copy, salePrice || undefined, store);

  async function persistFields(fields) {
    setSaveState({ status: 'saving', message: 'Saving…' });
    try {
      await api(`/api/v2/items/${job.id}`, { method: 'PATCH', body: fields });
      setSaveState({ status: 'saved', message: 'Saved' });
      onRefresh?.();
    } catch (err) {
      setSaveState({ status: 'error', message: err.message || 'Could not save' });
    }
  }

  async function doShuffle() {
    setShuffling(true);
    try {
      const r = await api(`/api/v2/shuffle-brand/${job.id}`, { method: 'POST' });
      setBrandName(r.brand_name || '');
      setSaveState({ status: 'saved', message: 'Brand updated' });
      onRefresh?.();
    } catch (err) {
      setSaveState({ status: 'error', message: err.message || 'Shuffle failed' });
    }
    setShuffling(false);
  }

  async function doAngleRegen(angle) {
    const target = String(angle || '').trim();
    if (!target || target === activeDescAngle) return;
    setRegen((s) => ({ ...s, description: { ...s.description, loading: true } }));
    try {
      const r = await api(`/api/v2/regen/${job.id}/tone`, { method: 'POST', body: { tone: target } });
      const body = r.body || '';
      setRegen((s) => ({
        ...s,
        description: {
          ...s.description,
          loading: false,
          versions: [...(s.description.versions || []), { id: r.version_id, body, chosen: false, tone: r.description_angle || target }],
        },
      }));
      await persistFields({ description: body, description_angle: r.description_angle || target });
      onRefresh?.();
    } catch (err) {
      setRegen((s) => ({ ...s, description: { ...s.description, loading: false } }));
      setSaveState({ status: 'error', message: err.message || 'Angle regen failed' });
    }
  }

  async function doRegen(field) {
    setRegen((s) => ({ ...s, [field]: { ...s[field], loading: true } }));
    try {
      const r = await api(`/api/v2/regen/${job.id}/field`, { method: 'POST', body: { field } });
      const body = r.body || '';
      setRegen((s) => ({
        ...s,
        [field]: {
          ...s[field],
          loading: false,
          versions: [...(s[field].versions || []), { id: r.version_id, body, chosen: false }],
        },
      }));
      if (field === 'title') {
        setDraftTitle(body);
        await persistFields({ title: body });
      } else if (field === 'seo_title') {
        setDraftSeo(body);
        await persistFields({ seo_title: body });
      } else {
        await persistFields({ description: body });
      }
      onRefresh?.();
    } catch (err) {
      setRegen((s) => ({ ...s, [field]: { ...s[field], loading: false } }));
      setSaveState({ status: 'error', message: err.message || 'Regenerate failed' });
    }
  }

  async function pickCopy(field, item) {
    const body = item?.body || '';
    if (!body) return;
    if (item.id) {
      try {
        await api(`/api/v2/regen/${job.id}/choose`, { method: 'POST', body: { field, version_id: item.id } });
      } catch { /* still apply locally */ }
    }
    if (field === 'title') {
      setDraftTitle(body);
      await persistFields({ title: body });
    } else if (field === 'seo_title') {
      setDraftSeo(body);
      await persistFields({ seo_title: body });
    } else {
      await persistFields({ description: body });
    }
    onRefresh?.();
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
    <section className="iv2-panel iv2-shop-panel" aria-label="Product review">
      <header className="iv2-panel-head iv2-shop-head">
        <button type="button" className="iv2-back" onClick={onClose}>
          <span aria-hidden>‹</span> Back
        </button>
        <span className="iv2-pos">{index + 1} / {total}</span>
        {saveState.status !== 'idle' ? (
          <span className={`iv2-save-status ${saveState.status}`} role="status">{saveState.message}</span>
        ) : null}
        <div className="iv2-shop-head-actions">
          <button type="button" className="iv2-head-nav" onClick={onPrev} disabled={index <= 0} aria-label="Previous">‹</button>
          <button type="button" className="iv2-head-nav" onClick={onNext} disabled={index >= total - 1} aria-label="Next">›</button>
          <button type="button" className="iv2-head-delete" onClick={doDelete} title="Delete import">Delete</button>
          {onApprove && job.lane !== 'done' && job.lane !== 'pushing' ? (
            <button type="button" className="ui-btn solid iv2-panel-approve" disabled={busy} onClick={onApprove} title="Approve → Shopify draft">
              Approve
            </button>
          ) : null}
        </div>
      </header>

      <div className="iv2-panel-body iv2-panel-shopify">
        <div className="iv2-shop-media">
          {activeImg ? (
            <img
              className="iv2-shop-hero"
              src={activeImg}
              alt=""
              style={{ aspectRatio: (() => { const p = (payload.image_pipeline?.shape || '1:1').split(':').map(Number); return `${p[0] || 1}/${p[1] || 1}`; })() }}
              onDoubleClick={() => {
                if (job.source === 'plugin') {
                  const galleryImg = (payload.image_pipeline?.gallery || []).find(
                    (g) => (g.id && g.id === panelImages[shot]?.id) || pipelineImgUrl(g, job.id) === activeImg,
                  );
                  if (galleryImg?.url) {
                    // Trigger crop overlay via a custom event (MediaShapeAndDropped listens)
                    window.dispatchEvent(new CustomEvent('iv2-open-crop', { detail: { img: galleryImg, src: galleryImg.url } }));
                  }
                }
              }}
            />
          ) : (
            <div className="iv2-shop-hero ph">{(getActiveBody('title') || '?')[0]}</div>
          )}
          <MediaShapeAndDropped
            jobId={job.id}
            pipeline={payload.image_pipeline}
            onRefresh={onRefresh}
            jobSource={job.source}
            panelImages={panelImages}
            shot={shot}
            setShot={setShot}
          />
        </div>

        <div className="iv2-shop-info">
          <AgentSteps job={job} />
          <NeedsYourEye jobId={job.id} flags={flags} onRefresh={onRefresh} />

          <div className="iv2-shop-brand-row">
            <span className="iv2-shop-brand">{brandName || 'Brand'}</span>
            <button type="button" className="iv2-icon-btn" disabled={shuffling} onClick={doShuffle} title="Shuffle brand" aria-label="Shuffle brand">↺</button>
          </div>

          <div className="iv2-field-with-compare">
            <textarea
              className="iv2-shop-title"
              rows={2}
              value={draftTitle}
              onChange={(e) => setDraftTitle(e.target.value)}
              onBlur={() => { if (draftTitle !== (copy.title || '')) persistFields({ title: draftTitle }); }}
              aria-label="Product title"
            />
            <CopyCompare
              field="title"
              current={draftTitle}
              options={copy.title_options}
              versions={regen.title.versions}
              loading={regen.title.loading}
              onPick={(item) => pickCopy('title', item)}
              onRegen={() => doRegen('title')}
            />
          </div>

          <div className="iv2-seo-field">
            <div className="iv2-seo-head">
              <span className="iv2-field-label">SEO title</span>
              <span className={`iv2-seo-counter ${draftSeo.length > 60 ? 'warn' : ''}`}>{draftSeo.length}/60</span>
            </div>
            <textarea
              className="iv2-seo-input"
              rows={1}
              value={draftSeo}
              onChange={(e) => setDraftSeo(e.target.value)}
              onBlur={() => { if (draftSeo !== (copy.seo_title || '')) persistFields({ seo_title: draftSeo }); }}
              aria-label="SEO title"
            />
            <SeoAlternates
              field="seo_title"
              current={draftSeo}
              options={copy.seo_titles}
              versions={regen.seo_title.versions}
              loading={regen.seo_title.loading}
              onPick={(item) => pickCopy('seo_title', item)}
              onRegen={() => doRegen('seo_title')}
            />
          </div>

          <div className="iv2-shop-price-row">
            {salePrice > 0 ? <span className="iv2-shop-price">${salePrice.toFixed(2)}</span> : <span className="iv2-shop-price muted">—</span>}
            {Number(draftCompare) > salePrice ? (
              <span className="iv2-shop-compare">${Number(draftCompare).toFixed(2)}</span>
            ) : null}
            <CompareTierPill tier={copy.compare_tier || 'none'} onTier={(t) => persistFields({ compare_tier: t })} />
            <button type="button" className="iv2-icon-btn iv2-gear-btn" onClick={() => setPriceOpen((o) => !o)} title="Edit price" aria-label="Edit price">⚙</button>
          </div>
          {priceOpen ? (
            <div className="iv2-price-edit">
              <label className="iv2-mini-label">Sale
                <input
                  type="text"
                  inputMode="decimal"
                  value={draftPrice}
                  onChange={(e) => setDraftPrice(e.target.value)}
                  onBlur={() => persistFields({ price: draftPrice, compare_at: draftCompare })}
                />
              </label>
              <label className="iv2-mini-label">Compare at
                <input
                  type="text"
                  inputMode="decimal"
                  value={draftCompare}
                  onChange={(e) => setDraftCompare(e.target.value)}
                  onBlur={() => persistFields({ price: draftPrice, compare_at: draftCompare })}
                />
              </label>
            </div>
          ) : null}

          <CostCalculator
            econ={econ}
            draftCostCny={draftCostCny}
            setDraftCostCny={setDraftCostCny}
            draftWeightG={draftWeightG}
            setDraftWeightG={setDraftWeightG}
            draftPrice={draftPrice}
            setDraftPrice={setDraftPrice}
            persistFields={persistFields}
            showCostInput={!!(job.source === 'spy' || copy.needs_cost || payload.needs_cost) || econ.costCny > 0}
            store={store}
          />
          <VariantPricingTable variantPricing={payload.variant_pricing} jobId={job.id} onRefresh={onRefresh} />

          <VariantChips job={job} payload={payload} onRefresh={onRefresh} />

          <div className="iv2-desc-block">
            {legacyDescOptions ? (
              <div className="iv2-desc-toolbar-legacy">
                <CopyCompare
                  field="description"
                  current={getActiveBody('description')}
                  options={copy.description_options}
                  versions={regen.description.versions}
                  loading={regen.description.loading}
                  onPick={(item) => pickCopy('description', item)}
                  onRegen={() => doRegen('description')}
                />
              </div>
            ) : (
              <div className="iv2-desc-toolbar">
                <DescriptionAnglePills
                  active={activeDescAngle}
                  loading={regen.description.loading}
                  onPick={doAngleRegen}
                />
                <button
                  type="button"
                  className="iv2-icon-btn"
                  onClick={() => doRegen('description')}
                  disabled={regen.description.loading}
                  title="Regenerate description in this angle"
                  aria-label="Regenerate description"
                >
                  {regen.description.loading ? '…' : '↻'}
                </button>
              </div>
            )}
            <article
              className="iv2-product-desc"
              dangerouslySetInnerHTML={{ __html: getActiveBody('description') || '<p class="subtle">No description yet.</p>' }}
            />
            {copy.gmc_description != null || draftGmc ? (
              <details className="iv2-collapsible iv2-gmc-collapse">
                <summary>
                  GMC description
                  <span className="iv2-gmc-count">{draftGmc.length} / 750</span>
                </summary>
                <textarea
                  className="iv2-gmc-text"
                  rows={5}
                  value={draftGmc}
                  onChange={(e) => setDraftGmc(e.target.value)}
                  onBlur={() => persistFields({ gmc_description: draftGmc })}
                  aria-label="Google Merchant Center description"
                />
              </details>
            ) : null}
          </div>

          <SizeChartRepick
            jobId={job.id}
            sizeChartHtml={sizeChartHtml}
            sizeChartImg={sizeChartImg}
            candidates={payload.sizeChartCandidates}
            trayImages={(payload.image_pipeline?.tray || []).filter((t) => t.url)}
            onRefresh={onRefresh}
          />

          {(job.lane === 'failed' || job.lane === 'doubt') ? (
            <div className="iv2-retry-row">
              {job.shopify_push_error ? <p className="iv2-push-error">{job.shopify_push_error}</p> : null}
              <button type="button" className="ui-btn solid iv2-retry-btn" disabled={retrying} onClick={doRetry}>
                {retrying ? 'Re-running…' : job.shopify_push_error ? 'Retry Shopify push' : 'Retry full import (all steps)'}
              </button>
            </div>
          ) : null}

          <details className="iv2-collapsible iv2-details-collapse">
            <summary>Details</summary>
            <dl className="iv2-details-dl">
              <div><dt>Store</dt><dd>{job.store_slug}</dd></div>
              <div><dt>Lane</dt><dd>{job.lane}</dd></div>
              <div><dt>Stage</dt><dd>{stageLabel(job)}</dd></div>
              <div><dt>Confidence</dt><dd>{Math.round((job.confidence || 0) * 100)}%</dd></div>
              {copy.keyword_phrase ? <div><dt>Keywords</dt><dd>{copy.keyword_phrase}</dd></div> : null}
              {copy.product_type ? <div><dt>Product type</dt><dd>{copy.product_type}</dd></div> : null}
              {taxonomyGid ? (
                <div>
                  <dt>Shopify category</dt>
                  <dd title={taxonomyGid}>{categoryLabel || taxonomyGid.replace(/.*\//, '')}</dd>
                </div>
              ) : null}
              {payload.image_pipeline?.shape ? <div><dt>Photo shape</dt><dd>{payload.image_pipeline.shape}</dd></div> : null}
            </dl>
          </details>
        </div>
      </div>
      <ReviewQueueStrip items={queueItems} currentId={job.id} onJump={onJump} />
    </section>
  );
}

function optionBody(option) {
  if (!option) return '';
  if (typeof option === 'string') return option;
  return option.html || option.body || option.title || option.seo_title || '';
}

function plainText(html) {
  return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function cogsBand(pct) {
  if (pct == null) return 'red';
  if (pct >= 30 && pct <= 34) return 'green';
  if ((pct >= 27 && pct < 30) || (pct > 34 && pct <= 37)) return 'amber';
  return 'red';
}
function beroasBand(b) {
  if (b == null) return 'red';
  if (b <= 2.0) return 'green';
  if (b <= 3.0) return 'amber';
  return 'red';
}

function CostCalculator({ econ, draftCostCny, setDraftCostCny, draftWeightG, setDraftWeightG, draftPrice, setDraftPrice, persistFields, showCostInput, store }) {
  const bd = econ.breakdown;
  const [infoOpen, setInfoOpen] = useState(false);

  function commitCost() {
    const n = Number(draftCostCny);
    if (Number.isFinite(n) && n > 0) persistFields({ cost_cny: n });
  }
  function commitWeight() {
    const n = Number(draftWeightG);
    if (Number.isFinite(n) && n > 0) persistFields({ weight_g: n });
  }
  function commitPrice() {
    const n = Number(draftPrice);
    if (Number.isFinite(n) && n > 0) persistFields({ price: n });
  }

  const cb = cogsBand(econ.cogsPct);
  const mb = cb;
  const bb = beroasBand(econ.beroas);
  const isUK = store?.market === 'UK';
  const currencySym = isUK ? '£' : '$';
  const FX_DEFAULT = 6.858;
  const cnyPerStoreCurrency = store?.cny_per_currency || FX_DEFAULT;
  const landedDisplay = econ.landedUsd != null
    ? (econ.landedUsd * (FX_DEFAULT / cnyPerStoreCurrency)).toFixed(2)
    : null;

  return (
    <div className="iv2-calc iv2-calc-grid">
      <div className="iv2-calc-cell">
        <span className="iv2-calc-k">Selling Price</span>
        <input
          type="text"
          inputMode="decimal"
          className="iv2-calc-input"
          placeholder="0.00"
          value={draftPrice}
          onChange={(e) => setDraftPrice(e.target.value)}
          onBlur={commitPrice}
          onKeyDown={(e) => e.key === 'Enter' && commitPrice()}
        />
      </div>
      <div className="iv2-calc-cell">
        <span className="iv2-calc-k">COGS%</span>
        <span className={`iv2-calc-v iv2-band-${cb}`}>{econ.cogsPct != null ? `${econ.cogsPct}%` : '—'}</span>
      </div>
      <div className="iv2-calc-cell">
        <span className="iv2-calc-k">Weight (g)</span>
        <input
          type="text"
          inputMode="decimal"
          className="iv2-calc-input"
          placeholder="0"
          value={draftWeightG}
          onChange={(e) => setDraftWeightG(e.target.value)}
          onBlur={commitWeight}
          onKeyDown={(e) => e.key === 'Enter' && commitWeight()}
        />
      </div>
      <div className="iv2-calc-cell">
        <span className="iv2-calc-k">Margin</span>
        <span className={`iv2-calc-v iv2-band-${mb}`}>{econ.margin != null ? `$${econ.margin.toFixed(2)}` : '—'}</span>
      </div>
      <div className="iv2-calc-cell">
        <span className="iv2-calc-k">Landed Cost</span>
        {landedDisplay != null
          ? <span className="iv2-calc-v">{currencySym}{landedDisplay}</span>
          : <span className="iv2-calc-v" style={{ opacity: 0.4 }}>—</span>}
        {showCostInput ? (
          <input
            type="text"
            inputMode="decimal"
            className="iv2-calc-input"
            placeholder="¥ cost"
            value={draftCostCny}
            onChange={(e) => setDraftCostCny(e.target.value)}
            onBlur={commitCost}
            onKeyDown={(e) => e.key === 'Enter' && commitCost()}
            style={{ marginTop: 4 }}
          />
        ) : null}
      </div>
      <div className="iv2-calc-cell iv2-calc-cell-beroas">
        <span className="iv2-calc-k">BEROAS</span>
        <span className={`iv2-calc-v iv2-band-${bb}`}>{econ.beroas ?? '—'}</span>
        {bd ? (
          <button type="button" className="iv2-calc-info-btn" onClick={() => setInfoOpen((o) => !o)} title="Cost breakdown" aria-label="Cost breakdown">ⓘ</button>
        ) : null}
      </div>
      {bd && infoOpen ? (
        <div className="iv2-calc-breakdown">
          <span>Product ¥{bd.productCny.toFixed(2)}</span>
          {bd.domesticCny > 0 ? <span>Dom ¥{bd.domesticCny.toFixed(2)}</span> : null}
          <span>Freight ¥{bd.freightCny.toFixed(2)}</span>
          <span>Plat ¥{bd.platformCny.toFixed(2)}</span>
          <span className="iv2-calc-landed">Landed ${econ.landedUsd?.toFixed(2) ?? '—'}</span>
        </div>
      ) : null}
    </div>
  );
}

/* B2 — Variant pricing table (grouped mode only) */
function VariantPricingTable({ variantPricing, jobId, onRefresh }) {
  const [saving, setSaving] = useState(null);
  const [drafts, setDrafts] = useState({});

  if (!variantPricing || variantPricing.mode !== 'grouped' || !variantPricing.groups || variantPricing.groups.length < 2) {
    // single mode: quiet hint
    if (variantPricing?.mode === 'single' && variantPricing.groups?.length === 1) {
      return <div className="iv2-vp-hint">All variants — same price</div>;
    }
    return null;
  }

  const groups = variantPricing.groups;

  function draft(gid, field) {
    const key = `${gid}.${field}`;
    return drafts[key];
  }
  function setDraft(gid, field, val) {
    setDrafts((d) => ({ ...d, [`${gid}.${field}`]: val }));
  }

  async function commitGroup(gid, field) {
    const key = `${gid}.${field}`;
    const val = drafts[key];
    if (val === undefined) return;
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return;
    setSaving(gid);
    try {
      await api(`/api/v2/items/${jobId}`, { method: 'PATCH', body: { variant_group: { id: gid, [field]: n } } });
      onRefresh?.();
    } catch { /* ignore */ }
    setSaving(null);
    setDrafts((d) => { const next = { ...d }; delete next[key]; return next; });
  }

  return (
    <div className="iv2-vp">
      <table className="iv2-vp-table">
        <thead>
          <tr>
            <th>Group</th><th>Price</th><th>Comp.</th><th>Wt</th><th>Cost ¥</th><th>COGS%</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => {
            const cb = cogsBand(g.cogsPct);
            return (
              <tr key={g.id} className={saving === g.id ? 'iv2-vp-saving' : ''}>
                <td className="iv2-vp-label" title={g.titles?.join(', ')}>{g.label || g.id}</td>
                <td>
                  <input
                    type="text" inputMode="decimal" className="iv2-vp-input"
                    value={draft(g.id, 'price') ?? g.price ?? ''}
                    onChange={(e) => setDraft(g.id, 'price', e.target.value)}
                    onBlur={() => commitGroup(g.id, 'price')}
                    onKeyDown={(e) => e.key === 'Enter' && commitGroup(g.id, 'price')}
                  />
                </td>
                <td>
                  <input
                    type="text" inputMode="decimal" className="iv2-vp-input"
                    value={draft(g.id, 'compare_at') ?? g.compare_at ?? ''}
                    onChange={(e) => setDraft(g.id, 'compare_at', e.target.value)}
                    onBlur={() => commitGroup(g.id, 'compare_at')}
                    onKeyDown={(e) => e.key === 'Enter' && commitGroup(g.id, 'compare_at')}
                  />
                </td>
                <td>
                  <input
                    type="text" inputMode="decimal" className="iv2-vp-input iv2-vp-sm"
                    value={draft(g.id, 'weight_g') ?? g.weight_g ?? ''}
                    onChange={(e) => setDraft(g.id, 'weight_g', e.target.value)}
                    onBlur={() => commitGroup(g.id, 'weight_g')}
                    onKeyDown={(e) => e.key === 'Enter' && commitGroup(g.id, 'weight_g')}
                  />
                </td>
                <td>
                  <input
                    type="text" inputMode="decimal" className="iv2-vp-input iv2-vp-sm"
                    value={draft(g.id, 'cost_cny') ?? g.cost_cny ?? ''}
                    onChange={(e) => setDraft(g.id, 'cost_cny', e.target.value)}
                    onBlur={() => commitGroup(g.id, 'cost_cny')}
                    onKeyDown={(e) => e.key === 'Enter' && commitGroup(g.id, 'cost_cny')}
                  />
                </td>
                <td className={`iv2-band-${cb}`}>{g.cogsPct != null ? `${g.cogsPct}%` : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* B3 — Size-chart repick */
function SizeChartRepick({ jobId, sizeChartHtml, sizeChartImg, candidates, trayImages, onRefresh }) {
  const [busy, setBusy] = useState(false);
  const [pickOpen, setPickOpen] = useState(false);
  const [pasteMode, setPasteMode] = useState(null); // 'html' | null
  const [pasteVal, setPasteVal] = useState('');
  const fileRef = useRef(null);

  const allCandidates = candidates || [];
  const tray = (trayImages || []).filter((t) => t.url);

  async function doAction(body, isFormData) {
    setBusy(true);
    try {
      if (isFormData) {
        const r = await fetch(`/api/v2/jobs/${jobId}/size-chart`, { method: 'POST', body });
        if (!r.ok) throw new Error('upload failed');
      } else {
        await api(`/api/v2/jobs/${jobId}/size-chart`, { method: 'POST', body });
      }
      onRefresh?.();
    } catch { /* ignore */ }
    setBusy(false);
    setPickOpen(false);
    setPasteMode(null);
    setPasteVal('');
  }

  function handleSelect(url) {
    doAction({ action: 'select', imageUrl: url });
  }
  function handlePasteHtml() {
    if (!pasteVal.trim()) return;
    doAction({ action: 'paste', html: pasteVal.trim() });
  }
  function handleUpload(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append('action', 'upload');
    fd.append('file', file);
    doAction(fd, true);
  }
  function handleRegen() {
    doAction({ action: 'regenerate' });
  }

  const hasContent = !!(sizeChartHtml || sizeChartImg);
  const hasPicks = allCandidates.length > 0 || tray.length > 0;

  return (
    <details className="iv2-collapsible" open={hasContent}>
      <summary>Size chart {busy ? <span className="iv2-sc-busy">…</span> : null}</summary>
      {hasContent ? (
        <div className="iv2-size-chart-body">
          {sizeChartHtml ? (
            <div dangerouslySetInnerHTML={{ __html: sizeChartHtml }} />
          ) : (
            <img src={sizeChartImg} alt="Size chart" className="iv2-size-chart-img" loading="lazy" />
          )}
        </div>
      ) : (
        <p className="iv2-sc-empty">No size chart yet</p>
      )}
      <div className="iv2-sc-actions">
        {hasPicks ? (
          <button type="button" className="iv2-sc-btn" onClick={() => setPickOpen((o) => !o)} disabled={busy}>Pick</button>
        ) : null}
        <button type="button" className="iv2-sc-btn" onClick={() => { setPasteMode(pasteMode ? null : 'html'); setPickOpen(false); }} disabled={busy}>Paste</button>
        <button type="button" className="iv2-sc-btn" onClick={() => fileRef.current?.click()} disabled={busy}>Upload</button>
        {hasContent ? <button type="button" className="iv2-sc-btn" onClick={handleRegen} disabled={busy}>Regen</button> : null}
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={handleUpload} />
      </div>
      {pickOpen ? (
        <div className="iv2-sc-picks">
          {allCandidates.map((c, i) => (
            <button key={c.url || i} type="button" className="iv2-sc-thumb" onClick={() => handleSelect(c.url)} disabled={busy}>
              <img src={c.url} alt="" loading="lazy" />
            </button>
          ))}
          {tray.map((t, i) => (
            <button key={t.url || i} type="button" className="iv2-sc-thumb" onClick={() => handleSelect(t.url)} disabled={busy}>
              <img src={t.url} alt="" loading="lazy" />
            </button>
          ))}
        </div>
      ) : null}
      {pasteMode === 'html' ? (
        <div className="iv2-sc-paste">
          <textarea
            className="iv2-sc-paste-input"
            rows={4}
            placeholder="Paste HTML table or image data URL…"
            value={pasteVal}
            onChange={(e) => setPasteVal(e.target.value)}
          />
          <button type="button" className="iv2-sc-btn" onClick={handlePasteHtml} disabled={busy || !pasteVal.trim()}>Apply</button>
        </div>
      ) : null}
    </details>
  );
}

const TIERS = [
  { key: 'deep', label: '50%' },
  { key: 'mid', label: '30%' },
  { key: 'light', label: '10%' },
  { key: 'none', label: 'None' },
];

function CompareTierPill({ tier, onTier }) {
  const active = tier || 'none';
  return (
    <div className="iv2-tier-pill" role="radiogroup" aria-label="Compare-at tier">
      {TIERS.map((t) => (
        <button
          key={t.key}
          type="button"
          className={`iv2-tier-seg${active === t.key ? ' active' : ''}`}
          onClick={() => onTier(t.key)}
          aria-pressed={active === t.key}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

function DescriptionAnglePills({ active, loading, onPick }) {
  return (
    <div className="iv2-angle-pills" role="radiogroup" aria-label="Description angle">
      {DESCRIPTION_ANGLES.map((angle) => (
        <button
          key={angle}
          type="button"
          className={`iv2-angle-pill${active === angle ? ' active' : ''}`}
          disabled={loading}
          aria-pressed={active === angle}
          onClick={() => onPick(angle)}
        >
          {angle}
        </button>
      ))}
    </div>
  );
}

function SeoAlternates({ field, current, options, versions, loading, onPick, onRegen }) {
  const [open, setOpen] = useState(false);
  const items = [];
  const seen = new Set();
  const add = (body, id) => {
    const text = optionBody(body);
    if (!text || seen.has(text) || text === current) return;
    seen.add(text);
    items.push({ body: text, id });
  };
  (options || []).forEach((o) => add(o));
  (versions || []).forEach((v) => add(v.body, v.id));
  return (
    <div className="iv2-seo-alts">
      {items.length > 0 ? (
        <button type="button" className="iv2-seo-more" onClick={() => setOpen((o) => !o)}>
          {open ? 'fewer' : `${items.length} more`}
        </button>
      ) : null}
      {onRegen ? (
        <button type="button" className="iv2-icon-btn" onClick={onRegen} disabled={loading} title="Regenerate SEO title" aria-label="Regenerate SEO title">
          {loading ? '…' : '↻'}
        </button>
      ) : null}
      {open && items.length ? (
        <ul className="iv2-seo-alt-list">
          {items.map((it, i) => (
            <li key={it.id || i}>
              <button type="button" onClick={() => { onPick(it); setOpen(false); }}>
                {plainText(it.body).slice(0, 120) || 'Option'}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function CopyCompare({ field, current, options, versions, loading, onPick, onRegen }) {
  const [open, setOpen] = useState(false);
  const items = [];
  const seen = new Set();
  const add = (body, id) => {
    const text = optionBody(body);
    if (!text || seen.has(text)) return;
    seen.add(text);
    items.push({ body: text, id });
  };
  (options || []).forEach((o) => add(o));
  (versions || []).forEach((v) => add(v.body, v.id));
  if (!items.length && !onRegen) return null;
  return (
    <div className="iv2-copy-compare">
      <button
        type="button"
        className="iv2-icon-btn iv2-compare-icon"
        onClick={() => setOpen((o) => !o)}
        disabled={!items.length}
        title={items.length ? `${items.length} alternatives` : 'No alternatives'}
        aria-label={`Compare ${field.replace('_', ' ')}`}
      >
        {items.length ? `⇅${items.length}` : '⇅'}
      </button>
      <button
        type="button"
        className="iv2-icon-btn"
        onClick={onRegen}
        disabled={loading}
        title={`Regenerate ${field.replace('_', ' ')}`}
        aria-label={`Regenerate ${field.replace('_', ' ')}`}
      >
        {loading ? '…' : '↻'}
      </button>
      {open && items.length ? (
        <ul className="iv2-copy-list">
          {items.map((it, i) => (
            <li key={it.id || i}>
              <button
                type="button"
                className={it.body === current ? 'is-current' : ''}
                onClick={() => { onPick(it); setOpen(false); }}
              >
                {plainText(it.body).slice(0, 140) || 'Option'}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function ReviewQueueStrip({ items, currentId, onJump }) {
  if (!items?.length) return null;
  return (
    <nav className="iv2-queue-strip" aria-label="Review queue">
      {items.map((it) => {
        const flagged = jobIsFlagged(it.job);
        const current = it.job.id === currentId;
        return (
          <button
            key={it.job.id}
            type="button"
            className={`iv2-queue-item${current ? ' is-current' : ''}${flagged ? ' is-flagged' : ''}`}
            onClick={() => onJump?.(it.job)}
            title={it.title}
          >
            {it.image ? (
              <img src={it.image} alt="" />
            ) : (
              <span className="iv2-queue-ph">{(it.title || '?')[0]}</span>
            )}
            {flagged ? <span className="iv2-queue-flag" aria-hidden /> : null}
            <span className="iv2-queue-title">{it.title}</span>
          </button>
        );
      })}
    </nav>
  );
}

function NeedsYourEye({ jobId, flags, onRefresh }) {
  const [doubts, setDoubts] = useState([]);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState('');
  const [remember, setRemember] = useState(true);
  const [eyeError, setEyeError] = useState('');

  useEffect(() => {
    api(`/api/v2/doubts?job=${jobId}`).then((b) => {
      setDoubts((b.doubts || []).filter((d) => d.intake_job_id === jobId));
    }).catch(() => {});
  }, [jobId]);

  const checkItems = flags
    .filter((f) => f.message || f.code)
    .slice(0, 6)
    .map((f) => ({ id: `flag-${f.code}`, text: f.message || f.code, kind: f.type }));

  if (!checkItems.length && !doubts.length) return null;

  async function answer(doubt, text) {
    const value = String(text || '').trim();
    if (!value) return;
    setBusy(true);
    setEyeError('');
    try {
      await api(`/api/v2/doubts/${doubt.id}/answer`, { method: 'POST', body: { answer: value, remember } });
      setDoubts((d) => d.filter((dd) => dd.id !== doubt.id));
      setTyped('');
      onRefresh?.();
    } catch (err) {
      setEyeError(err.message || 'Could not save answer');
    }
    setBusy(false);
  }

  return (
    <div className="iv2-eye-box">
      <p className="iv2-eye-title">Needs your eye</p>
      {eyeError ? <p className="iv2-eye-error">{eyeError}</p> : null}
      <ul className="iv2-eye-list">
        {checkItems.map((item) => (
          <li key={item.id} className={`iv2-eye-item ${item.kind || 'soft'}`}>{item.text}</li>
        ))}
        {doubts.map((d) => {
          const options = (() => { try { return JSON.parse(d.options_json || '[]'); } catch { return []; } })();
          return (
            <li key={d.id} className="iv2-eye-doubt">
              <span className="iv2-eye-q">{d.question}</span>
              {options.length ? (
                <span className="iv2-eye-answers">
                  {options.map((opt) => (
                    <button key={opt} type="button" className="iv2-eye-btn" disabled={busy} onClick={() => answer(d, opt)}>{opt}</button>
                  ))}
                </span>
              ) : (
                <form className="iv2-eye-form" onSubmit={(e) => { e.preventDefault(); answer(d, typed); }}>
                  <input
                    className="iv2-eye-input"
                    value={typed}
                    onChange={(e) => setTyped(e.target.value)}
                    placeholder="Type an answer"
                    disabled={busy}
                  />
                  <button type="submit" className="iv2-eye-btn" disabled={busy || !typed.trim()}>Send</button>
                </form>
              )}
              <div className="iv2-eye-remember">
                <input id={`remember-${d.id}`} type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                <label htmlFor={`remember-${d.id}`}>Remember this answer</label>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function VariantChips({ job, payload, onRefresh }) {
  const colours = payload._cleanedColours || [];
  const chips = payload.learned_chips || [];
  const sizeOpt = (payload.shopifyOptions || []).find((o) => /size|尺码|尺寸/i.test(o.name || ''));
  const sizes = sizeOpt ? (sizeOpt.values || []).map((v) => v.name || v.value).filter(Boolean) : [];
  const [colourDrafts, setColourDrafts] = useState(colours);
  const [editingColour, setEditingColour] = useState(-1);
  const [variantError, setVariantError] = useState('');
  const [pickerColour, setPickerColour] = useState(null);
  const gallery = buildPanelImages(payload, job.id);

  const colourOpt = (payload.shopifyOptions || []).find((o) => /color|colour|颜色/i.test(o.name || ''));
  const swatchFor = (name) => {
    const v = (colourOpt?.values || []).find((row) => (row.name || row.value) === name);
    return v?.imageUrl || null;
  };

  useEffect(() => { setColourDrafts(colours); }, [job.id, colours.join('|')]);

  async function setColourThumb(colour, imageId) {
    setVariantError('');
    try {
      await api(`/api/v2/jobs/${job.id}/images`, { method: 'POST', body: { action: 'set_variant_image', colour, imageId } });
      setPickerColour(null);
      onRefresh?.();
    } catch (err) {
      setVariantError(err.message || 'Could not set colour image');
    }
  }

  async function commitColour(index) {
    const before = colours[index];
    const after = String(colourDrafts[index] ?? '').trim();
    setEditingColour(-1);
    if (!before || !after || before === after) return;
    setVariantError('');
    try {
      await api(`/api/v2/jobs/${job.id}/images`, { method: 'POST', body: { action: 'rename_variant', before, after } });
      onRefresh?.();
    } catch (err) {
      setVariantError(err.message || 'Could not rename colour');
    }
  }

  if (!colours.length && !sizes.length) return null;

  return (
    <div className="iv2-variant-block">
      {variantError ? <p className="iv2-eye-error">{variantError}</p> : null}
      {colours.length ? (
        <div className="iv2-variant-group">
          <span className="iv2-field-label">Colour</span>
          <div className="iv2-variant-chips">
            {colours.map((name, i) => {
              const learned = chips.some((c) => c.kind === 'variant_rename' && (c.to === name || c.from === name));
              if (editingColour === i) {
                return (
                  <input
                    key={`${name}-edit`}
                    className="iv2-chip-input"
                    autoFocus
                    value={colourDrafts[i] ?? name}
                    onChange={(e) => setColourDrafts((rows) => rows.map((row, j) => (j === i ? e.target.value : row)))}
                    onBlur={() => commitColour(i)}
                    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                  />
                );
              }
              const thumb = swatchFor(name);
              return (
                <span key={`${name}-${i}`} className="iv2-variant-chip-wrap">
                  <button
                    type="button"
                    className="iv2-variant-swatch"
                    title="Set colour thumbnail"
                    onClick={() => setPickerColour(pickerColour === name ? null : name)}
                  >
                    {thumb ? <img src={thumb} alt="" loading="lazy" /> : <span className="iv2-swatch-empty" />}
                  </button>
                  <button
                    type="button"
                    className={`iv2-variant-chip ${learned ? 'learned' : ''}`}
                    onClick={() => setEditingColour(i)}
                  >
                    {colourDrafts[i] ?? name}
                  </button>
                </span>
              );
            })}
          </div>
          {pickerColour && gallery.length ? (
            <div className="iv2-colour-picker">
              {gallery.slice(0, 12).map((img) => (
                <button
                  key={img.url}
                  type="button"
                  className="iv2-colour-picker-btn"
                  onClick={() => setColourThumb(pickerColour, img.id || img.filename || img.url)}
                >
                  <img src={img.url} alt="" loading="lazy" />
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {sizes.length ? (
        <div className="iv2-variant-group">
          <span className="iv2-field-label">Size</span>
          <div className="iv2-variant-chips">
            {sizes.map((s) => (
              <span key={s} className="iv2-variant-chip size">{s}</span>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Inline crop overlay — rendered absolute inside the gallery tile wrapper. */
function CropOverlay({ src, aspectRatio, shapeLabel, onSave, onCancel }) {
  const stageRef = useRef(null);
  const imgRef = useRef(null);
  const boxRef = useRef(null); // DOM ref to the crop box div
  const [box, setBox] = useState(null); // fractions 0-1 (committed state)
  const dragRef = useRef(null);
  const rafRef = useRef(null);
  const imgLoadedRef = useRef(false);
  const imageAspectRef = useRef(1);
  const committedBoxRef = useRef(null); // tracks latest committed box for save

  function initBox() {
    if (imgLoadedRef.current) return;
    imgLoadedRef.current = true;
    const nw = imgRef.current?.naturalWidth || 1;
    const nh = imgRef.current?.naturalHeight || 1;
    imageAspectRef.current = nw / nh;
    const ar = aspectRatio > 0 ? aspectRatio : 1;
    const imgAr = imageAspectRef.current;
    let w = 0.7;
    let h = (w * imgAr) / ar;
    if (h > 0.7) { h = 0.7; w = (h * ar) / imgAr; }
    if (w > 1) { w = 1; h = (w * imgAr) / ar; }
    if (h > 1) { h = 1; w = (h * ar) / imgAr; }
    const initial = clampCropBox({ left: (1 - w) / 2, top: (1 - h) / 2, width: w, height: h }, ar, imgAr);
    committedBoxRef.current = initial;
    setBox(initial);
  }

  function applyBoxToDOM(b) {
    if (!boxRef.current) return;
    boxRef.current.style.left = `${b.left * 100}%`;
    boxRef.current.style.top = `${b.top * 100}%`;
    boxRef.current.style.width = `${b.width * 100}%`;
    boxRef.current.style.height = `${b.height * 100}%`;
  }

  function onPointerDownMove(e) {
    const rect = imgRef.current?.getBoundingClientRect();
    const b = committedBoxRef.current;
    if (!rect || !b) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { mode: 'move', startX: e.clientX, startY: e.clientY, startBox: { ...b }, iw: rect.width, ih: rect.height };
  }

  function onPointerDownSE(e) {
    const rect = imgRef.current?.getBoundingClientRect();
    const b = committedBoxRef.current;
    if (!rect || !b) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { mode: 'se', startX: e.clientX, startY: e.clientY, startBox: { ...b }, iw: rect.width, ih: rect.height };
  }

  function onPointerMove(e) {
    const d = dragRef.current;
    if (!d) return;
    const dx = (e.clientX - d.startX) / d.iw;
    const dy = (e.clientY - d.startY) / d.ih;
    const s = d.startBox;
    const ar = aspectRatio > 0 ? aspectRatio : 1;
    const imgAr = imageAspectRef.current;
    let next;
    if (d.mode === 'move') {
      next = clampCropBox({ left: s.left + dx, top: s.top + dy, width: s.width, height: s.height }, ar, imgAr);
    } else {
      // se: bottom-right resize, top-left anchored, aspect locked
      const rawW = Math.max(0.05, s.width + dx);
      const rawH = rawW * imgAr / ar;
      next = clampCropBox({ left: s.left, top: s.top, width: rawW, height: rawH }, ar, imgAr);
    }
    // Update DOM without React setState
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => { applyBoxToDOM(next); });
    dragRef.current._pending = next;
  }

  function onPointerUp() {
    const d = dragRef.current;
    if (!d) return;
    const pending = d._pending;
    dragRef.current = null;
    if (pending) {
      committedBoxRef.current = pending;
      setBox(pending);
    }
  }

  function doSave() {
    const b = committedBoxRef.current;
    if (!b || b.width < 0.02 || b.height < 0.02) return;
    onSave(b);
  }

  // Capture Enter/Esc
  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); doSave(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onCancel]);

  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete) initBox();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  useEffect(() => {
    if (box) { committedBoxRef.current = box; applyBoxToDOM(box); }
  }, [box]);

  useEffect(() => () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); }, []);

  const label = shapeLabel ? `${shapeLabel} locked` : 'Ratio locked';

  return (
    <div className="iv2-crop-inline" role="dialog" aria-modal="true" aria-label="Adjust crop">
      <div className="iv2-crop-stage" ref={stageRef}>
        <img ref={imgRef} src={src} alt="" draggable={false} onLoad={initBox} />
        {box ? (
          <div
            ref={boxRef}
            className="iv2-crop-box"
            style={{ left: `${box.left * 100}%`, top: `${box.top * 100}%`, width: `${box.width * 100}%`, height: `${box.height * 100}%` }}
            onPointerDown={onPointerDownMove}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
          >
            <div
              className="iv2-crop-handle iv2-crop-handle-se"
              onPointerDown={onPointerDownSE}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
            />
          </div>
        ) : null}
      </div>
      <div className="iv2-crop-toolbar-inline">
        <span className="iv2-crop-shape-label">{label}</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="ui-btn ghost" onClick={onCancel}>Cancel</button>
        <button type="button" className="ui-btn solid" disabled={!box} onClick={doSave}>Save</button>
      </div>
    </div>
  );
}

function MediaShapeAndDropped({ jobId, pipeline, onRefresh, jobSource, panelImages, shot, setShot }) {
  const [showDropped, setShowDropped] = useState(false);
  const [showTray, setShowTray] = useState(false);
  const [cropTarget, setCropTarget] = useState(null); // { img, src }
  const [busy, setBusy] = useState(false);
  const [dragIdx, setDragIdx] = useState(-1);
  const [dragOverIdx, setDragOverIdx] = useState(-1);
  // Listen for double-click crop trigger from hero image
  useEffect(() => {
    function onOpenCrop(e) { setCropTarget(e.detail); }
    window.addEventListener('iv2-open-crop', onOpenCrop);
    return () => window.removeEventListener('iv2-open-crop', onOpenCrop);
  }, []);

  const gallery = pipeline?.gallery || [];
  const dropped = pipeline?.dropped || [];
  const supplierTray = pipeline?.supplier_tray || [];
  const currentShape = pipeline?.shape || '1:1';
  const SHAPES = ['1:1', '4:5', '2:3', '3:4'];
  const isPlugin = jobSource === 'plugin';

  // Parse aspect ratio for crop lock and thumbnail styling
  const aspectParts = currentShape.split(':').map(Number);
  const aspectRatio = aspectParts.length === 2 ? aspectParts[0] / aspectParts[1] : 1;
  const tileAspect = `${aspectParts[0] || 1}/${aspectParts[1] || 1}`;

  async function setShape(shape) {
    setBusy(true);
    try {
      await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'shape', shape } });
      onRefresh?.();
    } catch {}
    setBusy(false);
  }

  async function recropAll() {
    setBusy(true);
    try {
      await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'recrop_all', shape: currentShape } });
      onRefresh?.();
    } catch {}
    setBusy(false);
  }

  async function imageAction(action, imageId) {
    setBusy(true);
    try {
      await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action, imageId } });
      onRefresh?.();
    } catch {}
    setBusy(false);
  }

  async function addFromTray(imageId) {
    setBusy(true);
    try {
      await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'add_from_tray', imageId } });
      onRefresh?.();
    } catch {}
    setBusy(false);
  }

  async function saveCrop(imageId, cropBox) {
    setBusy(true);
    try {
      await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'crop', imageId, cropBox } });
      setCropTarget(null);
      onRefresh?.();
    } catch {}
    setBusy(false);
  }

  function galleryIdForPanel(img) {
    if (!img) return '';
    const match = gallery.find((g) => (g.id && g.id === img.id) || pipelineImgUrl(g, jobId) === img.url);
    return match?.id || '';
  }

  async function reorderImages(fromIdx, toIdx) {
    if (fromIdx === toIdx || fromIdx < 0 || toIdx < 0) return;
    const next = (panelImages || []).slice();
    if (fromIdx >= next.length || toIdx >= next.length) return;
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    const ids = next.map(galleryIdForPanel).filter(Boolean);
    if (!ids.length) return;
    setBusy(true);
    try {
      await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'reorder', order: ids } });
      onRefresh?.();
    } catch {}
    setBusy(false);
  }

  // Keyboard: X removes focused gallery image
  useEffect(() => {
    function onKey(e) {
      if (e.target?.tagName === 'INPUT' || e.target?.tagName === 'TEXTAREA') return;
      if (cropTarget) return;
      if ((e.key === 'x' || e.key === 'X') && !e.metaKey && !e.ctrlKey && shot >= 0 && panelImages?.[shot]) {
        const img = panelImages[shot];
        const galleryImg = gallery.find((g) => (g.id && g.id === img.id) || pipelineImgUrl(g, jobId) === img.url);
        if (galleryImg) {
          e.preventDefault();
          e.stopPropagation();
          imageAction('drop', galleryImg.id);
        }
      }
      // Number keys 1-9 jump to thumbnail
      if (e.key >= '1' && e.key <= '9' && !e.metaKey && !e.ctrlKey && panelImages?.length) {
        const idx = Number(e.key) - 1;
        if (idx < panelImages.length) { e.preventDefault(); setShot(idx); }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // Drag handlers for smooth reorder
  function onDragStart(e, idx) {
    setDragIdx(idx);
    e.dataTransfer.effectAllowed = 'move';
    if (e.target) e.target.style.opacity = '0.4';
  }
  function onDragOver(e, idx) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDragOverIdx(idx);
  }
  function onDragEnd(e) {
    if (e.target) e.target.style.opacity = '';
    setDragIdx(-1);
    setDragOverIdx(-1);
  }
  function onDrop(e, toIdx) {
    e.preventDefault();
    if (dragIdx >= 0 && dragIdx !== toIdx) reorderImages(dragIdx, toIdx);
    setDragIdx(-1);
    setDragOverIdx(-1);
  }

  return (
    <div className="iv2-media-tools">
      {/* Gallery grid — thumbnails follow selected ratio */}
      {panelImages && panelImages.length > 0 ? (
        <div className="iv2-gallery-grid" style={{ '--tile-aspect': tileAspect }}>
          {panelImages.map((img, i) => {
            const galleryImg = gallery.find((g) => (g.id && g.id === img.id) || pipelineImgUrl(g, jobId) === img.url);
            const originalUrl = galleryImg?.url || img.url || '';
            const isFocused = i === shot;
            return (
              <div
                key={img.id || img.url || i}
                className={`iv2-gallery-tile${isFocused ? ' focused' : ''}${dragOverIdx === i ? ' drag-over' : ''}${dragIdx === i ? ' dragging' : ''}`}
                draggable
                onDragStart={(e) => onDragStart(e, i)}
                onDragOver={(e) => onDragOver(e, i)}
                onDragEnd={onDragEnd}
                onDrop={(e) => onDrop(e, i)}
                onClick={() => setShot(i)}
              >
                <img src={img.url || ''} alt="" loading="lazy" draggable={false} />
                {/* Delete X — top-left */}
                <button
                  type="button"
                  className="iv2-gallery-remove iv2-gallery-remove-tl"
                  title="Remove (X)"
                  disabled={busy}
                  onClick={(e) => { e.stopPropagation(); galleryImg && imageAction('drop', galleryImg.id); }}
                >
                  ✕
                </button>
                {/* Crop icon — top-right, always visible */}
                {originalUrl ? (
                  <button
                    type="button"
                    className="iv2-gallery-crop-btn iv2-gallery-crop-tr"
                    title="Adjust crop"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      setCropTarget(cropTarget?.img?.id === (galleryImg || img).id ? null : { img: galleryImg || img, src: originalUrl });
                    }}
                  >
                    ✂
                  </button>
                ) : null}
                {/* Inline crop overlay */}
                {cropTarget && cropTarget.img && (cropTarget.img.id === (galleryImg || img).id) ? (
                  <CropOverlay
                    src={cropTarget.src}
                    aspectRatio={aspectRatio}
                    shapeLabel={currentShape}
                    onSave={(cropBox) => saveCrop(cropTarget.img.id, cropBox)}
                    onCancel={() => setCropTarget(null)}
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {pipeline ? <div className="iv2-shape-row">
        {SHAPES.map((s) => (
          <button
            key={s}
            type="button"
            disabled={busy}
            className={`iv2-shape-pill ${s === currentShape ? 'active' : ''}`}
            onClick={() => setShape(s)}
          >
            {s}
          </button>
        ))}
        {isPlugin ? (
          <button
            type="button"
            className="iv2-shape-pill iv2-recrop-btn"
            disabled={busy}
            onClick={recropAll}
            title="Re-crop all kept images to current shape"
          >
            Re-crop all
          </button>
        ) : null}
      </div> : null}

      {/* Supplier tray — collapsed by default */}
      {supplierTray.length > 0 ? (
        <>
          <button type="button" className="iv2-tray-toggle" onClick={() => setShowTray(!showTray)}>
            {showTray ? '▾' : '▸'} {supplierTray.length} more from supplier
          </button>
          {showTray ? (
            <div className="iv2-tray-grid">
              {supplierTray.map((img) => (
                <div key={img.id} className="iv2-tray-thumb">
                  <img src={img.url} alt="" loading="lazy" />
                  <button type="button" className="iv2-tray-add" disabled={busy} onClick={() => addFromTray(img.id)} title="Add to gallery">+</button>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      {/* Dropped images (hidden when the supplier tray already lists them) */}
      {dropped.length > 0 && supplierTray.length === 0 ? (
        <>
          <button type="button" className="iv2-dropped-toggle" onClick={() => setShowDropped(!showDropped)}>
            Dropped ({dropped.length})
          </button>
          {showDropped ? (
            <div className="iv2-dropped-grid">
              {dropped.map((img) => (
                <div key={img.id} className="iv2-dropped-thumb">
                  {pipelineImgUrl(img, jobId) || img.url ? (
                    <img src={pipelineImgUrl(img, jobId) || img.url} alt="" loading="lazy" />
                  ) : <div className="iv2-pipeline-ph" />}
                  <button type="button" disabled={busy} onClick={() => imageAction('keep', img.id)}>Keep</button>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

    </div>
  );
}
