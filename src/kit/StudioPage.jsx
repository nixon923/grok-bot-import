import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import { Icon } from '../ui.jsx';
import { StoreHeader } from './KitHeader.jsx';
import { Btn, CopyBtn, Drawer, Empty, Segments, Toaster, toast } from './parts.jsx';
import { PromptSheet, usePromptIndex } from './PromptSheet.jsx';
import { ProductPicker } from './ProductPicker.jsx';
import { SampleReviews } from './SampleReviews.jsx';
import { timeAgo, useBrandDocs, useKitConfig, useStudioStores } from './useKit.js';
import './kit.css';

const KIND_NOTE = {
  hero: 'Homepage banners with space for a headline.',
  seasonal: 'Sale and season banners, plus the words to go on them.',
  scenes: 'Calm stock photos for sections across the site.',
  collections: 'Clean thumbnails for collection tiles.',
  ugc: 'Customer-style photos of your products for galleries and ads.',
};

const ASPECTS = ['16:9', '21:9', '4:5', '1:1', '9:16', '3:2'];

function ratio(aspect) {
  const [w, h] = String(aspect || '4:5').split(':').map(Number);
  return `${w} / ${h}`;
}

function Stepper({ value, onChange, min = 1, max = 8 }) {
  return (
    <div className="kit-stepper">
      <button type="button" aria-label="Fewer" disabled={value <= min} onClick={() => onChange(value - 1)}>−</button>
      <span>{value}</span>
      <button type="button" aria-label="More" disabled={value >= max} onClick={() => onChange(value + 1)}>+</button>
    </div>
  );
}

