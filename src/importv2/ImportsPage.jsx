/**
 * Import v2 — Imports page.
 * Store tabs, lane chips with counts, 50-card batch grid, full-width product panel.
 * Keyboard: J/K move, X toggle, Enter open, A approve, Esc close panel.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api.js';
import { Banner, Chip, Tabs } from '../ui.jsx';
import { buildPanelImages, preserveShotIndex, pipelineImgUrl } from '../../server/importv2/panelImages.js';
import { queueReviewJobs, jobIsFlagged, jobTab } from '../../server/importv2/reviewQueue.js';
import { normalizeSizeChartHtml, sizeChartHtmlForListing, localizeSizeChartHtml } from '../../server/importv2/sizeChart.js';
import { findCategory } from '../../server/importv2/categories.js';
import { clampCropBox, maxFitCropBox } from '../../server/importv2/cropMath.js';
import { computeReviewEconomics } from '../../server/importv2/pipelineEconomics.js';
import { landedFieldValue, landedFromField } from './landed.js';
import { deriveSupplierTray, swatchUrlForColour } from '../../server/importv2/colourMatch.js';
import { addOptionValue, removeOptionValue, removeVariant, renameOptionValue, setComboImage, updateVariantFields } from '../../server/importv2/variantEdit.js';
import { sortUniqueSizeValues } from '../../server/importv2/variantSort.js';
import { reconcileOptionsFromVariants } from '../../server/importv2/variantOptions.js';
import { shoeChartForListing } from '../../server/importv2/shoeSizeChartHtml.js';
import { importHash, importRouteFromHash } from './importRoute.js';
import { cropEditorSrc, cropImageSrc, displayImageUrl, imageFallbackUrl, nextCandidateImage, swapToFallbackImage } from '../../server/importv2/imageProxy.js';
import { applyImageOrder, imageOrderKeys, moveKeyToIndex, nearestSlotIndex, stableImageKey } from '../../server/importv2/galleryReorder.js';
import { nextSeoDraft } from './seoDraft.js';

// Two-tab system: Review first (default), then In Progress
const TABS = [
  ['review', 'Review'],
  ['progress', 'In Progress'],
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
  if (stage === 'awaiting_claude') return 'waiting for Claude';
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

function importRoute() {
  return importRouteFromHash(window.location.hash);
}

function writeImportHash(tab, jobId) {
  const next = importHash(tab, jobId);
  if (window.location.hash !== next) window.location.hash = next;
}

export function ImportsPage() {
  const [stores, setStores] = useState([]);
  const [store, setStore] = useState('');
  const [tab, setTabState] = useState(() => importRoute().tab); // 'review' | 'progress'
  const [counts, setCounts] = useState({});
  const [jobs, setJobs] = useState([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [cursor, setCursor] = useState(0);
  const [openJob, setOpenJob] = useState(null);
  const [viewMode, setViewMode] = useState(() => {
    try { return localStorage.getItem('iv2-view') || 'gallery'; } catch { return 'gallery'; }
  });
  const listRef = useRef(null);

  function setTab(next) {
    setTabState(next);
    writeImportHash(next, '');
    setOpenJob(null);
  }

  useEffect(() => {
    function onHash() {
      const route = importRoute();
      setTabState(route.tab);
      if (!route.jobId) setOpenJob(null);
    }
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // Load stores
  useEffect(() => {
    api('/api/stores').then((body) => setStores(body.stores || [])).catch(() => {});
  }, []);

  const refreshCounts = useRef(null);
  refreshCounts.current = () => {
    const params = store ? `?store=${store}` : '';
    return api(`/api/v2/imports/counts${params}`)
      .then((body) => setCounts(body.counts || {}))
      .catch(() => {});
  };
  useEffect(() => { refreshCounts.current?.(); }, [store]);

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
    const active = jobs.some((j) => j.lane === 'pushing' || j.lane === 'failed' || ['queued', 'processing', 'copy', 'cropping', 'fetching'].includes(j.stage));
    const ms = active ? 3000 : 8000;
    const timer = setInterval(() => {
      loadJobs.current?.();
      refreshCounts.current?.();
    }, ms);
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
        writeImportHash(tab, '');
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
        if (job) { writeImportHash(tab, job.id); setOpenJob(job); }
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

  function applyJobPayload(jobId, payload) {
    if (!jobId || !payload) return;
    const nextJson = JSON.stringify(payload);
    setOpenJob((j) => (j && j.id === jobId ? { ...j, payload_json: nextJson } : j));
    setJobs((list) => list.map((j) => (j.id === jobId ? { ...j, payload_json: nextJson } : j)));
  }

  async function refreshOpenJob() {
    if (!openJob) return;
    try {
      // Fetch THIS job, not the newest 50. Older Review rows are often outside that window,
      // and a list refetch would leave the open panel showing stale images.
      const one = await api(`/api/v2/imports/${encodeURIComponent(openJob.id)}`);
      if (one?.job) {
        setOpenJob(one.job);
        setJobs((list) => list.map((j) => (j.id === one.job.id ? one.job : j)));
      }
      refreshCounts.current?.();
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
      await refreshCounts.current?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // Clear selection on tab change
  useEffect(() => {
    setSelected(new Set());
  }, [tab]);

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
    // Card photo candidates: a missing file (e.g. a cleaned-up AI photo) falls through to the
    // next image, or to the supplier photo, instead of a broken icon.
    const candidates = [];
    for (const p of panelImages.slice(0, 6)) {
      candidates.push(displayImageUrl(p.url));
      candidates.push(imageFallbackUrl(p, displayImageUrl(p.url)));
    }
    candidates.push(displayImageUrl(supplierThumb));
    const images = [...new Set(candidates.filter(Boolean))];
    return { title, price, compareAt, image: images[0] || '', images, panelImages, copy, payload };
  }

  async function deleteJobs(ids) {
    if (!ids.length) return;
    const msg = ids.length === 1
      ? 'Delete this import? This cannot be undone.'
      : `Delete ${ids.length} imports? This cannot be undone.`;
    if (!window.confirm(msg)) return;
    const idSet = new Set(ids);
    const removed = jobs.filter((j) => idSet.has(j.id));
    setJobs((rows) => rows.filter((j) => !idSet.has(j.id)));
    setCounts((current) => {
      const next = { ...current };
      for (const job of removed) {
        if (job.lane && next[job.lane] > 0) next[job.lane] -= 1;
        if (['check', 'doubt', 'ready'].includes(job.lane) && next.review > 0) next.review -= 1;
        if (['failed', 'pushing', 'processing'].includes(job.lane) && next.in_progress > 0) next.in_progress -= 1;
      }
      return next;
    });
    setSelected((current) => {
      const next = new Set(current);
      ids.forEach((id) => next.delete(id));
      return next;
    });
    if (openJob && idSet.has(openJob.id)) setOpenJob(null);
    setBusy(true);
    try {
      if (ids.length === 1) {
        await api(`/api/v2/imports/${ids[0]}`, { method: 'DELETE' });
      } else {
        await api('/api/v2/imports/bulk-delete', { method: 'POST', body: { ids } });
      }
      setNotice(`Deleted ${ids.length} import(s).`);
      await loadJobs.current?.();
      await refreshCounts.current?.();
    } catch (err) {
      setError(err.message);
      await loadJobs.current?.();
      await refreshCounts.current?.();
    } finally {
      setBusy(false);
    }
  }

  // Merge check+doubt into review for display counts
  const reviewCount = counts.review ?? ((counts.check || 0) + (counts.doubt || 0) + (counts.ready || 0));
  const progressCount = counts.in_progress ?? ((counts.processing || 0) + (counts.failed || 0) + (counts.pushing || 0));
  const storeOptions = [['', 'All'], ...stores.map((s) => [s.slug, s.name])];

  // Filter jobs by tab — flagged review items go to In Progress
  const REVIEW_LANE_SET = new Set(['check', 'doubt', 'ready']);
  const displayJobs = tab === 'review'
    ? queueReviewJobs(jobs).filter((j) => jobTab(j) === 'review')
    : jobs.filter((j) => jobTab(j) === 'progress');

  function setView(v) {
    setViewMode(v);
    try { localStorage.setItem('iv2-view', v); } catch {}
  }

  function needsAttentionReason(job) {
    const flags = (() => { try { return JSON.parse(job.flags_json || '[]'); } catch { return []; } })();
    if (job.lane === 'failed' || job.stage === 'failed') return 'Failed';
    if (flags.some((f) => f.code === 'estimated_cogs')) return 'Est. COGS';
    if (flags.some((f) => f.code === 'needs_supplier_images')) return 'No supplier imgs';
    if (flags.length) return flags[0].message || flags[0].code;
    return '';
  }

  function timeAgo(d) {
    if (!d) return '';
    const ms = Date.now() - new Date(d).getTime();
    const h = Math.floor(ms / 3600000);
    if (h < 1) return `${Math.max(1, Math.floor(ms / 60000))}m`;
    if (h < 24) return `${h}h`;
    return `${Math.floor(h / 24)}d`;
  }

  return (
    <div className="iv2-page">
      {/* Store segmented control + view toggle */}
      <div className="iv2-controls">
        <Tabs label="Store" value={store} options={storeOptions} onChange={setStore} />
        <div className="iv2-view-toggle">
          <button type="button" className={`iv2-view-btn ${viewMode === 'gallery' ? 'on' : ''}`} onClick={() => setView('gallery')} title="Gallery">▦</button>
          <button type="button" className={`iv2-view-btn ${viewMode === 'list' ? 'on' : ''}`} onClick={() => setView('list')} title="List">☰</button>
        </div>
      </div>

      {/* Two tabs: Review / In Progress */}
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

      {openJob ? (
        <V2Panel
          job={openJob}
          store={stores.find((s) => s.slug === openJob.store_slug)}
          display={jobDisplay(openJob)}
          onClose={() => { writeImportHash(tab, ''); setOpenJob(null); }}
          onPrev={() => stepPanel(-1)}
          onNext={() => stepPanel(1)}
          onJump={setOpenJob}
          onRefresh={refreshOpenJob}
          onApplyPayload={(payload) => applyJobPayload(openJob.id, payload)}
          onDelete={() => deleteJobs([openJob.id])}
          onApprove={() => approveSelected([openJob.id])}
          busy={busy}
          index={reviewQueue.findIndex((j) => j.id === openJob.id)}
          total={reviewQueue.length}
          queueItems={reviewQueue.map((j) => ({ job: j, ...jobDisplay(j) }))}
        />
      ) : (
      <div className="iv2-body">
        {/* Card grid / list */}
        <div className={viewMode === 'list' ? 'iv2-list' : 'iv2-grid'} ref={listRef}>
          {!displayJobs.length ? <p className="empty subtle">No imports here.</p> : null}
          {displayJobs.map((job, i) => {
            const { title, price, compareAt: cardCompare, image, images: cardImages, copy, payload } = jobDisplay(job);
            const on = i === cursor;
            const isFlagged = jobIsFlagged(job);
            const warn = needsAttentionReason(job);
            const storeDot = stores.find((s) => s.slug === job.store_slug);

            if (viewMode === 'list') {
              const econPreview = (() => {
                try { return computeReviewEconomics(payload, copy, undefined, storeDot || { shipping_local: 0, market: 'US', cny_per_currency: 6.858 }); } catch { return {}; }
              })();
              return (
                <div
                  key={job.id}
                  className={`iv2-list-row ${on ? 'focused' : ''}`}
                  tabIndex={on ? 0 : -1}
                  onFocus={() => setCursor(i)}
                  onClick={() => { writeImportHash(tab, job.id); setOpenJob(job); }}
                >
                  {image ? (
                    <img className="iv2-list-thumb" src={image} alt="" loading="lazy" onError={(e) => nextCandidateImage(e, cardImages)} />
                  ) : (
                    <div className="iv2-list-thumb ph">{(title || '?')[0]}</div>
                  )}
                  <span className="iv2-list-title">{title}</span>
                  <span className="iv2-list-store">{storeDot?.name || job.store_slug || ''}</span>
                  <span className="iv2-list-price">{price ? `$${price}` : '—'}</span>
                  <span className="iv2-list-cogs">{econPreview.cogsPct != null ? `${econPreview.cogsPct}%` : '—'}</span>
                  <span className="iv2-list-status">{warn ? <span className="iv2-list-warn">⚠ {warn}</span> : stageLabel(job)}</span>
                  <span className="iv2-list-age">{timeAgo(job.created_at)}</span>
                </div>
              );
            }

            return (
              <article
                key={job.id}
                className={`iv2-card ${on ? 'focused' : ''}`}
                tabIndex={on ? 0 : -1}
                onFocus={() => setCursor(i)}
                onClick={() => { writeImportHash(tab, job.id); setOpenJob(job); }}
              >
                {image ? (
                  <img className="iv2-card-img" src={image} alt="" loading="lazy" onError={(e) => nextCandidateImage(e, cardImages)} />
                ) : (
                  <div className="iv2-card-img ph">{(title || '?')[0]}</div>
                )}
                <div className="iv2-card-info">
                  <p className="iv2-card-title">{title}</p>
                  <div className="iv2-card-price-row">
                    {price ? <span className="iv2-card-price">${price}</span> : null}
                    {cardCompare && Number(cardCompare) > Number(price) ? <span className="iv2-card-compare">${cardCompare}</span> : null}
                    {storeDot ? <span className="iv2-card-store-dot" title={storeDot.name} /> : null}
                    {isFlagged ? <span className="iv2-card-warn" title={warn}>⚠</span> : null}
                  </div>
                  {/* In progress: warning reason + retry */}
                  {tab === 'progress' && warn ? (
                    <p className="iv2-card-warn-line">{warn}{(job.lane === 'failed' || job.stage === 'failed' || /sharp is not defined/i.test(warn)) ? (
                      <button
                        type="button"
                        className="iv2-retry-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          api(`/api/v2/imports/${job.id}/retry`, { method: 'POST', body: {} })
                            .then(() => loadJobs.current?.())
                            .catch((err) => setError(err.message));
                        }}
                      > Retry</button>
                    ) : null}</p>
                  ) : null}
                  <AgentSteps job={job} compact />
                </div>
              </article>
            );
          })}
        </div>
      </div>
      )}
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
    // Queue position / retry badge when job is waiting in the import queue
    let stepLabel = isFailed ? 'Failed' : activeStep.label;
    if (!isFailed) {
      if (job.queue_status === 'queued' && job.queue_position > 1) stepLabel = `#${job.queue_position} in queue`;
      else if (job.queue_status === 'retrying') stepLabel = 'Retrying…';
    }
    return (
      <>
        <div className="iv2-card-progress">
          <div className={`iv2-card-progress-bar ${isFailed ? 'failed' : ''}`} style={{ width: `${pct}%` }} />
        </div>
        <p className="iv2-card-step">{stepLabel}</p>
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

function V2Panel({ job, store, display, onClose, onPrev, onNext, onJump, onRefresh, onApplyPayload, onApprove, onDelete, busy, index, total, queueItems }) {
  const { title, copy, payload, image, panelImages: initialImages, compareAt: displayCompare } = display;
  const flags = (() => { try { return JSON.parse(job.flags_json || '[]'); } catch { return []; } })();
  const [panelImages, setPanelImages] = useState(initialImages || []);
  const [shot, setShot] = useState(0);
  const activeImg = panelImages[shot]?.url || image;
  const shoeChart = shoeChartForListing({
    tags: payload?.tags || payload?.stage1?.tags || [],
    category: [payload?.stage1?.category, payload?.category, copy?.product_type].filter(Boolean).join(' '),
    market: store?.market,
    locale: store?.locale || store?.lang,
    lang: store?.language,
  });
  const sizeChartHtml = shoeChart || sizeChartHtmlForListing(payload, payload.stage1, { lang: store?.language })
    || localizeSizeChartHtml(normalizeSizeChartHtml(copy.size_chart_html || ''), store?.language);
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
  const [draftWeightG, setDraftWeightG] = useState(
    String(reviewEconomics(payload, copy, undefined, store).weightG || payload.weight_g || ''),
  );
  const [draftLanded, setDraftLanded] = useState('');
  const [saveState, setSaveState] = useState({ status: 'idle', message: '' });
  const [readyResult, setReadyResult] = useState(null);
  const [readyOpen, setReadyOpen] = useState(false);
  const [regen, setRegen] = useState({
    title: { ...REGEN_INIT },
    description: { ...REGEN_INIT },
    seo_title: { ...REGEN_INIT },
  });
  // R77: draftGmc removed — gmc_description no longer shown
  const legacyDescOptions = (copy.description_options || []).length > 1;
  const activeDescAngle = copy.description_angle || copy.description_tone || 'Persuasive';
  const prevJobIdRef = useRef(job.id);
  const shotRef = useRef(0);
  const seoFocusedRef = useRef(false);
  const seoSavingRef = useRef(false);
  const seoJobIdRef = useRef(job.id);
  const priceFocusedRef = useRef(false);
  const weightFocusedRef = useRef(false);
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
    setReadyResult(null);
    setReadyOpen(false);
    if (!job.id || job.shopify_product_id) return;
    fetch(`/api/v2/ready-check/${encodeURIComponent(job.id)}`)
      .then((r) => r.ok ? r.json() : null)
      .then((data) => { if (data) setReadyResult(data); })
      .catch(() => {});
  }, [job.id]);

  function refreshReadyCheck() {
    if (!job.id || job.shopify_product_id) return;
    fetch(`/api/v2/ready-check/${encodeURIComponent(job.id)}`)
      .then((r) => r.ok ? r.json() : null)
      .then((data) => { if (data) setReadyResult(data); })
      .catch(() => {});
  }

  useEffect(() => {
    setBrandName(copy.brand_name || '');
    setDraftTitle(copy.title || title || '');
    const jobChanged = seoJobIdRef.current !== job.id;
    if (jobChanged) {
      seoJobIdRef.current = job.id;
      seoFocusedRef.current = false;
      seoSavingRef.current = false;
      priceFocusedRef.current = false;
      weightFocusedRef.current = false;
      setDraftSeo(copy.seo_title || '');
      setDraftPrice(String(copy.price || copy.sale_price || ''));
      setDraftCompare(compareAt > 0 ? String(compareAt) : '');
      setDraftWeightG(String(reviewEconomics(payload, copy, undefined, store).weightG || ''));
    } else {
      if (!seoFocusedRef.current && !seoSavingRef.current) {
        setDraftSeo(nextSeoDraft(copy.seo_title || '', '', { focused: false, saving: false }));
      }
      // Guard price/weight: don't clobber the input while the user is typing.
      if (!priceFocusedRef.current) {
        setDraftPrice(String(copy.price || copy.sale_price || ''));
        setDraftCompare(compareAt > 0 ? String(compareAt) : '');
      }
      if (!weightFocusedRef.current) {
        setDraftWeightG(String(reviewEconomics(payload, copy, undefined, store).weightG || ''));
      }
    }
    setDraftLanded(landedFieldValue(payload, copy, store));
    // R77: draftGmc removed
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
  }, [job.id, copy, title, compareAt, payload.cost_cny, payload.unitPriceRMB, payload.weight_g, payload.landed_cost, payload.landed_cost_override, store]);

  function getActiveBody(field) {
    const chosen = regen[field]?.versions.find((v) => v.chosen);
    if (chosen) return chosen.body;
    if (field === 'description') return copy.description_html || '';
    if (field === 'title') return draftTitle || copy.title || '';
    if (field === 'seo_title') return draftSeo || copy.seo_title || '';
    return '';
  }

  const salePrice = Number(draftPrice) || Number(copy.price || copy.sale_price || 0) || 0;
  const liveWeight = Number(draftWeightG);
  const livePayload = {
    ...payload,
    weight_g: liveWeight > 0 ? liveWeight : payload.weight_g,
  };
  const econ = reviewEconomics(livePayload, copy, salePrice || undefined, store);

  async function persistFields(fields) {
    setSaveState({ status: 'saving', message: 'Saving…' });
    try {
      const r = await api(`/api/v2/items/${job.id}`, { method: 'PATCH', body: fields });
      // Apply the saved copy immediately so this listing's price updates without waiting on a list refetch.
      const nextCopy = r?.payload?.copy;
      if (nextCopy && !priceFocusedRef.current) {
        if (nextCopy.price != null && nextCopy.price !== '') setDraftPrice(String(nextCopy.price));
        if (fields.weight_g !== undefined || fields.cost_cny !== undefined || fields.compare_tier !== undefined || fields.package_dims !== undefined) {
          setDraftCompare(nextCopy.compare_at ? String(nextCopy.compare_at) : '');
        } else if (nextCopy.compare_at != null && nextCopy.compare_at !== '') {
          setDraftCompare(String(nextCopy.compare_at));
        }
      }
      setSaveState({ status: 'saved', message: 'Saved' });
      onRefresh?.();
      refreshReadyCheck();
    } catch (err) {
      setSaveState({ status: 'error', message: err.message || 'Could not save' });
    }
  }

  function commitHeaderPrice() {
    const n = Number(draftPrice);
    const saved = Number(copy.price || copy.sale_price || 0);
    const caRaw = draftCompare === '' || draftCompare == null ? 0 : Number(draftCompare);
    const savedCa = Number(copy.compare_at || 0);
    const priceChanged = Number.isFinite(n) && n > 0 && Math.abs(n - saved) >= 0.005;
    const compareChanged = (Number.isFinite(caRaw) ? caRaw : 0) !== (Number.isFinite(savedCa) ? savedCa : 0);
    if (!priceChanged && !compareChanged) return;
    const body = {};
    if (priceChanged) body.price = n;
    if (compareChanged) body.compare_at = draftCompare;
    persistFields(body);
  }

  async function persistSeo(value) {
    seoSavingRef.current = true;
    try {
      await persistFields({ seo_title: value });
    } finally {
      seoSavingRef.current = false;
      seoFocusedRef.current = false;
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
      const pipelineFailed = job.stage === 'failed' && !job.shopify_push_error && !job.shopify_product_id;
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
    if (onDelete) onDelete();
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
        {job.url && /1688\.com/.test(job.url) ? (
          <a className="iv2-head-link" href={job.url} target="_blank" rel="noreferrer" title="View on 1688">1688 ↗</a>
        ) : null}
        {payload?.competitor_url ? (
          <a className="iv2-head-link" href={payload.competitor_url} target="_blank" rel="noreferrer" title="View original listing">Listing ↗</a>
        ) : null}
        {payload?.competitor_price_converted && payload?.source === 'spy' ? (
          <span className="iv2-head-competitor-price" title="Competitor price in store currency">
            {new Intl.NumberFormat(undefined, { style: 'currency', currency: payload?.competitor_currency || store?.currency || 'USD', currencyDisplay: 'narrowSymbol' }).format(payload.competitor_price_converted)}
          </span>
        ) : null}
        {readyResult && !job.shopify_product_id ? (
          <button
            type="button"
            className={`ready-badge ${readyResult.ok ? 'ready-badge--ok' : 'ready-badge--issues'}`}
            title={readyResult.ok ? 'Ready to push' : `${readyResult.errors.length} error(s), ${readyResult.warnings.length} warning(s)`}
            onClick={() => setReadyOpen((o) => !o)}
          >
            {readyResult.ok ? '✓ Ready' : `✗ ${readyResult.errors.length} issue${readyResult.errors.length !== 1 ? 's' : ''}`}
          </button>
        ) : null}
        <div className="iv2-shop-head-actions">
          <button type="button" className="iv2-head-nav" onClick={onPrev} disabled={index <= 0} aria-label="Previous">‹</button>
          <button type="button" className="iv2-head-nav" onClick={onNext} disabled={index >= total - 1} aria-label="Next">›</button>
          <button type="button" className="iv2-head-delete" onClick={doDelete} title="Delete import">Delete</button>
          {job.lane === 'pushing' ? (
            <>
              {job.shopify_product_id ? <a className="ui-btn iv2-panel-approve" href={shopAdminUrl(store, job.shopify_product_id)} target="_blank" rel="noreferrer">Open in Shopify</a> : null}
              <button type="button" className="ui-btn solid iv2-panel-approve" disabled>{job.shopify_product_id ? 'Finishing in Shopify…' : 'Pushing…'}</button>
            </>
          ) : job.lane === 'done' && job.shopify_product_id ? (<>
            <a className="ui-btn iv2-panel-approve" href={shopAdminUrl(store, job.shopify_product_id)} target="_blank" rel="noreferrer">Open in Shopify</a>
            {onApprove ? <button type="button" className="ui-btn solid iv2-panel-approve" disabled={busy} onClick={onApprove} title="Create a new Shopify draft">Re-push</button> : null}
          </>) : onApprove ? (
            <button type="button" className="ui-btn solid iv2-panel-approve" disabled={busy || job.lane === 'pushing'} onClick={onApprove} title="Approve → Shopify draft">
              {job.shopify_product_id ? 'Re-push' : 'Approve'}
            </button>
          ) : null}
        </div>
      </header>

      {job.shopify_push_error && job.lane === 'failed' ? <p className="iv2-eye-error">{job.shopify_push_error}</p> : null}
      {readyOpen && readyResult && !readyResult.ok ? (
        <div className="ready-panel">
          {readyResult.errors.map((e) => (
            <div key={e.code} className="ready-row ready-row--error"><span className="ready-code">{e.code}</span><span className="ready-msg">{e.message}</span></div>
          ))}
          {readyResult.warnings.map((w) => (
            <div key={w.code} className="ready-row ready-row--warn"><span className="ready-code">{w.code}</span><span className="ready-msg">{w.message}</span></div>
          ))}
        </div>
      ) : null}
      <div className="iv2-panel-body iv2-panel-shopify">
        <div className="iv2-shop-media">
          {activeImg ? (
            <img
              key={activeImg}
              className="iv2-shop-hero"
              src={activeImg}
              alt=""
              onError={(e) => swapToFallbackImage(e, panelImages[shot])}
              style={{ aspectRatio: (() => { const p = (payload.image_pipeline?.shape || '1:1').split(':').map(Number); return `${p[0] || 1}/${p[1] || 1}`; })() }}
              onDoubleClick={() => {
                const current = panelImages[shot];
                if (!current) return;
                const galleryImg = (payload.image_pipeline?.gallery || []).find(
                  (g) => (g.id && g.id === current.id) || pipelineImgUrl(g, job.id) === current.url,
                );
                const cropFrom = { ...current, ...(galleryImg || {}), crop_box: galleryImg?.crop_box || current.crop_box || null };
                const src = cropEditorSrc(cropFrom, job.id) || displayImageUrl(galleryImg?.source_url || current.source_url || current.url);
                const generated = current.type === 'generated' || /\/m\/[a-f0-9]{20,}/i.test(String(src || ''));
                if ((job.source === 'plugin' || generated) && src) {
                  window.dispatchEvent(new CustomEvent('iv2-open-crop', {
                    detail: {
                      img: { ...(galleryImg || current), id: galleryImg?.id || current.id },
                      src,
                      cropBox: galleryImg?.crop_box || current.crop_box || null,
                    },
                  }));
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
            onApplyPayload={onApplyPayload}
            panelImages={panelImages}
            shot={shot}
            setShot={setShot}
            onDropImage={(imageId) => {
              setPanelImages((imgs) => imgs.filter((im) => {
                if (!imageId) return true;
                if (im.id && im.id === imageId) return false;
                if (im.filename && im.filename === imageId) return false;
                const url = String(im.url || '');
                if (url && (url === imageId || url.includes(imageId))) return false;
                return true;
              }));
              setShot((i) => {
                const img = panelImages[i];
                if (img && (img.id === imageId || img.url === imageId || String(img.url || '').includes(imageId))) return 0;
                return i;
              });
            }}
            onReorder={(keys) => {
              const current = panelImages[shot];
              const next = applyImageOrder(panelImages, keys);
              setPanelImages(next);
              const idx = current ? next.indexOf(current) : -1;
              if (idx >= 0) setShot(idx);
            }}
            onCropped={(pairs) => {
              if (!pairs?.length) return;
              setPanelImages((imgs) => imgs.map((im) => {
                const hit = pairs.find((p) => {
                  if (!p?.id) return false;
                  if (p.id === im.id || p.id === im.filename) return true;
                  const url = String(im.url || '');
                  return url.includes(`/m/${p.id}`) || url.includes(`/${p.id}`);
                });
                if (!hit?.url) return im;
                return { ...im, id: im.id || hit.id, url: hit.url, crop_rev: hit.rev };
              }));
            }}
          />
        </div>

        <div className="iv2-shop-info">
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
              onFocus={() => { seoFocusedRef.current = true; }}
              onBlur={() => {
                if (draftSeo !== (copy.seo_title || '')) persistSeo(draftSeo);
                else seoFocusedRef.current = false;
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.currentTarget.blur();
                }
              }}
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
                  onBlur={() => commitHeaderPrice()}
                />
              </label>
              <label className="iv2-mini-label">Compare at
                <input
                  type="text"
                  inputMode="decimal"
                  value={draftCompare}
                  onChange={(e) => setDraftCompare(e.target.value)}
                  onBlur={() => commitHeaderPrice()}
                />
              </label>
            </div>
          ) : null}

          <CostCalculator
            econ={econ}
            draftLanded={draftLanded}
            setDraftLanded={setDraftLanded}
            draftWeightG={draftWeightG}
            setDraftWeightG={setDraftWeightG}
            draftPrice={draftPrice}
            setDraftPrice={setDraftPrice}
            persistFields={persistFields}
            store={store}
            payload={payload}
            priceFocusedRef={priceFocusedRef}
            weightFocusedRef={weightFocusedRef}
          />
          <VariantPricingTable
            variantPricing={payload.variant_pricing}
            jobId={job.id}
            onRefresh={onRefresh}
            masterPrice={draftPrice}
            masterCompare={draftCompare}
            savedCompareAt={String(copy.compare_at || '')}
          />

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
            {(() => {
              const descText = (getActiveBody('description') || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
              const n = descText.length;
              const ok = n >= 600 && n <= 1000;
              return n > 0 ? <p className="iv2-desc-chars" style={{ color: ok ? 'var(--text-muted, #999)' : '#d4a017', fontSize: '11px', margin: '4px 0 0', fontVariantNumeric: 'tabular-nums' }}>{n} chars &middot; target 650&ndash;950</p> : null;
            })()}
          </div>

          <SizeChartRepick
            jobId={job.id}
            sizeChartHtml={sizeChartHtml}
            sizeChartImg={sizeChartImg}
            candidates={payload.sizeChartCandidates}
            trayImages={(payload.image_pipeline?.tray || []).filter((t) => t.url)}
            onRefresh={onRefresh}
          />

          <ApplyGalleryToAllStores jobId={job.id} groupId={job.group_id} payload={payload} />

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

function shopAdminUrl(store, productId) {
  const domain = String(store?.shopify_domain || store?.shop_domain || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  const num = String(productId || '').replace(/\D/g, '');
  if (!domain || !num) return '#';
  return `https://${domain}/admin/products/${num}`;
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

function CostCalculator({ econ, draftLanded, setDraftLanded, draftWeightG, setDraftWeightG, draftPrice, setDraftPrice, persistFields, store, payload, priceFocusedRef, weightFocusedRef }) {
  const bd = econ.breakdown;
  const [infoOpen, setInfoOpen] = useState(false);
  const [dimsOpen, setDimsOpen] = useState(false);
  const dims = payload?.package_dims || {};
  const [draftL, setDraftL] = useState(String(dims.lengthCm || ''));
  const [draftW, setDraftW] = useState(String(dims.widthCm || ''));
  const [draftH, setDraftH] = useState(String(dims.heightCm || ''));
  const isUK = store?.market === 'UK';
  const currencySym = store?.currency_symbol || (isUK ? '£' : '$');
  const currencyCode = store?.currency || (isUK ? 'GBP' : 'USD');
  const landedEditable = !econ.landedComputable;

  function commitWeight() {
    const n = Number(draftWeightG);
    if (Number.isFinite(n) && n > 0) {
      persistFields({ weight_g: n });
      // Recalculate landed display after weight change
      setTimeout(() => setDraftLanded(landedFieldValue({ ...payload, weight_g: n, landed_cost_override: false }, payload?.copy || {}, store)), 50);
    }
  }
  function commitPrice() {
    const n = Number(draftPrice);
    if (!(Number.isFinite(n) && n > 0)) return;
    // Only a price the user actually changed becomes a manual override (blur with no edit must not lock it).
    const saved = Number(payload?.copy?.price ?? payload?.copy?.sale_price ?? 0);
    if (Math.abs(n - saved) < 0.005) return;
    persistFields({ price: n });
  }
  function commitLanded() {
    if (!landedEditable) return;
    const n = landedFromField(draftLanded);
    if (n > 0) persistFields({ landed_cost: n });
  }
  function commitDims() {
    const d = {};
    const l = Number(draftL); if (Number.isFinite(l) && l > 0) d.lengthCm = l;
    const w = Number(draftW); if (Number.isFinite(w) && w > 0) d.widthCm = w;
    const h = Number(draftH); if (Number.isFinite(h) && h > 0) d.heightCm = h;
    persistFields({ package_dims: d });
  }

  const cb = cogsBand(econ.cogsPct);
  const bb = beroasBand(econ.beroas);

  return (
    <div className="iv2-calc">
      <button
        type="button"
        className="iv2-calc-info"
        onClick={() => bd && setInfoOpen((o) => !o)}
        title="Cost breakdown"
        aria-label="Cost breakdown"
      >i</button>
      <label className="iv2-calc-cell">
        <span className="iv2-calc-k">Price</span>
        <span className="iv2-calc-val">
          <span className="iv2-calc-sym">{currencySym}</span>
          <input
            type="text"
            inputMode="decimal"
            aria-label="Price"
            value={draftPrice}
            onChange={(e) => setDraftPrice(e.target.value)}
            onFocus={() => { if (priceFocusedRef) priceFocusedRef.current = true; }}
            onBlur={() => { if (priceFocusedRef) priceFocusedRef.current = false; commitPrice(); }}
            onKeyDown={(e) => e.key === 'Enter' && commitPrice()}
          />
        </span>
      </label>
      <div className="iv2-calc-cell">
        <span className="iv2-calc-k">COGS%</span>
        <span className={`iv2-calc-v iv2-band-${cb}`}>{econ.cogsPct != null ? `${econ.cogsPct}%` : '—'}</span>
      </div>
      <label className="iv2-calc-cell">
        <span className="iv2-calc-k">Weight</span>
        <span className="iv2-calc-val">
          <input
            type="text"
            inputMode="decimal"
            aria-label="Weight"
            value={draftWeightG}
            onChange={(e) => setDraftWeightG(e.target.value)}
            onFocus={() => { if (weightFocusedRef) weightFocusedRef.current = true; }}
            onBlur={() => { if (weightFocusedRef) weightFocusedRef.current = false; commitWeight(); }}
            onKeyDown={(e) => e.key === 'Enter' && commitWeight()}
          />
          <span className="iv2-calc-sym">g</span>
        </span>
      </label>
      <div className="iv2-calc-cell">
        <span className="iv2-calc-k">BEROAS</span>
        <span className={`iv2-calc-v iv2-band-${bb}`}>{econ.beroas ?? '—'}</span>
      </div>
      <label className="iv2-calc-cell">
        <span className="iv2-calc-k">Landed{landedEditable ? ' (manual)' : ''}</span>
        <span className="iv2-calc-val">
          <span className="iv2-calc-sym">{currencySym}</span>
          {landedEditable ? (
            <input
              type="text"
              inputMode="decimal"
              aria-label="Landed Cost"
              value={draftLanded}
              onChange={(e) => setDraftLanded(e.target.value)}
              onBlur={commitLanded}
              onKeyDown={(e) => e.key === 'Enter' && commitLanded()}
            />
          ) : (
            <span className="iv2-calc-ro" aria-label="Landed Cost">{draftLanded || '—'}</span>
          )}
        </span>
      </label>
      <div className="iv2-calc-cell">
        <span className="iv2-calc-k">Margin</span>
        <span className={`iv2-calc-v iv2-band-${cb}`}>{econ.margin != null ? `${currencySym}${econ.margin.toFixed(2)}` : '—'}</span>
      </div>
      {bd && infoOpen ? (
        <div className="iv2-calc-pop">
          <span>Product ¥{bd.productCny.toFixed(2)}</span>
          {bd.domesticCny > 0 ? <span>Dom ¥{bd.domesticCny.toFixed(2)}</span> : null}
          <span>Freight ¥{bd.freightCny.toFixed(2)}</span>
          <span>Plat ¥{bd.platformCny.toFixed(2)}</span>
          <span>{currencyCode}</span>
        </div>
      ) : null}
      <details className="iv2-calc-dims" open={dimsOpen} onToggle={(e) => setDimsOpen(e.currentTarget.open)}>
        <summary className="iv2-calc-dims-sum">Package dimensions</summary>
        <div className="iv2-calc-dims-row">
          <label className="iv2-calc-dim">
            <span>L</span>
            <input type="text" inputMode="decimal" value={draftL} onChange={(e) => setDraftL(e.target.value)} onBlur={commitDims} aria-label="Length cm" />
          </label>
          <span className="iv2-calc-dim-x">×</span>
          <label className="iv2-calc-dim">
            <span>W</span>
            <input type="text" inputMode="decimal" value={draftW} onChange={(e) => setDraftW(e.target.value)} onBlur={commitDims} aria-label="Width cm" />
          </label>
          <span className="iv2-calc-dim-x">×</span>
          <label className="iv2-calc-dim">
            <span>H</span>
            <input type="text" inputMode="decimal" value={draftH} onChange={(e) => setDraftH(e.target.value)} onBlur={commitDims} aria-label="Height cm" />
          </label>
          <span className="iv2-calc-dim-unit">cm</span>
        </div>
      </details>
    </div>
  );
}

/* B1b — Apply gallery to sibling store jobs.
 * Auto-sync (R24) keeps siblings in sync after every image edit; this button is
 * a fallback and shows a quiet "Synced" indicator when siblings are already in sync. */
function ApplyGalleryToAllStores({ jobId, groupId, payload }) {
  const [siblings, setSiblings] = useState(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    // Probe even when groupId is absent — R24 finds siblings by url_key too
    api(`/api/v2/jobs/${jobId}/apply-gallery`, { method: 'POST', body: { dry_run: true } })
      .then((r) => setSiblings(r.siblings || []))
      .catch(() => {});
  }, [jobId]);

  if (!siblings?.length) return null;

  const syncRev = payload?._gallery_sync_rev;
  const alreadySynced = done || (syncRev != null && syncRev > 0);

  async function applyAll() {
    setBusy(true);
    try {
      await api(`/api/v2/jobs/${jobId}/apply-gallery`, { method: 'POST' });
      setDone(true);
    } catch { /* ignore */ }
    setBusy(false);
  }

  if (alreadySynced) {
    return (
      <div className="iv2-apply-gallery iv2-apply-gallery--synced">
        <span className="iv2-apply-gallery-status">
          Synced to {siblings.length} other store{siblings.length > 1 ? 's' : ''}
        </span>
        <button type="button" className="iv2-apply-gallery-btn iv2-apply-gallery-btn--minor" disabled={busy} onClick={applyAll}>
          {busy ? 'Re-syncing\u2026' : 'Re-sync'}
        </button>
      </div>
    );
  }

  return (
    <div className="iv2-apply-gallery">
      <button type="button" className="iv2-apply-gallery-btn" disabled={busy} onClick={applyAll}>
        {busy ? 'Applying\u2026' : `Apply gallery to ${siblings.length} other store${siblings.length > 1 ? 's' : ''}`}
      </button>
    </div>
  );
}

/* B2 — Variant pricing table (grouped mode only) */
function VariantPricingTable({ variantPricing, jobId, onRefresh, masterPrice, masterCompare, savedCompareAt }) {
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
      {groups.length > 1 && (
        <div className="iv2-vp-apply-all">
          <button type="button" className="iv2-vp-apply-btn" disabled={saving !== null} onClick={async () => {
            // Read master Price box; fall back to copy.price. Never use a group's computed price.
            const rawMaster = Number(masterPrice);
            const rawCopy = groups.length ? undefined : undefined; // unused
            const price = rawMaster > 0 ? rawMaster : undefined;
            if (!price) return;
            // Determine compare: if master compare box differs from saved, send it; else derive.
            const body = { price };
            const masterCaNum = Number(masterCompare);
            if (masterCompare !== '' && masterCompare !== savedCompareAt && masterCaNum > 0) {
              body.compare_at = masterCaNum;
            } else {
              body.derive_compare = true;
            }
            setSaving('__all__');
            try {
              await api(`/api/v2/items/${jobId}`, { method: 'PATCH', body: { variant_group_all: body } });
              onRefresh?.();
            } catch { /* ignore */ }
            setSaving(null);
          }}>Apply to all</button>
        </div>
      )}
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
    <details className="iv2-collapsible" open={!hasContent ? true : undefined}>
      <summary>Size chart {!hasContent ? <span className="iv2-sc-missing">· Missing — paste, pick or upload</span> : null} {busy ? <span className="iv2-sc-busy">…</span> : null}</summary>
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
              <img src={displayImageUrl(c.url)} alt="" loading="lazy" />
            </button>
          ))}
          {tray.map((t, i) => (
            <button key={t.url || i} type="button" className="iv2-sc-thumb" onClick={() => handleSelect(t.url)} disabled={busy}>
              <img src={displayImageUrl(t.url)} alt="" loading="lazy" />
            </button>
          ))}
        </div>
      ) : null}
      {pasteMode === 'html' ? (
        <div className="iv2-sc-paste">
          <textarea
            className="iv2-sc-paste-input"
            rows={4}
            placeholder="Paste a size table (text / HTML) or a screenshot…"
            value={pasteVal}
            onChange={(e) => setPasteVal(e.target.value)}
            onPaste={(e) => {
              // R107: a pasted screenshot goes straight to size-chart OCR.
              const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
              if (!file) return;
              e.preventDefault();
              const reader = new FileReader();
              reader.onload = () => doAction({ action: 'paste', imageDataUrl: String(reader.result || '') });
              reader.readAsDataURL(file);
            }}
          />
          <button type="button" className="iv2-sc-btn" onClick={handlePasteHtml} disabled={busy || !pasteVal.trim()}>Apply</button>
        </div>
      ) : null}
    </details>
  );
}

