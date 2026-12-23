import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { BackgroundPicker, ProductPanel, Tile } from './ProductPanel.jsx';
import { Sheet } from './Sheet.jsx';
import { Banner, Button, Chip } from './ui.jsx';

const FILTERS = [['all', 'All'], ['mine', 'Mine'], ['failed', 'Failed']];
const STEPS = ['reading', 'cleaning', 'pricing', 'awaiting_claude', 'images', 'ready_for_review', 'publishing'];

export function QueuePage({ suggested = false }) {
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState('');
  const [picked, setPicked] = useState([]);
  const [selecting, setSelecting] = useState(false);
  const [openId, setOpenId] = useState('');
  const [photos, setPhotos] = useState(false);
  const [bulkBg, setBulkBg] = useState('studio-white');
  const [defaults, setDefaults] = useState({});

  useEffect(() => {
    api('/api/stores').then((body) => setDefaults(Object.fromEntries(body.stores.map((store) => [store.slug, store.background_key || ''])))).catch(() => {});
  }, []);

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

  function enterSelect(id) {
    setSelecting(true);
    if (id) setPicked((current) => current.includes(id) ? current : [...current, id]);
  }

  const groups = data?.grouped || { in_progress: [], needs_you: [], done_today: [] };
  const visible = filter === 'all' ? null : (data?.jobs || []);
  const flat = filter === 'all'
    ? [...groups.in_progress, ...groups.needs_you, ...groups.done_today]
    : (visible || []);
  const open = flat.find((job) => job.id === openId) || null;
  function step(delta) {
    const index = flat.findIndex((job) => job.id === openId);
    const next = flat[index + delta];
    if (next) setOpenId(next.id);
  }

  return (
    <div className="hub-page">
      <div className="command">
        <div className="hud">
          <p className="count">{data?.needs_you ?? '—'}<span>need you</span></p>
          <div className="seg">
            {FILTERS.map(([id, label]) => (
              <Chip key={id} pressed={filter === id} onClick={() => setFilter(id)}>{label}</Chip>
            ))}
            <Chip pressed={suggested} onClick={() => { window.location.hash = suggested ? 'queue' : 'queue/suggested'; }}>Suggested</Chip>
          </div>
          <Button kind="ghost" onClick={() => { setSelecting((on) => !on); setPicked([]); }}>{selecting ? 'Done' : 'Select'}</Button>
          {picked.length ? (
            <>
              <Button kind="ghost" onClick={() => api('/api/queue/retry', { method: 'POST', body: { ids: picked } }).then(() => load()).catch((err) => setError(err.message))}>Retry</Button>
              <Button kind="ghost" onClick={() => setPhotos(true)}>Photos</Button>
              <Button kind="ghost" onClick={() => api('/api/queue/approve', { method: 'POST', body: { ids: picked } }).then(() => load()).catch((err) => setError(err.message))}>Approve</Button>
            </>
          ) : null}
        </div>
      </div>
      <Banner>{error}</Banner>
      {open ? (
        <ProductPanel
          product={panelFromJob(open, load, setError, defaults[open.store])}
          onClose={() => setOpenId('')}
          onPrev={() => step(-1)}
          onNext={() => step(1)}
          onChanged={load}
        />
      ) : null}
      {!flat.length ? <p className="empty subtle">Nothing in the queue.</p> : filter === 'all' ? (
        [['In progress', groups.in_progress], ['Needs you', groups.needs_you], ['Draft in Shopify', groups.done_today]]
          .filter(([, jobs]) => jobs.length)
          .map(([title, jobs]) => <Group key={title} title={title} jobs={jobs} onOpen={selecting ? toggle : setOpenId} picked={selecting ? picked : null} />)
      ) : (
        <Group title={filter} jobs={visible} onOpen={selecting ? toggle : setOpenId} picked={selecting ? picked : null} />
      )}
      <Sheet open={photos} onClose={() => setPhotos(false)} title={`Photos for ${picked.length}`}>
        <p className="sheet2-label">Background</p>
        <BackgroundPicker value={bulkBg} onChange={setBulkBg} />
        <div className="sheet2-actions">
          <button type="button" className="spy2-ghost" onClick={() => api('/api/queue/background', { method: 'POST', body: { ids: picked, background: bulkBg } }).then(() => { setPhotos(false); return load(); }).catch((err) => setError(err.message))}>Set background only</button>
          <button type="button" className="spy2-primary" onClick={() => api('/api/queue/variant-images', { method: 'POST', body: { ids: picked, background: bulkBg } }).then(() => { setPhotos(false); return load(); }).catch((err) => setError(err.message))}>
            Generate ≈{flat.filter((job) => picked.includes(job.id)).reduce((sum, job) => sum + Math.max(1, (job.variant_colors || []).length), 0)} photos
          </button>
        </div>
        <p className="sheet2-note">One photo per colour. Uses Kie credits.</p>
      </Sheet>
    </div>
  );
}

function Group({ title, jobs, onOpen, picked = null }) {
  return (
    <section className="queue-group">
      <h2>{title}</h2>
      <div className="dense">
        {(jobs || []).map((job) => (
          <Tile
            key={job.id}
            title={job.copy?.title || job.title || 'Untitled'}
            price={job.quote?.price}
            compare={job.quote?.compare_at}
            note={job.stage === 'done' ? 'Draft' : (job.quote?.needs_cost || !(Number(job.quote?.price) > 0) ? 'Needs cost' : '')}
            image={job.image_url}
            selected={picked ? picked.includes(job.id) : null}
            onClick={() => onOpen(job.id)}
          />
        ))}
      </div>
    </section>
  );
}

