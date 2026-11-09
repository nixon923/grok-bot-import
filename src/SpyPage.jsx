import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner } from './ui.jsx';

const SIGNALS = [
  ['', 'Any signal'],
  ['new_launch', 'New launch'],
  ['rank_jump', 'Rank jump'],
  ['cross_store', 'Cross-store'],
];

export function SpyPage() {
  const [tab, setTab] = useState('feed');
  const [products, setProducts] = useState(null);
  const [stores, setStores] = useState([]);
  const [shops, setShops] = useState([]);
  const [shop, setShop] = useState('adler-house');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [filters, setFilters] = useState({
    store: '', cohort: '', audience: '', season: 'fw', signal: '', from: '', to: '', week: false,
  });
  const [focus, setFocus] = useState(0);
  const [csv, setCsv] = useState('');
  const [busy, setBusy] = useState('');

  async function loadStores() {
    const data = await api('/api/spy/stores');
    setStores(data.stores);
  }

  async function loadFeed(next = filters) {
    const params = new URLSearchParams();
    if (next.store) params.set('store', next.store);
    if (next.cohort) params.set('cohort', next.cohort);
    if (next.audience) params.set('audience', next.audience);
    if (next.season) params.set('season', next.season);
    if (next.signal) params.set('signal', next.signal);
    if (next.from) params.set('from', next.from);
    if (next.to) params.set('to', next.to);
    if (next.week) params.set('week', '1');
    const data = await api(`/api/spy/feed?${params}`);
    setProducts(data.products);
  }

  useEffect(() => {
    Promise.all([loadStores(), loadFeed(), api('/api/stores').then((data) => {
      setShops(data.stores);
      if (data.stores[0]) setShop(data.stores[0].slug);
    })]).catch((err) => setError(err.message));
    // initial
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setFocus(0);
    loadFeed(filters).catch((err) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters]);

  const visible = products || [];
  const focused = visible[Math.min(focus, Math.max(visible.length - 1, 0))] || null;

  async function act(product, path) {
    setBusy(String(product.id));
    setError('');
    try {
      if (path === 'approve') {
        const data = await api(`/api/spy/products/${product.id}/approve`, { method: 'POST', body: { store: shop } });
        setNotice(`Approved into ${data.store}. It is on Picks, ready for a supplier.`);
      } else {
        await api(`/api/spy/products/${product.id}/skip`, { method: 'POST', body: {} });
      }
      setProducts((current) => (current || []).filter((item) => item.id !== product.id));
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  useEffect(() => {
    function onKey(event) {
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return;
      if (event.metaKey || event.ctrlKey || event.altKey || tab !== 'feed') return;
      if (!visible.length) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === 'j') {
        event.preventDefault();
        setFocus((index) => Math.min(visible.length - 1, index + 1));
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp' || event.key === 'k') {
        event.preventDefault();
        setFocus((index) => Math.max(0, index - 1));
      } else if ((event.key === 'a' || event.key === 'y') && focused) act(focused, 'approve');
      else if ((event.key === 's' || event.key === 'n') && focused) act(focused, 'skip');
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  async function saveCsv(event) {
    event.preventDefault();
    setBusy('csv');
    setError('');
    try {
      await api('/api/spy/stores', { method: 'POST', body: { csv } });
      setCsv('');
      setNotice('Stores saved.');
      await loadStores();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function refresh(id) {
    setBusy(`refresh-${id}`);
    setError('');
    try {
      const data = await api(`/api/spy/stores/${id}/refresh`, { method: 'POST', body: {} });
      setNotice(`${data.store?.domain || 'Store'} ${data.store?.health || 'fetched'}. ${data.products || 0} products.`);
      await loadStores();
      await loadFeed();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  const ownOn = stores.some((store) => store.cohort === 'own' && store.enabled);

  return (
    <div className="picks-page">
      <header className="page-head tight">
        <div>
          <p className="kicker">Competitor feed</p>
          <h1>Spy</h1>
          <p className="deck">New launches and best-seller moves. A approves into Picks. S skips. Photos stay on the store’s CDN until you approve.</p>
        </div>
      </header>
      <div className="filters">
        <button type="button" className={tab === 'feed' && !filters.week ? 'on' : ''} onClick={() => { setTab('feed'); setFilters((current) => ({ ...current, week: false })); }}>Feed</button>
        <button type="button" className={filters.week ? 'on' : ''} onClick={() => { setTab('feed'); setFilters((current) => ({ ...current, week: true })); }}>This week</button>
        <button type="button" className={tab === 'stores' ? 'on' : ''} onClick={() => setTab('stores')}>Stores</button>
      </div>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      {tab === 'stores' ? (
        <StoresTab
          stores={stores}
          ownOn={ownOn}
          csv={csv}
          setCsv={setCsv}
          busy={busy}
          onSave={saveCsv}
          onRefresh={refresh}
          onOwn={async (enabled) => {
            await api('/api/spy/own', { method: 'POST', body: { enabled } });
            await loadStores();
          }}
        />
      ) : (
        <>
          <div className="pick-filters">
            <label><span>Store</span>
              <select value={filters.store} onChange={(event) => setFilters({ ...filters, store: event.target.value })}>
                <option value="">All stores</option>
                {stores.map((store) => <option key={store.id} value={store.id}>{store.name}</option>)}
              </select>
            </label>
            <label><span>Cohort</span>
              <select value={filters.cohort} onChange={(event) => setFilters({ ...filters, cohort: event.target.value })}>
                <option value="">All cohorts</option>
                <option value="arthur_bryan">arthur_bryan</option>
                <option value="original">original</option>
                <option value="own">own</option>
              </select>
            </label>
            <label><span>Category</span>
              <select value={filters.audience} onChange={(event) => setFilters({ ...filters, audience: event.target.value })}>
                <option value="">All</option>
                <option value="women">Women</option>
                <option value="men">Men</option>
                <option value="home">Home</option>
                <option value="general">General</option>
              </select>
            </label>
            <label><span>Season</span>
              <select value={filters.season} onChange={(event) => setFilters({ ...filters, season: event.target.value })}>
                <option value="fw">Fall/Winter + all-season</option>
                <option value="ss">Spring/Summer</option>
                <option value="all">All-season only</option>
                <option value="all-seasons">Every season</option>
              </select>
            </label>
            <label><span>Signal</span>
              <select value={filters.signal} onChange={(event) => setFilters({ ...filters, signal: event.target.value })}>
                {SIGNALS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <label><span>From</span>
              <input type="date" value={filters.from} onChange={(event) => setFilters({ ...filters, from: event.target.value })} />
            </label>
            <label><span>To</span>
              <input type="date" value={filters.to} onChange={(event) => setFilters({ ...filters, to: event.target.value })} />
            </label>
            <label><span>Into</span>
              <select value={shop} onChange={(event) => setShop(event.target.value)}>
                {shops.map((item) => <option key={item.slug} value={item.slug}>{item.name}</option>)}
              </select>
            </label>
          </div>
          {products === null ? <p className="muted">Loading the feed…</p> : null}
          {products && !visible.length ? <p className="empty">Nothing in this filter yet. Refresh a store to take a snapshot.</p> : null}
          <div className="picks spy-grid">
            {visible.map((product, index) => (
              <article key={product.id} className={`pick ${index === focus ? 'on' : ''}`} tabIndex={index === focus ? 0 : -1} onFocus={() => setFocus(index)}>
                {product.image_url ? <img className="pick-shot" src={product.image_url} alt="" referrerPolicy="no-referrer" /> : <div className="pick-shot ph">{product.title.slice(0, 1)}</div>}
                <h2>{product.title}</h2>
                <p className="pick-meta">{product.store_name} · {product.cohort}{product.best_rank ? ` · #${product.best_rank}` : ''}</p>
                <p className="pick-meta">{product.price || '—'}{product.compare_at_price ? ` · was ${product.compare_at_price}` : ''}</p>
                <p className="chips">
                  {product.signal_kind ? <span className="pill">{product.signal_kind.replace('_', ' ')}</span> : null}
                  <span className="pill">{product.season === 'fw' ? 'FW' : product.season === 'ss' ? 'SS' : 'All-season'}</span>
                  <span className="pill">{product.audience}</span>
                </p>
                <div className="yesno">
                  <button type="button" className="on yes" disabled={busy === String(product.id)} onClick={() => act(product, 'approve')}>Approve</button>
                  <button type="button" disabled={busy === String(product.id)} onClick={() => act(product, 'skip')}>Skip</button>
                </div>
              </article>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function StoresTab({ stores, ownOn, csv, setCsv, busy, onSave, onRefresh, onOwn }) {
  return (
    <div>
      <label className="check">
        <input type="checkbox" checked={ownOn} onChange={(event) => onOwn(event.target.checked)} />
        Own stores — watch the Shopify domains already in Settings
      </label>
      <form className="panel" onSubmit={onSave}>
        <h2>Add domains</h2>
        <p className="muted">Paste CSV: cohort, domain, name, category, market, trustpilot_reviews.</p>
        <textarea rows={6} value={csv} onChange={(event) => setCsv(event.target.value)} placeholder="original,example.com,Example,Women's Fashion,US,10" />
        <button className="btn" type="submit" disabled={busy === 'csv'}>Save stores</button>
      </form>
      <div className="spy-table">
        <div className="spy-row head">
          <span>Cohort</span><span>Domain</span><span>Name</span><span>Category</span><span>Market</span><span>Trustpilot</span><span>Health</span><span>Last fetch</span><span />
        </div>
        {stores.map((store) => (
          <div className="spy-row" key={store.id}>
            <span>{store.cohort}</span>
            <span>{store.domain}</span>
            <span>{store.name}</span>
            <span>{store.category}</span>
            <span>{store.market}</span>
            <span>{store.trustpilot_reviews ?? '—'}</span>
            <span className={store.health === 'ok' ? 'good' : store.health ? 'warn' : ''}>{healthLabel(store)}</span>
            <span>{store.last_fetch_at ? new Date(store.last_fetch_at).toLocaleString() : '—'}{store.last_request_count ? ` · ${store.last_request_count} req` : ''}</span>
            <button className="btn ghost" type="button" disabled={busy === `refresh-${store.id}`} onClick={() => onRefresh(store.id)}>Refresh</button>
          </div>
        ))}
      </div>
    </div>
  );
}

function healthLabel(store) {
  if (!store.health) return 'Not fetched';
  if (store.health === 'ok' && store.best_sellers === 'unavailable') return 'OK · best-sellers unavailable';
  if (store.health === 'blocked_401') return '401 blocked';
  if (store.health === 'not_shopify') return '404 not Shopify';
  if (store.health === 'ssl_failure') return 'SSL failure';
  if (store.health === 'redirect_other_domain') return `Redirect to ${store.health_detail}`;
  return store.health_detail ? `${store.health}: ${store.health_detail}` : store.health;
}
