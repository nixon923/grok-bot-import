import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { useDensity } from './Pop.jsx';
import { Seg, Sheet } from './Sheet.jsx';

const SEASONS = [['', 'Any'], ['winter', 'Winter'], ['summer', 'Summer'], ['evergreen', 'Evergreen']];
const DEPARTMENTS = [['', 'All'], ['women', 'Women'], ['men', 'Men'], ['home', 'Home'], ['misc', 'Misc']];
const GRID = [['s', 'Small'], ['m', 'Medium'], ['l', 'Large']];

function savedInto() {
  try { return localStorage.getItem('spy.into') || ''; } catch { return ''; }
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
        <button type="button" className={`spy2-icon ${active ? 'dot' : ''}`} aria-label="Filters" onClick={() => setFilters(true)}>
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><path d="M3 6h14M6 10h8M8.5 14h3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none" /></svg>
        </button>
        <button type="button" className="spy2-text" onClick={() => { setSelecting((on) => !on); setPicked([]); }}>{selecting ? 'Cancel' : 'Select'}</button>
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
              {!selecting ? (
                <button
                  type="button"
                  className={`spy2-add ${done ? 'done' : ''}`}
                  aria-label={done ? 'Imported' : `Import ${product.title}`}
                  disabled={done}
                  onClick={() => importOne(product).then(() => setToast(`Sent to ${shopName}`)).catch((err) => setError(err.message))}
                >{done ? '✓' : '+'}</button>
              ) : null}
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

      {selecting ? (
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