function panelFromJob(job, reload, onError = () => {}, defaultBackground = '') {
  const fail = (err) => onError(err.message);
  const actionable = !['done', 'publishing', 'skipped'].includes(job.stage) && !job.shopify_product_id;
  return {
    id: job.id,
    title: job.copy?.title || job.title || '',
    seo_title: job.copy?.seo_title || '',
    price: job.quote?.price,
    compare_at: job.quote?.compare_at,
    compare_tier: job.quote?.compare_tier,
    cogs: job.quote?.cogs,
    needs_cost: Boolean(job.quote?.needs_cost) || !(Number(job.quote?.price) > 0),
    competitor_price: job.quote?.competitor_price,
    status_label: job.status_label || '',
    admin_url: job.admin_url || '',
    shipping: 0,
    description: job.copy?.description_html || '',
    image: job.image_url,
    images: [...new Set([job.image_url, ...(job.generated_images || []), ...(job.gallery || [])].filter(Boolean))],
    gallery: job.gallery || [],
    variant_colors: job.variant_colors || [],
    variant_images: job.variant_images || {},
    variant_generated: job.variant_generated || {},
    variant_busy: job.variant_busy || [],
    variant_error: job.variant_error || '',
    background: job.background || '',
    default_background: defaultBackground,
    onVariants: (colors, background) => api(`/api/queue/${job.id}/variant-images`, { method: 'POST', body: { colors, background } }).then(reload).catch(fail),
    onBackground: (background) => api('/api/queue/background', { method: 'POST', body: { ids: [job.id], background } }).then(reload).catch(fail),
    colors: job.colors || [],
    sizes: job.sizes || [],
    oos: job.oos || [],
    size_chart: job.size_chart || [],
    // Done or sending: the draft already exists, so no Approve / Skip.
    onApprove: actionable ? () => api('/api/queue/approve', { method: 'POST', body: { ids: [job.id] } }).then(reload).catch(fail) : null,
    onSkip: actionable ? () => api(`/api/queue/${job.id}/skip`, { method: 'POST' }).then(reload).catch(fail) : null,
    onCost: (cogs) => api(`/api/queue/${job.id}/cost`, { method: 'POST', body: { cogs } }).then(() => { onError(''); return reload(); }).catch(fail),
    onTier: (tier) => api(`/api/queue/${job.id}/compare-tier`, { method: 'POST', body: { tier } }).then(reload),
    onRegenerate: (index, variant) => api(`/api/queue/${job.id}/regenerate`, { method: 'POST', body: { index, variant } }).then(reload),
  };
}

function QueueRow({ job, selected, selecting, onToggle, onHold }) {
  const timer = useRef(0);
  const [menu, setMenu] = useState(false);
  return (
    <li
      className={`queue-row ${selecting ? 'selecting' : ''}`}
      onPointerDown={() => { timer.current = window.setTimeout(onHold, 450); }}
      onPointerUp={() => window.clearTimeout(timer.current)}
      onPointerLeave={() => window.clearTimeout(timer.current)}
      onClick={() => { if (selecting) onToggle(); }}
    >
      {selecting ? <input type="checkbox" checked={selected} onChange={onToggle} aria-label={`Select ${job.title || 'job'}`} /> : null}
      <Thumb src={job.image_url} />
      <span className="queue-copy">
        <strong>{job.title || job.url}</strong>
        <span className="queue-meta">
          <span className="ui-chip">{job.store}</span>
          {job.quote?.compare_tier ? <CompareTier job={job} /> : null}
          <span>{elapsed(job.created_at)}</span>
          <span>{job.tokens_used} tok</span>
        </span>
      </span>
      <span className="queue-end">
        <Stage stage={job.stage} />
        <button type="button" className="icon-act" aria-label="Job menu" onClick={(event) => { event.stopPropagation(); setMenu((open) => !open); }}>···</button>
      </span>
      {menu ? (
        <span className="row-menu">
          <button type="button" onClick={() => api(`/api/queue/${job.id}/skip`, { method: 'POST' }).then(() => window.location.reload())}>Skip</button>
          <button type="button" onClick={() => api(`/api/queue/${job.id}`, { method: 'DELETE' }).then(() => window.location.reload())}>Delete</button>
        </span>
      ) : null}
      {job.copy?.title ? <p className="queue-copyline">{job.copy.seo_title || job.copy.title}</p> : null}
      {job.error ? <p className="warn">{job.error}</p> : null}
    </li>
  );
}

function CompareTier({ job }) {
  const tiers = [['deep', '49%'], ['mid', '30%'], ['light', '10%'], ['none', 'No compare']];
  return (
    <span className="seg">
      {tiers.map(([id, label]) => (
        <button
          key={id}
          type="button"
          className={job.quote.compare_tier === id ? 'on' : ''}
          onClick={(event) => {
            event.stopPropagation();
            api(`/api/queue/${job.id}/compare-tier`, { method: 'POST', body: { tier: id } }).then(() => window.location.reload());
          }}
        >{label}</button>
      ))}
    </span>
  );
}

function Thumb({ src }) {
  const [ok, setOk] = useState(Boolean(src));
  return (
    <span className="thumb">
      {ok && src ? <img src={src} alt="" width="44" height="44" referrerPolicy="no-referrer" onError={() => setOk(false)} /> : <span className="ph" />}
    </span>
  );
}

function Stage({ stage }) {
  const failed = stage === 'failed';
  const n = stage === 'done' ? STEPS.length : Math.max(0, STEPS.indexOf(stage) + 1);
  const label = stage === 'done' ? 'Draft in Shopify' : stage.replaceAll('_', ' ');
  return (
    <span className="stage-dots" aria-label={label} title={label}>
      {STEPS.map((step, index) => <i key={step} className={failed ? 'bad' : index < n ? 'on' : ''} />)}
    </span>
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