function CampaignCopy({ kit, config, season }) {
  const key = `campaign:${season}`;
  const doc = kit.state?.docs?.find((d) => d.key === key);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const working = doc && ['queued', 'writing'].includes(doc.status);
  const name = config.seasons.find(([id]) => id === season)?.[1] || season;
  const write = async () => {
    setBusy(true);
    try {
      const out = await api(`/api/kit/brands/${kit.id}/write`, { method: 'POST', body: { keys: [key], note } });
      kit.apply(out);
      toast(out.task.mode === 'api' ? 'Claude is writing' : 'Sent to Claude');
    } catch (e) { toast(e.message, 'bad'); } finally { setBusy(false); }
  };
  const items = useMemo(() => {
    if (!doc?.html) return [];
    const out = [];
    const re = /<h2[^>]*>([\s\S]*?)<\/h2>\s*<ul[^>]*>([\s\S]*?)<\/ul>/gi;
    let m;
    while ((m = re.exec(doc.html))) {
      out.push({ title: m[1].replace(/<[^>]+>/g, ''), lines: [...m[2].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((x) => x[1].replace(/<[^>]+>/g, '').trim()) });
    }
    return out;
  }, [doc?.html]);
  if (!kit.id) {
    return (
      <section className="kit-card kit-campaign">
        <header className="kit-card-head"><h3>{name} words</h3></header>
        <p className="kit-muted small">To have Claude write headlines and buttons, link this store to a brand in <a href="#approve">Approval</a> (Store → Shopify store).</p>
      </section>
    );
  }
  return (
    <section className="kit-card kit-campaign">
      <header className="kit-card-head">
        <h3>{name} words</h3>
        <span className="kit-muted">headlines, buttons, announcement bar</span>
        <span className="kit-head-spacer" />
        <input className="kit-input slim" placeholder="Offer, if any (e.g. 20% off)" value={note} onChange={(e) => setNote(e.target.value)} />
        <Btn icon="wand" kind={doc?.html ? 'ghost' : 'primary'} busy={busy} disabled={working} onClick={write}>{doc?.html ? 'Rewrite' : 'Write'}</Btn>
      </header>
      {working ? <p className="kit-muted small"><span className="kit-pulse inline" /> Waiting for Claude…</p> : null}
      {items.length ? (
        <div className="kit-campaign-grid">
          {items.map((g) => (
            <div key={g.title}>
              <span className="kit-label">{g.title}</span>
              {g.lines.map((line) => (
                <button key={line} type="button" className="kit-line-copy" onClick={async () => { await navigator.clipboard?.writeText(line); toast('Copied'); }}>{line}<Icon name="copy" size={11} /></button>
              ))}
            </div>
          ))}
        </div>
      ) : !working ? <p className="kit-muted small">Claude writes headlines and buttons for {name.toLowerCase()} from your brand facts.</p> : null}
    </section>
  );
}

function ImageTile({ image, onOpen, onRetry, onDelete }) {
  const busy = image.status === 'queued' || image.status === 'working';
  return (
    <figure className={`kit-tile ${image.status}`} style={{ aspectRatio: ratio(image.aspect) }}>
      {image.url ? <img src={image.url} alt={image.product?.title || image.preset} loading="lazy" onClick={() => onOpen(image)} /> : null}
      {busy ? <div className="kit-tile-busy"><span className="kit-shimmer" /><span>{image.status === 'queued' ? 'Queued' : 'Generating…'}</span></div> : null}
      {image.status === 'failed' ? (
        <div className="kit-tile-fail">
          <Icon name="alert" size={16} />
          <span title={image.error}>{image.error || 'Failed'}</span>
          <Btn icon="refresh" onClick={() => onRetry(image)}>Retry</Btn>
        </div>
      ) : null}
      {image.status === 'done' ? (
        <figcaption className="kit-tile-actions">
          <a className="kit-btn ghost only-icon" href={image.url} download={`${image.preset}-${image.id}.jpg`} aria-label="Download" title="Download" onClick={(e) => e.stopPropagation()}><Icon name="download" size={13} /></a>
          <Btn icon="trash" aria-label="Delete" title="Delete" onClick={() => onDelete(image)} />
        </figcaption>
      ) : null}
      {image.mock ? <span className="kit-tile-tag">Mock</span> : null}
      {image.country ? <span className="kit-tile-country">{image.country}</span> : null}
    </figure>
  );
}

export function StudioPage() {
  const config = useKitConfig();
  const studio = useStudioStores();
  const store = studio.store;
  const kit = useBrandDocs(store?.brand_id || '');
  const prompts = usePromptIndex();
  const [kind, setKind] = useState(() => sessionStorage.getItem('kit.studio.kind') || 'hero');
  const [presetId, setPresetId] = useState('');
  const [products, setProducts] = useState([]);
  const [picker, setPicker] = useState(false);
  const [count, setCount] = useState(2);
  const [aspect, setAspect] = useState('');
  const [person, setPerson] = useState('');
  const [season, setSeason] = useState('holiday');
  const [note, setNote] = useState('');
  const [countries, setCountries] = useState(null);
  const [images, setImages] = useState(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState(null);
  const [prompt, setPrompt] = useState(null);

  useEffect(() => { sessionStorage.setItem('kit.studio.kind', kind); }, [kind]);
  const presets = useMemo(() => (config?.presets || []).filter((p) => p.kind === kind), [config, kind]);
  const preset = presets.find((p) => p.id === presetId) || presets[0];
  useEffect(() => { if (preset) { setAspect(preset.aspect); setPerson(preset.person || ''); } }, [preset?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setPresetId(''); }, [kind]);
  const [syncing, setSyncing] = useState(false);
  useEffect(() => { setCountries(null); setProducts([]); }, [store?.slug]);
  const markets = countries || store?.countries || ['US'];

  const load = useCallback(async () => {
    if (!store) return;
    try {
      const out = await api(`/api/kit/stores/${store.slug}/images?kind=${kind}`);
      setImages(out.images);
    } catch { setImages([]); }
  }, [store?.slug, kind]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setImages(null); load(); }, [load]);
  const running = images?.some((i) => i.status === 'queued' || i.status === 'working');
  useEffect(() => {
    if (!running) return undefined;
    const t = setInterval(load, 3000);
    return () => clearInterval(t);
  }, [running, load]);

  const needsProduct = preset?.product === 'required';
  const total = (products.length || 1) * count;
  const canRun = config?.images_ready && preset && (!needsProduct || products.length) && total <= 24;

  const generate = async () => {
    setBusy(true);
    try {
      const out = await api(`/api/kit/stores/${store.slug}/images`, {
        method: 'POST',
        body: { preset: preset.id, products, count, aspect, person, season, note, countries: markets },
      });
      toast(`${out.queued} image${out.queued > 1 ? 's' : ''} on the way`);
      load();
    } catch (e) { toast(e.message, 'bad'); } finally { setBusy(false); }
  };
  const sync = async () => {
    setSyncing(true);
    try {
      const out = await api(`/api/lookup/sync/${encodeURIComponent(store.slug)}`, { method: 'POST' });
      if (out?.status === 'not_connected') throw new Error('This store isn\u2019t connected to Shopify yet.');
      toast('Syncing products from Shopify');
      for (const wait of [3000, 6000, 10000, 20000]) {
        await new Promise((r) => setTimeout(r, wait));
        await studio.reload();
      }
    } catch (e) { toast(e.message, 'bad'); } finally { setSyncing(false); }
  };
  const retry = async (img) => { try { await api(`/api/kit/images/${img.id}/retry`, { method: 'POST' }); load(); } catch (e) { toast(e.message, 'bad'); } };
  const remove = async (img) => {
    try { await api(`/api/kit/images/${img.id}`, { method: 'DELETE' }); setImages((list) => list.filter((i) => i.id !== img.id)); setView(null); toast('Deleted'); } catch (e) { toast(e.message, 'bad'); }
  };

  return (
    <>
      <div className="kit">
        {!config || studio.stores === null ? (
          <div className="kit-loading"><span className="kit-skel w40" /><span className="kit-skel w70" /><span className="kit-skel w55" /></div>
        ) : !store ? (
          <Empty icon="store" title="Connect a Shopify store" action={<a className="kit-btn primary" href="#settings">Store Settings</a>}>
            Studio makes photos for a store you already run. Connect one, sync its products, then pick them here.
          </Empty>
        ) : (
          <>
            <StoreHeader studio={studio} config={config} markets={markets} onMarkets={setCountries} onSync={sync} syncing={syncing} />
            <Segments value={kind} onChange={setKind} label="What to make" options={config.image_kinds.map(([id, label]) => [id, label])} />
            <p className="kit-kind-note">{KIND_NOTE[kind]}</p>

            {!config.images_ready ? (
              <div className="kit-banner warn"><Icon name="alert" size={14} /><span>Kie isn&rsquo;t connected. Add <code>KIE_API_KEY</code> on the server to generate photos.</span></div>
            ) : null}

            <div className="kit-styles" role="radiogroup" aria-label="Style">
              {presets.map((p) => (
                <div key={p.id} className={`kit-style ${preset?.id === p.id ? 'on' : ''}`}>
                  <button type="button" role="radio" aria-checked={preset?.id === p.id} className="kit-style-pick" onClick={() => setPresetId(p.id)}>
                    <span className="kit-style-img">
                      {p.ref ? <img src={p.ref} alt="" loading="lazy" /> : <span className="kit-noimg"><Icon name="image" size={18} /></span>}
                    </span>
                    <span className="kit-style-name">{p.name}</span>
                  </button>
                  <button type="button" className={`kit-style-edit ${prompts[`image:${p.id}`]?.edited ? 'marked' : ''}`} aria-label={`Edit ${p.name} prompt`} title="Edit prompt" onClick={() => setPrompt(p)}><Icon name="edit" size={12} /></button>
                </div>
              ))}
            </div>

            {preset ? (
              <section className="kit-composer">
                <div className="kit-composer-products">
                  <span className="kit-label">Products{needsProduct ? '' : <em>optional</em>}</span>
                  <div className="kit-composer-chips">
                    {products.map((p) => (
                      <span key={p.id || p.image_url} className="kit-pchip">
                        <img src={p.image_url} alt="" />
                        <span>{p.title}</span>
                        <button type="button" aria-label={`Remove ${p.title}`} onClick={() => setProducts((list) => list.filter((x) => x !== p))}><Icon name="close" size={10} /></button>
                      </span>
                    ))}
                    <Btn icon="plus" onClick={() => setPicker(true)}>{products.length ? 'Add' : 'Pick products'}</Btn>
                  </div>
                </div>
                <div className="kit-composer-opts">
                  {preset.person ? (
                    <label className="kit-opt grow">
                      <span className="kit-label">Model</span>
                      <input className="kit-input" value={person} placeholder="No people" onChange={(e) => setPerson(e.target.value)} />
                    </label>
                  ) : null}
                  {kind === 'seasonal' ? (
                    <label className="kit-opt">
                      <span className="kit-label">Season</span>
                      <select className="kit-input" value={season} onChange={(e) => setSeason(e.target.value)}>
                        {config.seasons.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                      </select>
                    </label>
                  ) : null}
                  <label className="kit-opt">
                    <span className="kit-label">Shape</span>
                    <select className="kit-input" value={aspect} onChange={(e) => setAspect(e.target.value)}>
                      {[...new Set([preset.aspect, ...ASPECTS])].map((a) => <option key={a} value={a}>{a}</option>)}
                    </select>
                  </label>
                  <div className="kit-opt">
                    <span className="kit-label">{products.length > 1 ? 'Each' : 'Count'}</span>
                    <Stepper value={count} onChange={setCount} />
                  </div>
                </div>
                <div className="kit-composer-go">
                  <input className="kit-input grow" placeholder="Anything else? (optional)" value={note} onChange={(e) => setNote(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && canRun) generate(); }} />
                  <Btn kind="primary" icon="spark" busy={busy} disabled={!canRun} onClick={generate}>
                    Generate {total > 1 ? total : ''}
                  </Btn>
                </div>
                {total > 24 ? <p className="kit-muted small bad">Keep it to 24 images per run.</p> : null}
              </section>
            ) : null}

            {kind === 'seasonal' ? <CampaignCopy kit={kit} config={config} season={season} /> : null}
            {kind === 'ugc' ? <SampleReviews kit={kit} products={products} images={images} /> : null}

            <div className="kit-gallery-head">
              <h3>Made for {store.name}</h3>
              <span className="kit-muted">{images ? `${images.filter((i) => i.status === 'done').length} photos` : ''}</span>
            </div>
            {images === null ? (
              <div className="kit-gallery">{Array.from({ length: 4 }).map((_, i) => <span key={i} className="kit-skel tile tall" />)}</div>
            ) : images.length ? (
              <div className="kit-gallery">
                {images.map((img) => <ImageTile key={img.id} image={img} onOpen={setView} onRetry={retry} onDelete={remove} />)}
              </div>
            ) : (
              <Empty icon="image" title="Nothing yet">Pick a style above and generate. Photos land here.</Empty>
            )}

            <ProductPicker open={picker} onClose={() => setPicker(false)} config={config} store={store} onSynced={studio.reload} initial={products} max={12} onDone={setProducts} />
            <PromptSheet
              open={Boolean(prompt)}
              id={prompt ? `image:${prompt.id}` : ''}
              title={prompt ? `${prompt.name} prompt` : ''}
              placeholders={config.placeholders.image}
              onClose={() => setPrompt(null)}
            />
            <Drawer
              open={Boolean(view)}
              onClose={() => setView(null)}
              wide
              title={view ? config.presets.find((p) => p.id === view.preset)?.name || view.preset : ''}
              sub={view ? [view.product?.title, view.country, `${view.width}×${view.height}`, timeAgo(view.created_at)].filter(Boolean).join(' · ') : ''}
              actions={view ? (
                <>
                  <a className="kit-btn primary" href={view.url} download={`${view.preset}-${view.id}.jpg`}><Icon name="download" size={13} />Download</a>
                  <CopyBtn text={() => new URL(view.url, window.location.href).href} label="Link" />
                  <Btn icon="trash" aria-label="Delete" onClick={() => remove(view)} />
                </>
              ) : null}
            >
              {view ? (
                <div className="kit-viewer">
                  <img src={view.url} alt="" />
                  <details className="kit-viewer-prompt">
                    <summary>Prompt</summary>
                    <p>{view.prompt}</p>
                    <CopyBtn text={view.prompt} label="Copy prompt" />
                  </details>
                </div>
              ) : null}
            </Drawer>
          </>
        )}
      </div>
      <Toaster />
    </>
  );
}