const TIERS = [
  { key: 'deep', label: '49%' },
  { key: 'mid', label: '30%' },
  { key: 'light', label: '10%' },
  { key: 'none', label: 'None' },
];

function CompareTierPill({ tier, onTier }) {
  const active = tier || 'deep';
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
    <select
      className="iv2-angle-select"
      value={active || 'Persuasive'}
      disabled={loading}
      onChange={(e) => onPick(e.target.value)}
      aria-label="Description tone"
    >
      {DESCRIPTION_ANGLES.map((angle) => (
        <option key={angle} value={angle}>{angle}</option>
      ))}
    </select>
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

function groupPrice(payload, skuId) {
  const groups = payload.variant_pricing?.groups || [];
  const hit = groups.find((g) => (g.sku_ids || []).map(String).includes(String(skuId || '')));
  const n = Number(hit?.price);
  return n > 0 ? n : null;
}

function variantSlice(payload) {
  return {
    shopifyOptions: payload.shopifyOptions || [],
    variantCombinations: payload.variantCombinations || [],
    _cleanedColours: payload._cleanedColours || [],
    variant_pricing: payload.variant_pricing || null,
    variantPricesStock: payload.variantPricesStock || {},
    _colourRenames: payload._colourRenames || {},
    generated_images: payload.generated_images || [],
    image_pipeline: { variantImages: { ...(payload.image_pipeline?.variantImages || {}) } },
    stage1: payload.stage1,
    cost_cny: payload.cost_cny,
    weight_g: payload.weight_g,
  };
}

function VariantChips({ job, payload, onRefresh }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(null);
  const [variantError, setVariantError] = useState('');
  const [adding, setAdding] = useState('');
  const [addName, setAddName] = useState('');
  const [pickingSku, setPickingSku] = useState('');
  const [pickingColour, setPickingColour] = useState(null);
  const [swatchOverrides, setSwatchOverrides] = useState({});
  const [renaming, setRenaming] = useState(null);
  const [busy, setBusy] = useState(false);
  const [regen, setRegen] = useState('');
  const view = editing && draft ? draft : payload;
  const gallery = buildPanelImages(payload, job.id);
  // Every real option axis (Colour, Size, Model, Style...) — rebuilt from the variant rows if shopifyOptions lost one.
  const axes = reconcileOptionsFromVariants(view).options;
  const colourAxis = axes.find((a) => a.isColor);
  const sizeAxis = axes.find((a) => a.isSize && !a.isColor);
  const colours = colourAxis ? colourAxis.values : [];
  const sizes = sizeAxis ? sizeAxis.values : [];
  const otherAxes = axes.filter((a) => a !== colourAxis && a !== sizeAxis);
  // Edit rows: each real axis; offer an empty Size row only when no second axis exists yet.
  const editRows = axes.map((a) => ({
    key: a.isColor ? 'colour' : a.isSize ? 'size' : a.name,
    label: a.isColor ? 'Colour' : a.isSize ? 'Size' : a.name,
    values: a.isSize && !a.isColor ? sortUniqueSizeValues(a.values, { shoe: a.values.every((n) => /^-?\d+(\.\d+)?$/.test(String(n).trim())) }) : a.values,
  }));
  if (!colourAxis && !axes.length) editRows.push({ key: 'colour', label: 'Colour', values: [] });
  if (!sizeAxis && axes.length < 2) editRows.push({ key: 'size', label: 'Size', values: [] });
  const combos = view.variantCombinations || [];

  useEffect(() => {
    setEditing(false);
    setDraft(null);
    setVariantError('');
    setAdding('');
    setPickingColour(null);
    setSwatchOverrides({});
  }, [job.id]);

  useEffect(() => {
    if (!pickingColour) return undefined;
    function onDoc(e) {
      if (!e.target.closest?.('.iv2-variant-chip.colour')) setPickingColour(null);
    }
    function onKey(e) {
      if (e.key === 'Escape') setPickingColour(null);
    }
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [pickingColour]);

  async function pickColourThumb(colour, img) {
    const imageId = img.id || img.filename || img.url;
    const url = img.url || img.pipeline_url;
    if (!imageId || !url) return;
    setSwatchOverrides((current) => ({ ...current, [colour]: url }));
    setPickingColour(null);
    try {
      await api(`/api/v2/jobs/${job.id}/images`, {
        method: 'POST',
        body: { action: 'set_variant_image', colour, imageId },
      });
      onRefresh?.();
    } catch (err) {
      setSwatchOverrides((current) => {
        const next = { ...current };
        delete next[colour];
        return next;
      });
      setVariantError(err.message || 'Could not set thumbnail');
    }
  }

  async function regenColours(list, { onlyMissing = false } = {}) {
    setRegen(list.length ? list[0] : (onlyMissing ? 'missing' : '*'));
    setVariantError('');
    try {
      const res = await api(`/api/v2/jobs/${job.id}/images`, {
        method: 'POST',
        body: { action: 'regen_colour_images', colours: list, only_missing: onlyMissing || undefined },
      });
      if (res?.errors?.length) setVariantError(res.errors[0]);
      onRefresh?.();
    } catch (err) {
      setVariantError(err.message || 'Could not regenerate');
    }
    setRegen('');
  }

  function mutate(fn) {
    setDraft((current) => {
      const next = structuredClone(current || variantSlice(payload));
      const result = fn(next);
      if (result?.error) {
        setVariantError(result.error);
        return current;
      }
      setVariantError('');
      return next;
    });
    setEditing(true);
  }

  function beginEdit() {
    setDraft(variantSlice(payload));
    setEditing(true);
    setVariantError('');
    setAdding('');
    setAddName('');
  }

  function addValue(kind) {
    const name = addName.trim();
    if (!name) return;
    mutate((next) => addOptionValue(next, { option: kind, name }));
    setAddName('');
    setAdding('');
  }

  async function saveEdit() {
    if (!draft) { setEditing(false); return; }
    setBusy(true);
    setVariantError('');
    try {
      await api(`/api/v2/jobs/${job.id}/images`, { method: 'POST', body: { action: 'replace_variants', draft } });
      setEditing(false);
      setDraft(null);
      onRefresh?.();
    } catch (err) {
      setVariantError(err.message || 'Could not save variants');
    }
    setBusy(false);
  }

  const numericSizes = sizes.length > 0 && sizes.every((n) => /^-?\d+(\.\d+)?$/.test(String(n).trim()));
  const sizePills = sortUniqueSizeValues(sizes, { shoe: numericSizes });

  function commitRename(kind, from, value) {
    const next = String(value || '').trim();
    setRenaming(null);
    if (!next || next === from) return;
    mutate((draftPayload) => renameOptionValue(draftPayload, { option: kind, from, to: next }));
  }

  return (
    <div className="iv2-variant-block">
      <div className="iv2-var-head">
        <span className="iv2-field-label">Variants</span>
        {editing ? (
          <span className="iv2-var-actions">
            <button type="button" className="iv2-var-text" onClick={() => { setEditing(false); setDraft(null); setVariantError(''); }}>Cancel</button>
            <button type="button" className="iv2-var-done" disabled={busy} onClick={saveEdit}>Done</button>
          </span>
        ) : (
          <button type="button" className="iv2-var-text" onClick={beginEdit}>Edit variants</button>
        )}
      </div>
      {variantError ? <p className="iv2-eye-error">{variantError}</p> : null}
      {editing ? (
        <>
          {editRows.map(({ key: kind, label, values }) => {
            return (
              <div key={kind} className="iv2-opt-row">
                <span className="iv2-opt-k">{label}</span>
                <div className="iv2-variant-chips">
                  {values.map((name) => (
                    renaming?.kind === kind && renaming.from === name ? (
                      <input
                        key={`${kind}-${name}-rename`}
                        className="iv2-chip-input"
                        autoFocus
                        aria-label={`Rename ${name}`}
                        defaultValue={name}
                        onBlur={(e) => commitRename(kind, name, e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
                          if (e.key === 'Escape') setRenaming(null);
                        }}
                      />
                    ) : (
                    <span key={name} className="iv2-value-chip">
                      <button type="button" className="iv2-value-name" onClick={() => setRenaming({ kind, from: name })}>{name}</button>
                      <button type="button" aria-label={`Remove ${name}`} onClick={() => mutate((next) => removeOptionValue(next, { option: kind, value: name }))}>×</button>
                    </span>
                    )
                  ))}
                  {adding === kind ? (
                    <input
                      className="iv2-chip-input"
                      autoFocus
                      aria-label={`Add ${label}`}
                      value={addName}
                      placeholder="Add"
                      onChange={(e) => setAddName(e.target.value)}
                      onBlur={() => { if (!addName.trim()) setAdding(''); }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') { e.preventDefault(); addValue(kind); }
                        if (e.key === 'Escape') setAdding('');
                      }}
                    />
                  ) : (
                    <button type="button" className="iv2-value-add" onClick={() => { setAdding(kind); setAddName(''); }}>+ add</button>
                  )}
                </div>
              </div>
            );
          })}
          <div className="iv2-var-table-wrap">
            <table className="iv2-var-table iv2-var-edit">
              <tbody>
                {combos.map((combo) => {
                  const parts = combo.optionValues || [];
                  const label = combo.label || parts.filter(Boolean).join(' / ');
                  const price = combo.sale_price ?? groupPrice(view, combo.skuId) ?? '';
                  return (
                    <tr key={combo.skuId || label}>
                      <td className="iv2-var-name">{label}</td>
                      <td>
                        <input
                          aria-label={`Price ${label}`}
                          className="iv2-var-input"
                          inputMode="decimal"
                          defaultValue={price}
                          key={`${combo.skuId}-price-${price}`}
                          onBlur={(e) => mutate((next) => updateVariantFields(next, { skuId: combo.skuId, salePrice: e.target.value }))}
                        />
                      </td>
                      <td>
                        <button type="button" className="iv2-var-text" onClick={() => setPickingSku(pickingSku === combo.skuId ? '' : combo.skuId)}>Image</button>
                      </td>
                      <td>
                        <button type="button" className="iv2-variant-x" aria-label={`Remove ${label}`} onClick={() => mutate((next) => removeVariant(next, { label, skuId: combo.skuId }))}>×</button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {pickingSku && gallery.length ? (
            <div className="iv2-colour-picker">
              {gallery.slice(0, 12).map((img) => (
                <button
                  key={img.url}
                  type="button"
                  className="iv2-colour-picker-btn"
                  onClick={() => {
                    mutate((next) => setComboImage(next, { skuId: pickingSku, imageUrl: img.url }));
                    setPickingSku('');
                  }}
                >
                  <img src={displayImageUrl(img.url)} alt="" loading="lazy" />
                </button>
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <div className="iv2-variant-pills">
          {colours.length > 1 || (colours.length === 1 && !sizePills.length && !otherAxes.length) ? (
            <div className="iv2-variant-group">
              <span className="iv2-field-label">
                Colour
                <button
                  type="button"
                  className="iv2-regen-btn"
                  disabled={!!regen}
                  title="Regenerate every colour's AI photo from its thumbnail"
                  onClick={() => regenColours([])}
                >{regen === '*' ? '…' : '↻ All'}</button>
                {(payload.generated_images || []).length > 0 ? (
                  <button
                    type="button"
                    className="iv2-regen-btn iv2-regen-missing-btn"
                    disabled={!!regen}
                    title="Regenerate only colours whose AI image file is missing"
                    onClick={() => regenColours([], { onlyMissing: true })}
                  >{regen === 'missing' ? '…' : '↻ Missing'}</button>
                ) : null}
              </span>
              <div className="iv2-variant-chips">
                {colours.map((name) => {
                  const thumb = swatchOverrides[name] || swatchUrlForColour(name, payload, job.id);
                  return (
                    <span key={name} className="iv2-variant-chip colour">
                      <button
                        type="button"
                        className="iv2-variant-swatch"
                        title="Set colour thumbnail"
                        aria-label={`Set thumbnail for ${name}`}
                        onClick={() => setPickingColour(pickingColour === name ? null : name)}
                      >
                        {thumb ? <img src={displayImageUrl(thumb)} alt="" onError={(e) => swapToFallbackImage(e, { url: thumb })} /> : <span className="iv2-swatch-empty" />}
                      </button>
                      <span className="iv2-variant-chip-name">{name}</span>
                      <button
                        type="button"
                        className="iv2-regen-btn"
                        disabled={!!regen}
                        title={`Regenerate ${name} photo from its thumbnail`}
                        aria-label={`Regenerate ${name} photo`}
                        onClick={() => regenColours([name])}
                      >{regen === name ? '…' : '↻'}</button>
                      {pickingColour === name && gallery.length ? (
                        <div className="iv2-swatch-pop" role="listbox" aria-label={`Choose thumbnail for ${name}`}>
                          {gallery.slice(0, 16).map((img) => (
                            <button
                              key={img.url}
                              type="button"
                              className={`iv2-swatch-pop-btn ${thumb === img.url ? 'on' : ''}`}
                              onClick={() => pickColourThumb(name, img)}
                            >
                              <img src={displayImageUrl(img.url)} alt="" loading="lazy" />
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </span>
                  );
                })}
              </div>
            </div>
          ) : null}
          {sizePills.length ? (
            <div className="iv2-variant-group">
              <span className="iv2-field-label">Size</span>
              <div className="iv2-variant-chips">
                {sizePills.map((name) => <span key={name} className="iv2-variant-chip size">{name}</span>)}
              </div>
            </div>
          ) : null}
          {otherAxes.map((axis) => (
            <div key={axis.name} className="iv2-variant-group">
              <span className="iv2-field-label">{axis.name}</span>
              <div className="iv2-variant-chips">
                {axis.values.map((name) => <span key={name} className="iv2-variant-chip size">{name}</span>)}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Crop modal — centred popup showing the image large (80vh). */
function shapeLabelFor(ratio) {
  const presets = [[1, '1:1'], [4 / 5, '4:5'], [2 / 3, '2:3'], [3 / 4, '3:4']];
  const hit = presets.find(([value]) => Math.abs(value - ratio) < 0.01);
  return hit ? hit[1] : '1:1';
}

function CropOverlay({ src, aspectRatio, existingBox, onSave, onCancel }) {
  const stageRef = useRef(null);
  const imgRef = useRef(null);
  const boxRef = useRef(null); // DOM ref to the crop box div
  const [box, setBox] = useState(null); // fractions 0-1 (committed state)
  const dragRef = useRef(null);
  const rafRef = useRef(null);
  const imgLoadedRef = useRef(false);
  const imageAspectRef = useRef(1);
  const arRef = useRef(aspectRatio > 0 ? aspectRatio : 1);
  const committedBoxRef = useRef(null); // tracks latest committed box for save

  function fitBox(ar, imgAr, preferExisting) {
    if (preferExisting && existingBox && existingBox.width > 0.05 && existingBox.height > 0.05) {
      return clampCropBox(existingBox, ar, imgAr);
    }
    return maxFitCropBox(ar, imgAr);
  }

  function initBox() {
    if (imgLoadedRef.current) return;
    imgLoadedRef.current = true;
    const nw = imgRef.current?.naturalWidth || 1;
    const nh = imgRef.current?.naturalHeight || 1;
    imageAspectRef.current = nw / nh;
    const ar = aspectRatio > 0 ? aspectRatio : 1;
    arRef.current = ar;
    const initial = fitBox(ar, imageAspectRef.current, true);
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
    dragRef.current = { mode: 'move', startX: e.clientX, startY: e.clientY, startBox: { ...b }, iw: rect.width, ih: rect.height };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* move and up still arrive on touch */ }
  }

  function onPointerDownSE(e) {
    const rect = imgRef.current?.getBoundingClientRect();
    const b = committedBoxRef.current;
    if (!rect || !b) return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = { mode: 'se', startX: e.clientX, startY: e.clientY, startBox: { ...b }, iw: rect.width, ih: rect.height };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* move and up still arrive on touch */ }
  }

  function onPointerMove(e) {
    const d = dragRef.current;
    if (!d) return;
    const dx = (e.clientX - d.startX) / d.iw;
    const dy = (e.clientY - d.startY) / d.ih;
    const s = d.startBox;
    const ar = arRef.current || 1;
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
    onSave(b, shapeLabelFor(localAR));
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

  const ASPECT_PRESETS = [
    { label: '1:1', value: 1 },
    { label: '4:5', value: 4 / 5 },
    { label: '2:3', value: 2 / 3 },
    { label: '3:4', value: 3 / 4 },
  ];

  const [localAR, setLocalAR] = useState(aspectRatio);
  function switchAR(ar) {
    arRef.current = ar;
    setLocalAR(ar);
    imgLoadedRef.current = false;
    const nw = imgRef.current?.naturalWidth || 1;
    const nh = imgRef.current?.naturalHeight || 1;
    const imgAr = nw / nh;
    imageAspectRef.current = imgAr;
    const initial = maxFitCropBox(ar, imgAr);
    committedBoxRef.current = initial;
    setBox(initial);
    imgLoadedRef.current = true;
  }

  return createPortal(
    <div className="iv2-crop-modal" role="dialog" aria-modal="true" aria-label="Adjust crop" onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="iv2-crop-inner">
        <div className="iv2-crop-toolbar">
          {ASPECT_PRESETS.map((p) => (
            <button
              key={p.label}
              type="button"
              className={`iv2-crop-aspect-btn${Math.abs(localAR - p.value) < 0.01 ? ' active' : ''}`}
              onClick={() => switchAR(p.value)}
            >
              {p.label}
            </button>
          ))}
          <span style={{ flex: 1 }} />
          <button type="button" className="ui-btn ghost" onClick={onCancel}>Cancel</button>
          <button type="button" className="ui-btn solid" disabled={!box} onClick={doSave}>Save</button>
        </div>
        <div className="iv2-crop-canvas" ref={stageRef}>
          <div className="iv2-crop-stage">
            <img ref={imgRef} src={displayImageUrl(src)} alt="" draggable={false} onLoad={initBox} />
            {box ? (
              <div
                ref={boxRef}
                className="iv2-crop-box"
                style={{ left: `${box.left * 100}%`, top: `${box.top * 100}%`, width: `${box.width * 100}%`, height: `${box.height * 100}%` }}
                onPointerDown={onPointerDownMove}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
              >
                <div
                  className="iv2-crop-handle iv2-crop-handle-se"
                  onPointerDown={onPointerDownSE}
                  onPointerMove={onPointerMove}
                  onPointerUp={onPointerUp}
                  onPointerCancel={onPointerUp}
                />
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function CropIcon() {
  return <span className="iv2-crop-icon" aria-hidden="true" />;
}

function MediaShapeAndDropped({ jobId, pipeline, onRefresh, onApplyPayload, onDropImage, panelImages, shot, setShot, onCropped, onReorder }) {
  const [showDropped, setShowDropped] = useState(false);
  const [showTray, setShowTray] = useState(false);
  const [trayError, setTrayError] = useState('');
  const [cropTarget, setCropTarget] = useState(null); // { img, src, cropBox }
  const [cropMode, setCropMode] = useState(false);
  const [picked, setPicked] = useState(() => new Set());
  const [bulkShape, setBulkShape] = useState(null);
  const [busy, setBusy] = useState(false);
  const [missingTiles, setMissingTiles] = useState(() => new Set()); // ids of generated tiles whose file is missing
  const [dragKey, setDragKey] = useState(null);     // stable key of the tile being dragged
  const [previewKeys, setPreviewKeys] = useState(null); // live order while dragging
  const gridRef = useRef(null);
  const flipFrom = useRef(null);
  const dragRef = useRef(null);       // { key, startX, startY, active, ghost, touchTimer, ... }
  const previewRef = useRef(null);
  const suppressClickRef = useRef(false);
  const pendingOrderRef = useRef(null); // latest order waiting to be saved
  const flushingRef = useRef(false);
  // Listen for double-click crop trigger from hero image
  useEffect(() => {
    function onOpenCrop(e) { setCropTarget(e.detail); }
    window.addEventListener('iv2-open-crop', onOpenCrop);
    return () => window.removeEventListener('iv2-open-crop', onOpenCrop);
  }, []);

  const gallery = pipeline?.gallery || [];
  const dropped = pipeline?.dropped || [];
  const supplierTray = deriveSupplierTray(pipeline?.supplier_tray || [], pipeline?.gallery || []);
  const currentShape = pipeline?.shape || '1:1';
  const SHAPES = ['1:1', '4:5', '2:3', '3:4'];
  // Parse aspect ratio for crop lock and thumbnail styling
  const aspectParts = currentShape.split(':').map(Number);
  const aspectRatio = aspectParts.length === 2 ? aspectParts[0] / aspectParts[1] : 1;
  const tileAspect = `${aspectParts[0] || 1}/${aspectParts[1] || 1}`;

  async function applyImageResult(res, { revert } = {}) {
    if (res?.payload) onApplyPayload?.(res.payload);
    onRefresh?.();
    if (!res && revert) onRefresh?.();
  }

  async function setShape(shape) {
    setBusy(true);
    try {
      const res = await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'shape', shape } });
      await applyImageResult(res);
    } catch {}
    setBusy(false);
  }

  function mediaKey(img) { return stableImageKey(img); }

  function togglePick(id) {
    if (!id) return;
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function croppedPairs(res, imageIds) {
    if (Array.isArray(res?.cropped) && res.cropped.length) return res.cropped;
    return (res?.gallery || [])
      .filter((g) => imageIds.includes(g.id) && g.pipeline_url)
      .map((g) => ({ id: g.id, url: g.pipeline_url, rev: g.crop_rev }));
  }

  async function cropSelected() {
    const imageIds = [...picked];
    if (!imageIds.length) return;
    const shape = bulkShape || currentShape;
    setBusy(true);
    try {
      const res = await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'crop_many', imageIds, shape } });
      onCropped?.(croppedPairs(res, imageIds));
      setPicked(new Set());
      setCropMode(false);
      await applyImageResult(res);
    } catch {}
    setCropMode(false);
    setPicked(new Set());
    setBusy(false);
  }

  async function imageAction(action, imageId) {
    // Optimistic: drop/keep should move in the grid immediately, then the server payload confirms.
    if (action === 'drop' && imageId) onDropImage?.(imageId);
    setBusy(true);
    try {
      const res = await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action, imageId } });
      await applyImageResult(res);
    } catch {
      onRefresh?.();
    }
    setBusy(false);
  }

  async function addFromTray(img) {
    const imageId = typeof img === 'string' ? img : (img?.id || mediaKey(img) || '');
    const sourceUrl = typeof img === 'string' ? '' : (img?.source_url || img?.url || '');
    if (!imageId && !sourceUrl) return;
    setBusy(true);
    setTrayError('');
    try {
      const res = await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'add_from_tray', imageId, sourceUrl } });
      await applyImageResult(res);
    } catch (err) {
      // Never fail silently: say why the photo could not be added.
      setTrayError(err?.message || 'Could not add that photo.');
    }
    setBusy(false);
  }

  async function saveCrop(imageId, cropBox, shape) {
    setBusy(true);
    try {
      const inGallery = gallery.some((g) => g.id === imageId);
      const inTray = supplierTray.some((t) => t.id === imageId);
      if (!inGallery && inTray) {
        await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'add_from_tray', imageId } });
      }
      const res = await api(`/api/v2/jobs/${jobId}/images`, {
        method: 'POST',
        body: { action: 'crop', imageId, cropBox, shape: shape || currentShape },
      });
      onCropped?.(croppedPairs(res, [imageId]));
      setCropTarget(null);
      await applyImageResult(res);
    } catch {}
    setBusy(false);
  }

  function galleryIdForPanel(img) {
    if (!img) return '';
    const match = gallery.find((g) => (g.id && g.id === img.id) || pipelineImgUrl(g, jobId) === img.url);
    return match?.id || '';
  }

  // Apply the new order at once, then save. Saves go one at a time and only the
  // latest order is sent, so quick drags never race each other.
  async function flushOrder() {
    if (flushingRef.current) return;
    flushingRef.current = true;
    try {
      while (pendingOrderRef.current) {
        const order = pendingOrderRef.current;
        pendingOrderRef.current = null;
        try {
          const res = await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'reorder', order } });
          if (res?.payload) onApplyPayload?.(res.payload);
        } catch { /* refresh below restores the saved order */ }
      }
    } finally {
      flushingRef.current = false;
    }
    onRefresh?.();
  }

  function commitOrder(keys) {
    if (!keys?.length) return;
    onReorder?.(keys);
    pendingOrderRef.current = keys;
    flushOrder();
  }

  // Keyboard: X removes focused gallery image
  useEffect(() => {
    function onKey(e) {
      if (e.target?.tagName === 'INPUT' || e.target?.tagName === 'TEXTAREA') return;
      if (cropTarget) return;
      if ((e.key === 'x' || e.key === 'X') && !e.metaKey && !e.ctrlKey && shot >= 0 && panelImages?.[shot]) {
        const img = panelImages[shot];
        const galleryImg = gallery.find((g) => (g.id && g.id === img.id) || pipelineImgUrl(g, jobId) === img.url);
        const ref = galleryImg?.id || img.id || mediaKey(galleryImg || img) || img.url;
        if (ref) {
          e.preventDefault();
          e.stopPropagation();
          imageAction('drop', ref);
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

  // Pointer-event drag: starts after 4px (touch: short press), no hover delay. Tiles stay
  // mounted and keyed by stable id, so nothing flashes grey; the order previews live.
  function captureFlip() {
    const root = gridRef.current;
    if (!root) return;
    const first = new Map();
    root.querySelectorAll('[data-flip]').forEach((node) => {
      first.set(node.dataset.flip, node.getBoundingClientRect());
    });
    flipFrom.current = first;
  }

  useLayoutEffect(() => {
    const first = flipFrom.current;
    const root = gridRef.current;
    if (!first || !root) return;
    flipFrom.current = null;
    root.querySelectorAll('[data-flip]').forEach((node) => {
      if (node.dataset.flip === dragRef.current?.key) return;
      const before = first.get(node.dataset.flip);
      if (!before) return;
      const after = node.getBoundingClientRect();
      const dx = before.left - after.left;
      const dy = before.top - after.top;
      if (!dx && !dy) return;
      node.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }],
        { duration: 140, easing: 'ease-out' },
      );
    });
  });

  function endDrag(commit) {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;
    clearTimeout(d.touchTimer);
    d.cleanup?.();
    if (d.ghost?.parentNode) d.ghost.parentNode.removeChild(d.ghost);
    const final = previewRef.current;
    previewRef.current = null;
    setDragKey(null);
    setPreviewKeys(null);
    if (d.active) {
      suppressClickRef.current = true;
      setTimeout(() => { suppressClickRef.current = false; }, 0);
    }
    if (commit && d.active && final && final.join('|') !== d.originKeys.join('|')) commitOrder(final);
  }

  function moveDrag(clientX, clientY) {
    const d = dragRef.current;
    if (!d?.active) return;
    if (d.ghost) {
      d.ghost.style.left = `${clientX - d.offX}px`;
      d.ghost.style.top = `${clientY - d.offY}px`;
    }
    if (d.raf) return;
    d.raf = requestAnimationFrame(() => {
      d.raf = 0;
      const root = gridRef.current;
      if (!root || dragRef.current !== d) return;
      const tiles = [...root.querySelectorAll('[data-flip]')];
      const rects = tiles.map((n) => {
        const r = n.getBoundingClientRect();
        return { left: r.left, top: r.top, width: r.width, height: r.height };
      });
      const idx = nearestSlotIndex(rects, d.lastX, d.lastY);
      const current = previewRef.current || d.originKeys;
      const next = moveKeyToIndex(current, d.key, idx);
      if (!next) return;
      captureFlip();
      previewRef.current = next;
      setPreviewKeys(next);
    });
  }

  function activateDrag(tile) {
    const d = dragRef.current;
    if (!d || d.active) return;
    d.active = true;
    setDragKey(d.key);
    previewRef.current = d.originKeys;
    setPreviewKeys(d.originKeys);
    const rect = tile.getBoundingClientRect();
    d.offX = d.startX - rect.left;
    d.offY = d.startY - rect.top;
    const src = tile.querySelector('img');
    if (src) {
      const ghost = src.cloneNode(true);
      ghost.style.cssText = `position:fixed;pointer-events:none;z-index:99999;width:${rect.width}px;height:${rect.height}px;object-fit:cover;opacity:0.9;border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.45);left:${rect.left}px;top:${rect.top}px;`;
      document.body.appendChild(ghost);
      d.ghost = ghost;
    }
  }

  function onTilePointerDown(e, key, tile) {
    if (cropMode || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.target.closest?.('button')) return;
    const keys = imageOrderKeys(panelImages);
    if (!key || keys.length < 2) return;
    const d = {
      key, originKeys: keys, startX: e.clientX, startY: e.clientY, active: false, ghost: null, raf: 0,
      lastX: e.clientX, lastY: e.clientY, touch: e.pointerType === 'touch', ready: e.pointerType !== 'touch', touchTimer: 0,
    };
    dragRef.current = d;
    if (d.touch) d.touchTimer = setTimeout(() => { d.ready = true; }, 220);
    function onMove(ev) {
      if (dragRef.current !== d) return;
      d.lastX = ev.clientX;
      d.lastY = ev.clientY;
      if (!d.active) {
        const dist = Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY);
        if (d.touch && !d.ready) { if (dist > 8) endDrag(false); return; }
        if (dist < 4) return;
        activateDrag(tile);
      }
      if (ev.cancelable) ev.preventDefault();
      moveDrag(ev.clientX, ev.clientY);
    }
    function onUp() { endDrag(true); }
    function onCancel() { endDrag(false); }
    function onKey(ev) { if (ev.key === 'Escape') endDrag(false); }
    function onTouchMove(ev) { if (d.active && ev.cancelable) ev.preventDefault(); }
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey);
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    d.cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('touchmove', onTouchMove);
    };
  }

  // Leaving the page mid-drag must not leave a ghost behind.
  useEffect(() => () => endDrag(false), []);

  function orderedTiles() {
    const items = (panelImages || []).map((img, i) => ({ img, i, key: mediaKey(img) || `idx-${i}` }));
    if (!previewKeys) return items;
    const byKey = new Map(items.map((it) => [it.key, it]));
    const out = previewKeys.map((k) => byKey.get(k)).filter(Boolean);
    return out.length === items.length ? out : items;
  }

  async function cropAll() {
    // Crop all only crops the gallery panel (incl. AI images), not the supplier tray.
    const imageIds = [...new Set((panelImages || []).map((img) => mediaKey(img)).filter(Boolean))];
    if (!imageIds.length) return;
    const shape = currentShape || '1:1';
    setBusy(true);
    try {
      const res = await api(`/api/v2/jobs/${jobId}/images`, { method: 'POST', body: { action: 'crop_many', imageIds, shape } });
      if (res?.skipped?.length) {
        const missing = res.skipped.filter((s) => s.reason?.includes('missing'));
        if (missing.length) console.info(`[crop all] skipped ${missing.length} missing image(s) — use Regenerate`);
      }
      onCropped?.(croppedPairs(res, imageIds));
      onRefresh?.();
    } catch {}
    setBusy(false);
  }

  return (
    <div className="iv2-media-tools">
      {/* Gallery grid — thumbnails follow selected ratio */}
      {panelImages && panelImages.length > 0 ? (
        <div ref={gridRef} className={`iv2-gallery-grid${cropMode ? ' is-crop-mode' : ''}`} style={{ '--tile-aspect': tileAspect }}>
          {orderedTiles().map((slot) => {
            const i = slot.i;
            const img = panelImages[i];
            const galleryImg = gallery.find((g) => (g.id && g.id === img.id) || pipelineImgUrl(g, jobId) === img.url);
            const originalUrl = galleryImg?.source_url || galleryImg?.url || img.source_url || img.url || '';
            const pickId = mediaKey(galleryImg || img);
            const isFocused = i === shot;
            const isPicked = pickId && picked.has(pickId);
            return (
              <div
                key={slot.key}
                data-flip={slot.key}
                className={`iv2-gallery-tile${isFocused ? ' focused' : ''}${isPicked ? ' picked' : ''}${dragKey === slot.key ? ' dragging' : ''}`}
                onPointerDown={(e) => onTilePointerDown(e, slot.key, e.currentTarget)}
                onClick={() => {
                  if (suppressClickRef.current) return;
                  if (cropMode && pickId) togglePick(pickId);
                  else setShot(i);
                }}
              >
                {missingTiles.has(pickId || img.url) ? (
                  <div className="iv2-ai-missing-tile">
                    <span className="iv2-ai-missing-label">AI image missing</span>
                    <button
                      type="button"
                      className="iv2-ai-missing-regen"
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        const colour = img.colour || galleryImg?.colour || null;
                        setBusy(true);
                        api(`/api/v2/jobs/${jobId}/images`, {
                          method: 'POST',
                          body: { action: 'regen_colour_images', colours: colour ? [colour] : [] },
                        }).then(() => onRefresh?.()).catch(() => {}).finally(() => setBusy(false));
                      }}
                    >↻ Regenerate</button>
                  </div>
                ) : (
                <img src={displayImageUrl(img.url || '')} alt="" loading="lazy" draggable={false} onError={(e) => {
                  if (img.type === 'generated' || galleryImg?.type === 'generated') {
                    setMissingTiles((prev) => { const next = new Set(prev); next.add(pickId || img.url); return next; });
                  } else {
                    swapToFallbackImage(e, galleryImg || img);
                  }
                }} />
                )}
                {isPicked ? <span className="iv2-pick-badge" aria-hidden="true">✓</span> : null}
                {!cropMode ? (
                  <button
                    type="button"
                    className="iv2-gallery-remove iv2-gallery-remove-tl"
                    title="Remove (X)"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      const ref = galleryImg?.id || img.id || mediaKey(galleryImg || img) || img.url;
                      if (ref) imageAction('drop', ref);
                    }}
                  >
                    ✕
                  </button>
                ) : null}
                {!cropMode && originalUrl ? (
                  <button
                    type="button"
                    className="iv2-gallery-crop-btn iv2-gallery-crop-tr"
                    title="Adjust crop"
                    aria-label="Crop"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      const target = { ...(galleryImg || img), id: pickId };
                      setCropTarget(cropTarget?.img?.id === pickId ? null : {
                        img: target,
                        src: cropEditorSrc({ ...img, ...(galleryImg || {}), crop_box: galleryImg?.crop_box || img.crop_box || null }, jobId) || displayImageUrl(originalUrl),
                        cropBox: galleryImg?.crop_box || img.crop_box || null,
                      });
                    }}
                  >
                    <CropIcon />
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {cropMode ? (
        <div className="iv2-bulk-bar iv2-crop-mode-bar">
          <button
            type="button"
            className="iv2-shape-pill"
            onClick={() => {
              const allIds = [...panelImages, ...supplierTray].map((img) => mediaKey(img)).filter(Boolean);
              setPicked((prev) => prev.size >= allIds.length ? new Set() : new Set(allIds));
            }}
          >
            {picked.size >= [...panelImages, ...supplierTray].filter((img) => mediaKey(img)).length ? 'Deselect all' : 'Select all'}
          </button>
          {SHAPES.map((s) => (
            <button
              key={s}
              type="button"
              className={`iv2-shape-pill${(bulkShape || currentShape) === s ? ' active' : ''}`}
              onClick={() => setBulkShape(s)}
            >
              {s}
            </button>
          ))}
          <button type="button" className="iv2-bulk-go" disabled={busy || !picked.size} onClick={cropSelected}>Crop {picked.size}</button>
          <button type="button" className="iv2-crop-done" onClick={() => { setCropMode(false); setPicked(new Set()); }}>Done</button>
        </div>
      ) : null}

      {cropTarget ? (
        <CropOverlay
          key={cropTarget.img?.id || cropTarget.src}
          src={cropTarget.src}
          aspectRatio={aspectRatio}
          existingBox={cropTarget.cropBox}
          onSave={(cropBox, shape) => saveCrop(cropTarget.img.id, cropBox, shape)}
          onCancel={() => setCropTarget(null)}
        />
      ) : null}

      {(pipeline || panelImages?.length || supplierTray.length) ? <div className="iv2-shape-row">
        {pipeline && !cropMode ? SHAPES.map((s) => (
          <button
            key={s}
            type="button"
            disabled={busy}
            className={`iv2-shape-pill ${s === currentShape ? 'active' : ''}`}
            onClick={() => setShape(s)}
          >
            {s}
          </button>
        )) : null}
        <button
          type="button"
          className={`iv2-shape-pill${cropMode ? ' active' : ''}`}
          disabled={busy}
          onClick={() => {
            setCropMode((on) => {
              if (on) { setPicked(new Set()); setBulkShape(''); }
              else { setShowTray(true); if (!bulkShape) setBulkShape('1:1'); }
              return !on;
            });
          }}
        >
          Crop
        </button>
        <button type="button" className="iv2-shape-pill" disabled={busy || !panelImages?.length} onClick={cropAll}>Crop all</button>
      </div> : null}

      {/* Supplier tray — collapsed by default */}
      {supplierTray.length > 0 ? (
        <>
          <button type="button" className="iv2-tray-toggle" onClick={() => setShowTray(!showTray)}>
            {showTray ? '▾' : '▸'} {supplierTray.length} more from supplier
          </button>
          {trayError ? <p className="subtle" role="alert" style={{ color: '#f87171', fontSize: 12, margin: '2px 0' }}>Could not add photo: {trayError}</p> : null}
          {showTray ? (
            <div className="iv2-tray-grid" style={{ '--tile-aspect': tileAspect }}>
              {supplierTray.map((img) => {
                const on = picked.has(img.id);
                return (
                  <div
                    key={img.id}
                    className={`iv2-tray-thumb${on ? ' picked' : ''}`}
                    onClick={() => {
                      const id = img.id || mediaKey(img);
                      if (cropMode && id) togglePick(id);
                      else addFromTray(img);
                    }}
                  >
                    <img src={cropImageSrc(img, jobId) || displayImageUrl(img.url)} alt="" loading="lazy" onError={(e) => swapToFallbackImage(e, img)} />
                    {on ? <span className="iv2-pick-badge" aria-hidden="true">✓</span> : null}
                    {!cropMode ? (
                      <button
                        type="button"
                        className="iv2-tray-crop"
                        disabled={busy}
                        onClick={(e) => { e.stopPropagation(); setCropTarget({ img, src: cropEditorSrc(img, jobId) || displayImageUrl(img.source_url || img.url), cropBox: img.crop_box || null }); }}
                        title="Crop"
                        aria-label="Crop"
                      ><CropIcon /></button>
                    ) : null}
                  </div>
                );
              })}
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
                    <img src={cropImageSrc(img, jobId) || displayImageUrl(img.url)} alt="" loading="lazy" onError={(e) => swapToFallbackImage(e, img)} />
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
