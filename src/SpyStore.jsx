import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { useDensity } from './Pop.jsx';
import { Seg, Sheet } from './Sheet.jsx';

const SEASONS = [['', 'Any'], ['winter', 'Winter'], ['summer', 'Summer'], ['evergreen', 'Evergreen']];
const DEPARTMENTS = [['', 'All'], ['women', 'Women'], ['men', 'Men'], ['home', 'Home'], ['misc', 'Misc']];
const GRID = [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']];

/** Same fixed paths as the Chrome plugin tag pills. */
const GROUPS = ['WOMEN', 'MEN', 'HOME', 'MISC'];
const TYPES = ['CLOTHING', 'BOTTOMS', 'SHOES', 'BAGS', 'ACCESSORIES'];

function suggestTags(title) {
  const t = String(title || '');
  if (/\bhome\b|\bcushion\b|\bblanket\b|\bpillow\b|\bcandle\b/i.test(t)) return ['HOME'];
  let group = '';
  if (/\bwomen'?s?\b|\bladies\b/i.test(t)) group = 'WOMEN';
  else if (/\bmen'?s?\b/i.test(t)) group = 'MEN';
  let dept = '';
  if (/\bboot|shoe|sneaker|sandal|loafer|heel|flat|footwear/i.test(t)) dept = 'SHOES';
  else if (/\bskirt|jean|pant|trouser|short|jogger/i.test(t)) dept = 'BOTTOMS';
  else if (/\bbag|handbag|tote|clutch|purse/i.test(t)) dept = 'BAGS';
  else if (/\bjewel|necklace|bracelet|earring|\bring\b|hat|scarf|belt|watch|sunglass/i.test(t)) dept = 'ACCESSORIES';
  else if (/\bjacket|coat|dress|top|blouse|shirt|tee|sweater|hoodie|knit|swim/i.test(t)) dept = 'CLOTHING';
  if (!group && dept) group = 'WOMEN';
  if (group === 'HOME' || group === 'MISC') return [group];
  if (group && dept) return [group, dept];
  if (group) return [group, 'CLOTHING'];
  return [];
}

function TagPill({ value, options, onPick }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    function onDoc(e) {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', onDoc);
    return () => document.removeEventListener('pointerdown', onDoc);
  }, [open]);
  return (
    <div className="spy2-tag-pill" ref={ref}>
      <button
        type="button"
        className={value ? 'on' : ''}
        aria-expanded={open ? 'true' : 'false'}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
      >
        [{value || 'TAG'}]
      </button>
      {open ? (
        <div className="spy2-tag-menu" role="listbox">
          {options.map((opt) => (
            <button
              key={opt}
              type="button"
              className={opt === value ? 'on' : ''}
              onClick={(e) => {
                e.stopPropagation();
                onPick(opt === value ? '' : opt);
                setOpen(false);
              }}
            >{opt}</button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function savedInto() {
  try { return localStorage.getItem('spy.into') || ''; } catch { return ''; }
}
function savedBulkStores() {
  try { return JSON.parse(localStorage.getItem('spy.bulk.stores') || '[]'); } catch { return []; }
}

export function SpyStore({ storeId = '', weekOnly = false }) {
  const [tab, setTab] = useState(weekOnly ? 'recent' : 'all');
  const [season, setSeason] = useState('');
  const [department, setDepartment] = useState('');
  const [density, setDensity] = useDensity();
  const [products, setProducts] = useState(null);
  const [feed, setFeed] = useState(null);
  const [store, setStore] = useState(null);
  const [shops, setShops] = useState([]);
  const [into, setInto] = useState(savedInto);
  const [filters, setFilters] = useState(false);
  const [quick, setQuick] = useState(null);
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState([]);
  const [sent, setSent] = useState({});
  const [toast, setToast] = useState('');
  const [error, setError] = useState('');
  const [costCny, setCostCny] = useState('');
  const hold = useRef({ timer: 0, fired: false });

  // Bulk import mode state
  const [bulkMode, setBulkMode] = useState(false);
  const [bulkPicked, setBulkPicked] = useState(new Set());
  const [bulkInto, setBulkInto] = useState(savedBulkStores);
  const [bulkCardData, setBulkCardData] = useState({}); // { [id]: { tags, genImages, cogs, link1688, sizeChart, expanded } }
  const [storeDropOpen, setStoreDropOpen] = useState(false);
  const storeDropRef = useRef(null);
  const lastPickedRef = useRef(null);

  const load = useCallback(async (page = 1) => {
    const params = new URLSearchParams({ tab, page: String(page), limit: '60' });
    if (storeId) params.set('store', storeId);
    if (season) params.set('season', season);
    if (department) params.set('department', department);
    if (weekOnly) params.set('week', '1');
    const data = await api(`/api/spy/feed?${params}`);
    setFeed(data);
    setProducts((current) => (page > 1 && current ? [...current, ...data.products] : data.products));
  }, [tab, season, department, storeId, weekOnly]);

  useEffect(() => {
    setProducts(null);
    load().catch((err) => setError(err.message));
  }, [load]);

  useEffect(() => {
    api('/api/stores').then((data) => {
      setShops(data.stores);
      setInto((current) => current && data.stores.some((item) => item.slug === current) ? current : data.stores[0]?.slug || '');
    }).catch(() => {});
    if (storeId) api('/api/spy/home').then((data) => setStore(data.stores.find((item) => String(item.id) === String(storeId)) || null)).catch(() => {});
  }, [storeId]);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(''), 2600);
    return () => clearTimeout(timer);
  }, [toast]);

  const shopName = shops.find((item) => item.slug === into)?.name || 'shop';
  const active = (season ? 1 : 0) + (department ? 1 : 0);
  const isSent = (product) => sent[product.id] || product.status === 'approved';

  function chooseInto(slug) {
    setInto(slug);
    try { localStorage.setItem('spy.into', slug); } catch { /* private mode */ }
  }

  function toggleBulkInto(slug) {
    setBulkInto((current) => {
      const next = current.includes(slug) ? current.filter((s) => s !== slug) : [...current, slug];
      try { localStorage.setItem('spy.bulk.stores', JSON.stringify(next)); } catch {}
      return next;
    });
  }

  // Close store dropdown on outside click
  useEffect(() => {
    if (!storeDropOpen) return undefined;
    function handleClick(e) {
      if (storeDropRef.current && !storeDropRef.current.contains(e.target)) setStoreDropOpen(false);
    }
    document.addEventListener('pointerdown', handleClick);
    return () => document.removeEventListener('pointerdown', handleClick);
  }, [storeDropOpen]);

  async function importOne(product) {
    const body = { store: into };
    const cny = Number(costCny);
    if (Number.isFinite(cny) && cny > 0) body.cost_usd = cny;
    const data = await api(`/api/spy/products/${product.id}/import`, { method: 'POST', body });
    setSent((current) => ({ ...current, [product.id]: true }));
    return data.jobs?.[0];
  }

  async function importMany(list) {
    if (!list.length) return 0;
    setError('');
    const items = list.map((p) => ({ spy_product_id: p.id, store_ids: [into] }));
    try {
      const data = await api('/api/spy/import', { method: 'POST', body: { items } });
      const done = (data.results || items).length;
      setSent((current) => {
        const next = { ...current };
        list.forEach((p) => { next[p.id] = true; });
        return next;
      });
      setToast(`${done} sent to ${shopName}`);
      return done;
    } catch (err) {
      setError(err.message || 'Import failed.');
      return 0;
    }
  }

  async function bulkImport() {
    if (!bulkPicked.size) return;
    if (!bulkInto.length) { setError('Select at least one store.'); return; }
    setError('');
    const list = (products || []).filter((p) => bulkPicked.has(p.id));
    const items = list.map((product) => {
      const cardData = getCardData(product.id);
      const item = {
        spy_product_id: product.id,
        store_ids: bulkInto,
        generate_images: cardData.genImages === true,
        tags: cardData.tags || [],
      };
      const cny = Number(cardData.cogs);
      if (Number.isFinite(cny) && cny > 0) item.cogs_override = { amount: cny, currency: 'USD' };
      const supplier = String(cardData.supplierUrl || cardData.link1688 || '').trim();
      if (supplier) item.supplier_url = supplier;
      return item;
    });
    try {
      const data = await api('/api/spy/import', { method: 'POST', body: { items } });
      setSent((current) => {
        const next = { ...current };
        list.forEach((p) => { next[p.id] = true; });
        return next;
      });
      setToast(`${(data.results || items).length} sent`);
      setBulkPicked(new Set());
    } catch (err) {
      setError(err.message || 'Import failed.');
    }
  }

  function getCardData(id) {
    if (bulkCardData[id]) return bulkCardData[id];
    const product = (products || []).find((p) => p.id === id);
    const tags = product ? suggestTags(product.title) : [];
    return { tags, genImages: false, cogs: '', supplierUrl: '', link1688: '' };
  }

  function setCardData(id, patch) {
    setBulkCardData((prev) => ({ ...prev, [id]: { ...getCardData(id), ...patch } }));
  }

  function bulkTogglePick(id, event) {
    const productList = products || [];
    if (event?.shiftKey && lastPickedRef.current != null) {
      const lastIdx = productList.findIndex((p) => p.id === lastPickedRef.current);
      const curIdx = productList.findIndex((p) => p.id === id);
      if (lastIdx >= 0 && curIdx >= 0) {
        const from = Math.min(lastIdx, curIdx);
        const to = Math.max(lastIdx, curIdx);
        const range = productList.slice(from, to + 1).map((p) => p.id);
        setBulkPicked((prev) => {
          const next = new Set(prev);
          range.forEach((rid) => next.add(rid));
          return next;
        });
        return;
      }
    }
    lastPickedRef.current = id;
    setBulkPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function handleBulkKeyDown(e, id) {
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); bulkTogglePick(id, e.nativeEvent || e); }
  }

  function handleBulkGridKeyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      setBulkPicked(new Set());
      return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    const all = Array.from(e.currentTarget.querySelectorAll('[data-bulk-check]'));
    const focused = all.findIndex((el) => el === document.activeElement);
    if (focused < 0) return;
    e.preventDefault();
    let target = focused;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') target = focused - 1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') target = focused + 1;
    if (target >= 0 && target < all.length) all[target].focus();
  }

  function press(product) {
    hold.current.fired = false;
    window.clearTimeout(hold.current.timer);
    hold.current.timer = window.setTimeout(() => {
      hold.current.fired = true;
      setSelecting(true);
      setPicked((current) => (current.includes(product.id) ? current : [...current, product.id]));
      navigator.vibrate?.(8);
    }, 420);
  }

  function release() { window.clearTimeout(hold.current.timer); }

  function tap(product) {
    if (hold.current.fired) { hold.current.fired = false; return; }
    if (selecting) {
      setPicked((current) => (current.includes(product.id) ? current.filter((id) => id !== product.id) : [...current, product.id]));
      return;
    }
    setQuick(product);
  }

  const title = weekOnly ? 'New this week' : (store?.name || store?.domain || feed?.products?.[0]?.store_name || 'Store');
  const counts = feed && tab === 'all' ? feed.total : (store?.product_count ?? null);
  const shown = feed ? (tab === 'all' && !active ? feed.total : feed.filtered) : null;

  return (
    <div className="spy2">
      <header className="spy2-head">
        <a className="spy2-back" href="#spy" aria-label="All stores">‹</a>
        <div className="spy2-title">
          <h1>{title}</h1>
          <p>
            {counts != null ? `${Number(counts).toLocaleString()} products` : ' '}
            {store?.new_week ? <span> · +{store.new_week} this week</span> : null}
          </p>
        </div>
        {/* View / Bulk Import toggle */}
        <div className="spy2-mode-toggle">
          <button type="button" className={`spy2-mode-btn ${!bulkMode ? 'active' : ''}`} onClick={() => setBulkMode(false)}>View</button>
          <button type="button" className={`spy2-mode-btn ${bulkMode ? 'active' : ''}`} onClick={() => setBulkMode(true)}>Bulk Import</button>
        </div>
        {!bulkMode ? (
          <>
            <button type="button" className={`spy2-icon ${active ? 'dot' : ''}`} aria-label="Filters" onClick={() => setFilters(true)}>
              <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M3 6h14M6 10h8M8.5 14h3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none" /></svg>
            </button>
            <button type="button" className="spy2-text" onClick={() => { setSelecting((on) => !on); setPicked([]); }}>{selecting ? 'Cancel' : 'Select'}</button>
          </>
        ) : null}
      </header>
      {weekOnly ? null : (
        <Seg
          label="Feed"
          value={tab}
          onChange={setTab}
          options={[['all', 'All', store?.product_count ?? (tab === 'all' ? feed?.total : null)], ['bestsellers', 'Best sellers'], ['recent', 'New']]}
        />
      )}
      {error ? <p className="spy2-error" role="alert">{error}</p> : null}
      {products === null ? <p className="spy2-empty">Loading…</p> : null}
      {products && !products.length ? <p className="spy2-empty">Nothing here{active ? ' with these filters' : ''}.</p> : null}
      {active && shown != null ? <p className="spy2-match">{Number(shown).toLocaleString()} match · <button type="button" onClick={() => { setSeason(''); setDepartment(''); }}>Clear</button></p> : null}

      <div className={`spy2-grid g-${density}`} onKeyDown={bulkMode ? handleBulkGridKeyDown : undefined}>
        {(products || []).map((product) => {
          if (bulkMode) {
            const on = bulkPicked.has(product.id);
            const cd = getCardData(product.id);
            const group = cd.tags?.[0] || '';
            const dept = cd.tags?.[1] || '';
            const bulkImgSrc = (product.remote_image_url || product.image_url || '').replace(/width=\d+/, 'width=900');
            return (
              <article key={product.id} className={`spy2-card ${on ? 'bulk-picked' : ''}`}>
                <div className="spy2-frame spy2-frame-bulk">
                  {bulkImgSrc ? <img src={bulkImgSrc} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable="false" /> : <span className="ph" />}
                  <button
                    type="button"
                    className={`spy2-bulk-check${on ? ' on' : ''}`}
                    tabIndex={0}
                    data-bulk-check
                    onClick={(e) => { e.stopPropagation(); bulkTogglePick(product.id, e.nativeEvent); }}
                    onKeyDown={(e) => handleBulkKeyDown(e, product.id)}
                    aria-label={`${on ? 'Deselect' : 'Select'} ${product.title}`}
                    aria-pressed={on}
                  >
                    {on ? <svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1.5 5l2.5 2.5 4.5-4.5" /></svg> : null}
                  </button>
                </div>
                <p className="spy2-price" onClick={(e) => bulkTogglePick(product.id, e.nativeEvent)} style={{ cursor: 'pointer' }}>
                  <span>{money(product.price, product.currency)}</span>
                  {Number(product.compare_at_price) > Number(product.price) ? <s>{money(product.compare_at_price, product.currency)}</s> : null}
                </p>
                <p className="spy2-name" onClick={(e) => bulkTogglePick(product.id, e.nativeEvent)} style={{ cursor: 'pointer' }}>{product.title}</p>
                {/* Bulk strip */}
                <div className="spy2-bulk-strip">
                  <div className="spy2-tag-pills">
                    <TagPill
                      value={group}
                      options={GROUPS}
                      onPick={(next) => {
                        if (!next || next === 'HOME' || next === 'MISC') setCardData(product.id, { tags: next ? [next] : [] });
                        else setCardData(product.id, { tags: [next, dept || 'CLOTHING'] });
                      }}
                    />
                    {group && group !== 'HOME' && group !== 'MISC' ? (
                      <TagPill
                        value={dept}
                        options={TYPES}
                        onPick={(next) => setCardData(product.id, { tags: next ? [group, next] : [group] })}
                      />
                    ) : null}
                  </div>
                  <div className="spy2-igen">
                    <span>Image generation</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={cd.genImages ? 'true' : 'false'}
                      aria-label="Image generation"
                      className={`spy2-switch${cd.genImages ? ' on' : ''}`}
                      onClick={() => setCardData(product.id, { genImages: !cd.genImages })}
                    >
                      <i />
                    </button>
                  </div>
                  <label className="spy2-field">
                    <span>COGS (USD)</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      aria-label="COGS (USD)"
                      value={cd.cogs || ''}
                      onChange={(e) => setCardData(product.id, { cogs: e.target.value })}
                    />
                  </label>
                  <label className="spy2-field">
                    <span>Additional supplier link</span>
                    <input
                      type="url"
                      aria-label="Additional supplier link"
                      placeholder="1688 or other URL"
                      value={cd.supplierUrl || cd.link1688 || ''}
                      onChange={(e) => setCardData(product.id, { supplierUrl: e.target.value })}
                    />
                  </label>
                </div>
              </article>
            );
          }

          // View mode
          const on = picked.includes(product.id);
          const done = isSent(product);
          const viewImgSrc = (product.remote_image_url || product.image_url || '').replace(/width=\d+/, 'width=900');
          return (
            <article
              key={product.id}
              className={`spy2-card ${on ? 'picked' : ''}`}
              onClick={() => tap(product)}
            >
              <div
                className="spy2-frame"
                onPointerDown={() => press(product)}
                onPointerUp={release}
                onPointerLeave={release}
                onPointerCancel={release}
              >
                {viewImgSrc ? <img src={viewImgSrc} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable="false" /> : <span className="ph" />}
                {selecting ? <span className={`spy2-check ${on ? 'on' : ''}`} aria-hidden="true">{on ? '✓' : ''}</span> : null}
              </div>
              <p className="spy2-price">
                <span>{money(product.price, product.currency)}</span>
                {Number(product.compare_at_price) > Number(product.price) ? <s>{money(product.compare_at_price, product.currency)}</s> : null}
              </p>
              <p className="spy2-name">{product.title}</p>
            </article>
          );
        })}
      </div>

      {tab === 'all' && feed && feed.page < feed.pages ? (
        <div className="spy2-more"><button type="button" onClick={() => load(feed.page + 1).catch((err) => setError(err.message))}>Show more</button></div>
      ) : null}

      {/* View mode selection bar */}
      {!bulkMode && selecting ? (
        <div className="spy2-bar" role="toolbar" aria-label="Selection">
          <span>{picked.length ? `${picked.length} selected` : 'Tap to select'}</span>
          <button type="button" className="ghost" onClick={() => setPicked((products || []).filter((item) => !isSent(item)).map((item) => item.id))}>All</button>
          <button
            type="button"
            className="primary"
            disabled={!picked.length}
            onClick={async () => {
              const list = (products || []).filter((item) => picked.includes(item.id));
              await importMany(list);
              setPicked([]);
              setSelecting(false);
            }}
          >Import {picked.length || ''}</button>
        </div>
      ) : null}

      {/* Bulk import bottom bar */}
      {bulkMode ? (
        <div className="spy2-bulk-bar">
          <span className="spy2-bulk-bar-count">{bulkPicked.size > 0 ? `${bulkPicked.size} selected` : 'None selected'}</span>
          <div className="spy2-bulk-bar-sel">
            <button
              type="button"
              className="spy2-bulk-action-btn"
              onClick={() => setBulkPicked(new Set((products || []).map((p) => p.id)))}
            >All</button>
            <button
              type="button"
              className="spy2-bulk-action-btn"
              disabled={!bulkPicked.size}
              onClick={() => setBulkPicked(new Set())}
            >Clear</button>
          </div>
          <div className="spy2-store-dropdown" ref={storeDropRef}>
            <button type="button" className="spy2-bulk-action-btn" onClick={() => setStoreDropOpen((o) => !o)}>
              {bulkInto.length ? bulkInto.map((s) => shops.find((sh) => sh.slug === s)?.name || s).join(', ') : 'Stores'}
              <span style={{ marginLeft: 4, fontSize: 10 }}>{storeDropOpen ? '▾' : '▴'}</span>
            </button>
            {storeDropOpen ? (
              <div className="spy2-store-menu">
                {shops.map((shop) => (
                  <label key={shop.slug}>
                    <input type="checkbox" checked={bulkInto.includes(shop.slug)} onChange={() => toggleBulkInto(shop.slug)} />
                    {shop.name}
                  </label>
                ))}
              </div>
            ) : null}
          </div>
          <div className="spy2-bulk-bar-actions">
            <button
              type="button"
              className="spy2-bulk-action-btn"
              onClick={() => {
                const allIds = (products || []).map((p) => p.id);
                const allTags = [...new Set(allIds.flatMap((id) => getCardData(id).tags))];
                if (!allTags.length) return;
                allIds.forEach((id) => setCardData(id, { tags: allTags }));
              }}
            >Apply tags to all</button>
            <button
              type="button"
              className={`spy2-bulk-action-btn spy2-gen-all-toggle ${(products || []).some((p) => getCardData(p.id).genImages) ? 'on' : ''}`}
              onClick={() => {
                const ids = (products || []).map((p) => p.id);
                const anyOn = ids.some((id) => getCardData(id).genImages);
                ids.forEach((id) => setCardData(id, { genImages: !anyOn }));
              }}
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ verticalAlign: -2 }}>
                <rect x="2" y="3" width="12" height="10" rx="1.5" />
                <circle cx="5.5" cy="6.5" r="1.2" />
                <path d="M2 11l3-3 2.5 2.5 2-2 4.5 4.5" />
              </svg>
              {' '}Images {(products || []).some((p) => getCardData(p.id).genImages) ? 'on' : 'off'}
            </button>
          </div>
          <button
            type="button"
            className="spy2-bulk-import-btn"
            disabled={!bulkPicked.size || !bulkInto.length}
            onClick={bulkImport}
          >
            Import {bulkPicked.size || ''}
          </button>
        </div>
      ) : null}

      <Sheet open={filters} onClose={() => setFilters(false)} title="Filter">
        <p className="sheet2-label">Season</p>
        <Seg label="Season" value={season} onChange={setSeason} options={SEASONS.map(([id, text]) => [id, text, id ? feed?.facets?.season?.[id] : null])} />
        <p className="sheet2-label">Department</p>
        <Seg label="Department" value={department} onChange={setDepartment} options={DEPARTMENTS.map(([id, text]) => [id, text, id ? feed?.facets?.department?.[id] : null])} />
        <p className="sheet2-label">Grid</p>
        <Seg label="Grid" value={density} onChange={setDensity} options={GRID} />
        {shops.length > 1 ? (
          <>
            <p className="sheet2-label">Import into</p>
            <Seg label="Import into" value={into} onChange={chooseInto} options={shops.map((item) => [item.slug, item.name])} />
          </>
        ) : null}
      </Sheet>

      <Sheet open={Boolean(quick)} onClose={() => setQuick(null)} className="quick">
        {quick ? (
          <div className="spy2-quick">
            <div className="spy2-quick-img">{quick.image_url ? <img src={quick.image_url.replace(/width=\d+/, 'width=900')} alt="" referrerPolicy="no-referrer" /> : <span className="ph" />}</div>
            <div className="spy2-quick-body">
              <p className="spy2-quick-store">{quick.store_name}</p>
              <h2>{quick.title}</h2>
              <p className="spy2-price big">
                <span>{money(quick.price, quick.currency)}</span>
                {Number(quick.compare_at_price) > Number(quick.price) ? <s>{money(quick.compare_at_price, quick.currency)}</s> : null}
              </p>
              <p className="spy2-hint">Imports at converted competitor price unless you enter supplier COGS (USD).</p>
              <label className="spy2-cogs">
                <span>Supplier COGS (USD)</span>
                <input
                  type="text"
                  inputMode="decimal"
                  placeholder="Optional"
                  value={costCny}
                  onChange={(e) => setCostCny(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="spy2-primary"
                disabled={isSent(quick)}
                onClick={() => importOne(quick).then(() => { setToast(`Sent to ${shopName}`); setQuick(null); }).catch((err) => setError(err.message))}
              >{isSent(quick) ? 'Imported' : `Import to ${shopName}`}</button>
              <div className="spy2-quick-row">
                <button type="button" onClick={() => api(`/api/spy/products/${quick.id}/skip`, { method: 'POST', body: {} }).then(() => { setProducts((list) => list.filter((item) => item.id !== quick.id)); setQuick(null); })}>Hide</button>
                <a href={quick.product_url} target="_blank" rel="noreferrer">Original ↗</a>
              </div>
            </div>
          </div>
        ) : null}
      </Sheet>

      {toast ? <div className="spy2-toast" role="status">{toast} · <a href="#queue">Imports</a></div> : null}
    </div>
  );
}

function money(amount, currency) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return amount ? String(amount) : '—';
  const code = currency && /^[A-Z]{3}$/.test(currency) ? currency : 'USD';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol' }).format(value);
  } catch {
    return value.toFixed(2);
  }
}
