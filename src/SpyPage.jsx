import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { Banner } from './ui.jsx';

const TABS = [
  ['all', 'Entire Feed'],
  ['bestsellers', 'Top 200 Best Sellers'],
  ['recent', 'Recent 200 Added'],
];

const SEASONS = [
  ['winter', 'Winter'],
  ['summer', 'Summer'],
  ['evergreen', 'Evergreen'],
];

const DEPARTMENTS = [
  ['women', 'Women'],
  ['men', 'Men'],
  ['home', 'Home'],
  ['misc', 'Misc'],
];

export function SpyPage() {
  const [tab, setTab] = useState('all');
  const [season, setSeason] = useState('');
  const [department, setDepartment] = useState('');
  const [store, setStore] = useState('');
  const [page, setPage] = useState(1);
  const [feed, setFeed] = useState(null);
  const [stores, setStores] = useState([]);
  const [shops, setShops] = useState([]);
  const [shop, setShop] = useState('adler-house');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [focus, setFocus] = useState(0);
  const [csv, setCsv] = useState('');
  const [busy, setBusy] = useState('');
  const [showStores, setShowStores] = useState(false);
  const cards = useRef([]);

  async function load(next = {}) {
    const params = new URLSearchParams();
    params.set('tab', next.tab ?? tab);
    params.set('page', String(next.page ?? page));
    const seasonValue = next.season ?? season;
    const departmentValue = next.department ?? department;
    const storeValue = next.store ?? store;
    if (seasonValue) params.set('season', seasonValue);
    if (departmentValue) params.set('department', departmentValue);
    if (storeValue) params.set('store', storeValue);
    const data = await api(`/api/spy/feed?${params}`);
    setFeed(data);
  }

  useEffect(() => {
    Promise.all([
      api('/api/spy/stores').then((data) => setStores(data.stores)),
      api('/api/stores').then((data) => {
        setShops(data.stores);
        if (data.stores[0]) setShop(data.stores[0].slug);
      }),
      load(),
    ]).catch((err) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setFocus(0);
    load().catch((err) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, season, department, store, page]);

  const products = feed?.products || [];
  const focused = products[Math.min(focus, Math.max(products.length - 1, 0))] || null;

  useEffect(() => {
    cards.current[focus]?.scrollIntoView({ block: 'nearest' });
  }, [focus]);

  async function act(product, path) {
    setBusy(String(product.id));
    setError('');
    try {
      if (path === 'approve') {
        const data = await api(`/api/spy/products/${product.id}/approve`, { method: 'POST', body: { store: shop } });
        setNotice(`Sent to ${data.store}.`);
      } else {
        await api(`/api/spy/products/${product.id}/skip`, { method: 'POST', body: {} });
        setNotice('Skipped.');
      }
      await load();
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
      if (document.querySelector('[role="dialog"]')) return;
      if (event.metaKey || event.ctrlKey || event.altKey || showStores) return;
      if (!products.length) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown' || event.key === 'j') {
        event.preventDefault();
        setFocus((index) => Math.min(products.length - 1, index + 1));
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp' || event.key === 'k') {
        event.preventDefault();
        setFocus((index) => Math.max(0, index - 1));
      } else if ((event.key === 'a' || event.key === 'y') && focused) act(focused, 'approve');
      else if ((event.key === 's' || event.key === 'n') && focused) act(focused, 'skip');
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  function chip(current, value, set) {
    setPage(1);
    set(current === value ? '' : value);
  }

  const ownOn = stores.some((item) => item.cohort === 'own' && item.enabled);

  async function refresh(id) {
    setBusy(`refresh-${id}`);
    try {
      const data = await api(`/api/spy/stores/${id}/refresh`, { method: 'POST', body: {} });
      setNotice(`${data.store?.domain || 'Store'} · ${data.store?.health || 'fetched'}`);
      const next = await api('/api/spy/stores');
      setStores(next.stores);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="hub-page">
      <div className="hud">
        <p className="count">
          {feed ? feed.total.toLocaleString() : '—'}
          <span>in the feed</span>
        </p>
        <p className="count-sub">{feed ? `${feed.filtered.toLocaleString()} match` : ''}</p>
      </div>
      <div className="seg" role="tablist" aria-label="Feed">
        {TABS.map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => { setPage(1); setTab(id); }}>
            {label}
          </button>
        ))}
      </div>
      <div className="chips" role="group" aria-label="Season">
        {SEASONS.map(([id, label]) => (
          <button key={id} type="button" className={season === id ? 'on' : ''} aria-pressed={season === id} onClick={() => chip(season, id, setSeason)}>{label}</button>
        ))}
        <span className="chip-gap" />
        {DEPARTMENTS.map(([id, label]) => (
          <button key={id} type="button" className={department === id ? 'on' : ''} aria-pressed={department === id} onClick={() => chip(department, id, setDepartment)}>{label}</button>
        ))}
        <label className="inline-select">
          <span className="sr">Store</span>
          <select value={store} onChange={(event) => { setPage(1); setStore(event.target.value); }}>
            <option value="">All stores</option>
            {stores.map((item) => <option key={item.id} value={item.id}>{item.name || item.domain}</option>)}
          </select>
        </label>
      </div>
      <p className="hint" aria-live="polite">
        {focused ? <span>{focused.title}</span> : null}
        <span>A sends to</span>
        <select aria-label="Shop" value={shop} onChange={(event) => setShop(event.target.value)}>
          {shops.map((item) => <option key={item.slug} value={item.slug}>{item.name}</option>)}
        </select>
        <span>S skips</span>
      </p>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      {feed === null ? <p className="muted">Loading…</p> : null}
      {feed && !products.length ? <p className="empty">Nothing in this view.</p> : null}
      <div className="dense">
        {products.map((product, index) => (
          <a
            key={product.id}
            className={`pcard ${index === focus ? 'on' : ''}`}
            href={product.product_url}
            target="_blank"
            rel="noreferrer"
            aria-label={product.title}
            ref={(node) => { cards.current[index] = node; }}
            onFocus={() => setFocus(index)}
          >
            <span className="frame">
              {product.image_url
                ? <img src={product.image_url} alt="" width="480" height="480" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
                : <span className="ph" />}
            </span>
            <span className="prices">
              <span>{money(product.price, product.currency)}</span>
              {product.compare_at_price && product.compare_at_price !== product.price
                ? <s>{money(product.compare_at_price, product.currency)}</s>
                : null}
            </span>
          </a>
        ))}
      </div>
      {tab === 'all' && feed && feed.pages > 1 ? (
        <div className="pager">
          <button className="btn ghost" type="button" disabled={feed.page <= 1} onClick={() => setPage(feed.page - 1)}>Previous</button>
          <span>{feed.page} / {feed.pages}</span>
          <button className="btn ghost" type="button" disabled={feed.page >= feed.pages} onClick={() => setPage(feed.page + 1)}>Next</button>
        </div>
      ) : null}
      <details className="fold" open={showStores} onToggle={(event) => setShowStores(event.currentTarget.open)}>
        <summary>Stores</summary>
        <label className="check">
          <input
            type="checkbox"
            checked={ownOn}
            onChange={async (event) => {
              await api('/api/spy/own', { method: 'POST', body: { enabled: event.target.checked } });
              const data = await api('/api/spy/stores');
              setStores(data.stores);
            }}
          />
          Watch own Shopify domains
        </label>
        <form
          className="panel"
          onSubmit={async (event) => {
            event.preventDefault();
            setBusy('csv');
            try {
              await api('/api/spy/stores', { method: 'POST', body: { csv } });
              setCsv('');
              setNotice('Stores saved.');
              const data = await api('/api/spy/stores');
              setStores(data.stores);
            } catch (err) {
              setError(err.message);
            } finally {
              setBusy('');
            }
          }}
        >
          <textarea rows={4} value={csv} onChange={(event) => setCsv(event.target.value)} placeholder="cohort, domain, name, category, market, reviews" aria-label="Store CSV" />
          <button className="btn" type="submit" disabled={busy === 'csv'}>Save</button>
        </form>
        <ul className="store-list">
          {stores.map((item) => (
            <li key={item.id}>
              <span>{item.name || item.domain}</span>
              <span className={item.health === 'ok' ? 'good' : item.health ? 'warn' : 'muted'}>{healthLabel(item)}</span>
              <button className="btn ghost" type="button" disabled={busy === `refresh-${item.id}`} onClick={() => refresh(item.id)}>Refresh</button>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function money(amount, currency) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return amount ? String(amount) : '—';
  const code = currency && /^[A-Z]{3}$/.test(currency) ? currency : '';
  if (!code) return value.toFixed(2);
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: code }).format(value);
  } catch {
    return `${code} ${value.toFixed(2)}`;
  }
}

function healthLabel(store) {
  if (!store.health) return 'Not fetched';
  if (store.health === 'ok' && store.best_sellers === 'unavailable') return 'OK · ranks unavailable';
  if (store.health === 'blocked_401') return '401';
  if (store.health === 'not_shopify') return 'Not Shopify';
  if (store.health === 'ssl_failure') return 'SSL';
  if (store.health === 'redirect_other_domain') return 'Redirect';
  return store.health;
}
