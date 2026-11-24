import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { useDensity } from './Pop.jsx';
import { Seg, Sheet } from './Sheet.jsx';

const SEASONS = [['', 'Any'], ['winter', 'Winter'], ['summer', 'Summer'], ['evergreen', 'Evergreen']];
const DEPARTMENTS = [['', 'All'], ['women', 'Women'], ['men', 'Men'], ['home', 'Home'], ['misc', 'Misc']];
const GRID = [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']];

const TAG_RULES = [
  // Department
  [/\bwomen'?s?\b/i, 'WOMEN'],
  [/\bmen'?s?\b/i, 'MEN'],
  [/\bkids?\b|\bchildren'?s?\b/i, 'KIDS'],
  // Type
  [/\bboot(s|ie)?\b/i, 'SHOES'],
  [/\bshoe(s)?\b|\bsneaker(s)?\b|\bsandal(s)?\b|\bloafer(s)?\b|\bheel(s)?\b|\bflat(s)?\b/i, 'SHOES'],
  [/\bjacket(s)?\b|\bcoat(s)?\b|\bblazer(s)?\b|\bparka(s)?\b|\bouterwear\b/i, 'OUTERWEAR'],
  [/\bdress(es)?\b/i, 'DRESSES'],
  [/\bskirt(s)?\b/i, 'SKIRTS'],
  [/\bjeans?\b|\bpant(s)?\b|\btrouser(s)?\b|\bshort(s)?\b|\bjogger(s)?\b|\bbottom(s)?\b/i, 'BOTTOMS'],
  [/\bbag(s)?\b|\bhandbag(s)?\b|\btote(s)?\b|\bclutch(es)?\b|\bpurse(s)?\b/i, 'BAGS'],
  [/\btop(s)?\b|\bblouse(s)?\b|\bshirt(s)?\b|\btee(s)?\b|\bt-shirt(s)?\b|\bsweat(er|shirt)(s)?\b|\bhoodie(s)?\b|\bknit(s)?\b/i, 'CLOTHING'],
  [/\bset(s)?\b|\bjumpsuit(s)?\b|\bromper(s)?\b|\bplaysuit(s)?\b/i, 'CLOTHING'],
  [/\bswim(wear|suit)?\b|\bbikini(s)?\b/i, 'SWIMWEAR'],
  [/\bjewel(le)?ry\b|\bnecklace(s)?\b|\bbracelet(s)?\b|\bearring(s)?\b|\bring(s)?\b/i, 'ACCESSORIES'],
  [/\bhat(s)?\b|\bscarf?\b|\bscarves\b|\bbelt(s)?\b|\bwatch(es)?\b|\bsunglasses\b|\bglasses\b/i, 'ACCESSORIES'],
];

const ALL_TAGS = [...new Set(TAG_RULES.map(([, tag]) => tag))];

function autoTags(title) {
  const t = String(title || '');
  const out = [];
  const seen = new Set();
  for (const [re, tag] of TAG_RULES) {
    if (re.test(t) && !seen.has(tag)) { out.push(tag); seen.add(tag); }
  }
  return out;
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
    if (Number.isFinite(cny) && cny > 0) body.cost_cny = cny;
    const data = await api(`/api/spy/products/${product.id}/import`, { method: 'POST', body });
    setSent((current) => ({ ...current, [product.id]: true }));
    return data.jobs?.[0];
  }

  async function importMany(list) {
    setError('');
    let done = 0;
    for (let i = 0; i < list.length; i += 4) {
      const results = await Promise.allSettled(list.slice(i, i + 4).map(importOne));
      done += results.filter((item) => item.status === 'fulfilled').length;
      const failed = results.find((item) => item.status === 'rejected');
      if (failed) setError(failed.reason?.message || 'Import failed.');
    }
    setToast(`${done} sent to ${shopName}`);
    return done;
  }

  async function bulkImport() {
    if (!bulkPicked.size) return;
    if (!bulkInto.length) { setError('Select at least one store.'); return; }
    setError('');
    let done = 0;
    const list = (products || []).filter((p) => bulkPicked.has(p.id));
    for (const product of list) {
      const cardData = bulkCardData[product.id] || {};
      const body = {
        generate_images: cardData.genImages === true,
        tags: cardData.tags || [],
      };
      const cny = Number(cardData.cogs);
      if (Number.isFinite(cny) && cny > 0) body.cost_cny = cny;
      if (cardData.link1688) body.link_1688 = cardData.link1688;
      for (const store of bulkInto) {
        try {
          await api(`/api/spy/products/${product.id}/import`, { method: 'POST', body: { ...body, store } });
          done++;
        } catch (err) {
          setError(err.message);
        }
      }
    }
    setSent((current) => {
      const next = { ...current };
      list.forEach((p) => { next[p.id] = true; });
      return next;
    });
    setToast(`${done} sent`);
    setBulkPicked(new Set());
  }

  function getCardData(id) {
    if (bulkCardData[id]) return bulkCardData[id];
    const product = (products || []).find((p) => p.id === id);
    const tags = product ? autoTags(product.title) : [];
    return { tags, genImages: false, cogs: '', link1688: '', sizeChart: '', expanded: false };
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
    if (e.key === ' ') { e.preventDefault(); bulkTogglePick(id, e); }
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

      <div className={`spy2-grid g-${density}`}>
        {(products || []).map((product) => {
          if (bulkMode) {
            const on = bulkPicked.has(product.id);
            const cd = getCardData(product.id);
            const availTags = ALL_TAGS.filter((t) => !(cd.tags || []).includes(t));
            return (
              <article key={product.id} className={`spy2-card ${on ? 'bulk-picked' : ''}`}>
                <button
                  type="button"
                  className="spy2-frame spy2-frame-bulk"
                  onClick={(e) => bulkTogglePick(product.id, e.nativeEvent)}
                  onKeyDown={(e) => handleBulkKeyDown(e, product.id)}
                  aria-label={`${on ? 'Deselect' : 'Select'} ${product.title}`}
                >
                  {product.image_url ? <img src={product.image_url} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable="false" /> : <span className="ph" />}
                  {on ? <span className="spy2-bulk-badge" aria-hidden="true">&#10003;</span> : null}
                </button>
                <p className="spy2-price">
                  <span>{money(product.price, product.currency)}</span>
                  {Number(product.compare_at_price) > Number(product.price) ? <s>{money(product.compare_at_price, product.currency)}</s> : null}
                </p>
                <p className="spy2-name">{product.title}</p>
                {/* Bulk strip */}
                <div className="spy2-bulk-strip">
                  {/* Row 1: tags */}
                  <div className="spy2-bulk-row spy2-bulk-row-tags">
                    <div className="spy2-bulk-tags">
                      {(cd.tags || []).map((tag, ti) => (
                        <span key={ti} className="spy2-tag-chip">
                          {tag}
                          <button type="button" className="spy2-tag-remove" onClick={() => setCardData(product.id, { tags: cd.tags.filter((_, j) => j !== ti) })}>×</button>
                        </span>
                      ))}
                      {availTags.length > 0 ? (
                        <select
                          className="spy2-tag-select"
                          value=""
                          onChange={(e) => { if (e.target.value) setCardData(product.id, { tags: [...(cd.tags || []), e.target.value] }); }}
                        >
                          <option value="">+</option>
                          {availTags.map((t) => <option key={t} value={t}>{t}</option>)}
                        </select>
                      ) : null}
                    </div>
                  </div>
                  {/* Row 2: gen-images toggle + COGS + expand */}
                  <div className="spy2-bulk-row spy2-bulk-row-cogs">
                    <button
                      type="button"
                      className={`spy2-gen-toggle ${cd.genImages ? 'on' : 'off'}`}
                      title={cd.genImages ? 'Generate images: on' : 'Generate images: off'}
                      onClick={() => setCardData(product.id, { genImages: !cd.genImages })}
                    >
                      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="2" y="3" width="12" height="10" rx="1.5" />
                        <circle cx="5.5" cy="6.5" r="1.2" />
                        <path d="M2 11l3-3 2.5 2.5 2-2 4.5 4.5" />
                      </svg>
                    </button>
                    <input
                      type="text"
                      inputMode="decimal"
                      className="spy2-cogs-input"
                      placeholder={product.currency === 'CNY' ? '¥0.00' : '$0.00'}
                      value={cd.cogs || ''}
                      onChange={(e) => setCardData(product.id, { cogs: e.target.value })}
                    />
                    <button
                      type="button"
                      className="spy2-expand-chevron"
                      onClick={() => setCardData(product.id, { expanded: !cd.expanded })}
                      aria-label="Expand"
                    >
                      {cd.expanded ? '▾' : '▸'}
                    </button>
                  </div>
                  {/* Expanded fields */}
                  {cd.expanded ? (
                    <div className="spy2-expanded-fields">
                      <input
                        type="url"
                        className="spy2-cogs-input"
                        placeholder="1688 link"
                        value={cd.link1688 || ''}
                        onChange={(e) => setCardData(product.id, { link1688: e.target.value })}
                      />
                      <textarea
                        className="spy2-size-chart-input"
                        placeholder="Paste size chart"
                        rows={3}
                        value={cd.sizeChart || ''}
                        onChange={(e) => setCardData(product.id, { sizeChart: e.target.value })}
                      />
                    </div>
                  ) : null}
                </div>
              </article>
            );
          }

          // View mode
          const on = picked.includes(product.id);
          const done = isSent(product);
          return (
            <article key={product.id} className={`spy2-card ${on ? 'picked' : ''}`}>
              <button
                type="button"
                className="spy2-frame"
                onPointerDown={() => press(product)}
                onPointerUp={release}
                onPointerLeave={release}
                onPointerCancel={release}
                onContextMenu={(event) => event.preventDefault()}
                onClick={() => tap(product)}
                aria-label={product.title}
              >
                {product.image_url ? <img src={product.image_url} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable="false" /> : <span className="ph" />}
                {selecting ? <span className={`spy2-check ${on ? 'on' : ''}`} aria-hidden="true">{on ? '✓' : ''}</span> : null}
              </button>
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
              <p className="spy2-hint">Imports at converted competitor price unless you enter supplier COGS (CNY).</p>
              <label className="spy2-cogs">
                <span>Supplier COGS (CNY)</span>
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
