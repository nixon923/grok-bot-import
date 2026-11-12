import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { AiPicks } from './AiPicks.jsx';
import { Density, Pop, useDensity } from './Pop.jsx';
import { Banner } from './ui.jsx';
import { SpyHome } from './SpyHome.jsx';
import { SpyStore } from './SpyStore.jsx';

const STORE_TABS = [
  ['all', 'Entire Feed'],
  ['bestsellers', 'Top 200'],
  ['recent', 'Recent 200'],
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

export function SpyPage({ route = [] }) {
  if (route[1] === 'store' || route[1] === 'new') return <SpyStore key={route.join('/')} storeId={route[1] === 'store' ? route[2] : ''} weekOnly={route[1] === 'new'} />;
  if (route[1] === 'manage') return <SpyManage route={['spy', 'store']} />;
  return <SpyHome route={route} />;
}

// Old all-filters feed, kept as "Manage stores" (CSV add, refresh, health).
function SpyManage({ route = [] }) {
  const home = route[1] !== 'store' && route[1] !== 'new';
  const storePage = route[1] === 'store';
  const tabs = storePage ? STORE_TABS : [['recent', 'New this week']];
  const [tab, setTab] = useState(route[1] === 'new' || !storePage ? 'recent' : 'all');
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
  const [showStores, setShowStores] = useState(true);
  const [density, setDensity] = useDensity();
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
    if (route[1] === 'new') params.set('week', '1');
    const data = await api(`/api/spy/feed?${params}`);
    setFeed(data);
  }

  useEffect(() => {
    if (route[1] === 'store' && route[2]) {
      setPage(1);
      setStore(route[2]);
      setTab('all');
    }
  }, [route]);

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
      if (document.querySelector('[role="dialog"], .pop.open')) return;
      if (event.metaKey || event.ctrlKey || event.altKey || showStores || tab === 'picks') return;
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

  const facets = feed?.facets || { season: {}, department: {} };
  const shopName = shops.find((item) => item.slug === shop)?.name || 'Shop';

  async function sendProduct(product) {
    setBusy(`send-${product.id}`);
    setError('');
    try {
      const data = await api('/api/intake', { method: 'POST', body: { url: product.product_url, source: 'ui', store_slug: shop } });
      setNotice(data.jobs?.[0]?.deduped ? 'Already in the queue.' : 'Sent.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }


  return (
    <div className="hub-page">
      <div className="command">
        {tab !== 'picks' ? (
        <div className="hud">
          <p className="count">
            {feed ? feed.total.toLocaleString() : '—'}
            <span>in the feed</span>
          </p>
          <p className="count-sub">{feed ? `${feed.filtered.toLocaleString()} match` : ''}</p>
          <span className="keys" aria-hidden="true"><kbd>A</kbd> add · <kbd>S</kbd> skip</span>
          <Pop
            label="Into"
            ariaLabel="Target shop"
            value={shop}
            options={shops.map((item) => ({ value: item.slug, label: item.name }))}
            onChange={setShop}
          />
          <Density value={density} onChange={setDensity} />
        </div>
        ) : null}
        <div className="seg" role="tablist" aria-label="Feed">
          {tabs.map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => { setPage(1); setTab(id); }}>
              {label}{id === 'all' && feed?.total != null ? ` (${feed.total})` : ''}
            </button>
          ))}
        </div>
        {tab !== 'picks' ? <div className="chips">
          <div role="group" aria-label="Season">
            {SEASONS.map(([id, label]) => (
              <button key={id} type="button" className={season === id ? 'on' : ''} aria-pressed={season === id} onClick={() => chip(season, id, setSeason)}>
                {label}
                <small>{facets.season?.[id] ?? 0}</small>
              </button>
            ))}
          </div>
          <span className="chip-rule" aria-hidden="true" />
          <div role="group" aria-label="Department">
            {DEPARTMENTS.map(([id, label]) => (
              <button key={id} type="button" className={department === id ? 'on' : ''} aria-pressed={department === id} onClick={() => chip(department, id, setDepartment)}>
                {label}
                <small>{facets.department?.[id] ?? 0}</small>
              </button>
            ))}
          </div>
          <Pop
            label="All stores"
            ariaLabel="Store"
            value={store}
            options={[{ value: '', label: 'All stores' }, ...stores.filter((item) => item.cohort !== 'own').map((item) => ({ value: String(item.id), label: item.name || item.domain }))]}
            onChange={(next) => { setPage(1); setStore(next); }}
          />
        </div> : null}
        <p className="sr" aria-live="polite">{tab !== 'picks' && focused ? `${focused.title}. A adds to ${shopName}. S skips.` : ''}</p>
      </div>
      {tab === 'picks' ? <AiPicks /> : (
      <>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      {feed === null ? <p className="muted">Loading…</p> : null}
      {feed && !products.length ? <p className="empty">Nothing in this view.</p> : null}
      <div className="dense" data-density={density}>
        {products.map((product, index) => (
          <article
            key={product.id}
            className={`pcard ${index === focus ? 'on' : ''}`}
            ref={(node) => { cards.current[index] = node; }}
            onFocus={() => setFocus(index)}
            tabIndex={0}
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
            <span className="meta">
              <a className="title-link" href={product.product_url} target="_blank" rel="noreferrer">{product.title}</a>
              <span>{product.store_name}</span>
            </span>
            <span className="card-actions">
              <button className="icon-act" type="button" aria-label="Send" disabled={busy === `send-${product.id}`} onClick={() => sendProduct(product)}>♥</button>
              <button className="icon-act" type="button" aria-label="AliPrice" title="AliPrice is not connected">◎</button>
              <button className="icon-act" type="button" aria-label="Skip" onClick={() => act(product, 'skip')}>Skip</button>
            </span>
          </article>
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
          {stores.filter((item) => item.cohort !== 'own').map((item) => (
            <li key={item.id}>
              <span>{item.name || item.domain}</span>
              <span className={item.health === 'ok' ? 'good' : item.health ? 'warn' : 'muted'}>{healthLabel(item)}</span>
              <button className="btn ghost" type="button" disabled={busy === `refresh-${item.id}`} onClick={() => refresh(item.id)}>Refresh</button>
            </li>
          ))}
        </ul>
      </details>
      </>
      )}
    </div>
  );
}

function Spark() {
  return (
    <svg className="spark-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path fill="currentColor" d="M8 1.2l1.1 3.6L12.8 6 9.1 7.2 8 10.8 6.9 7.2 3.2 6l3.7-1.2L8 1.2z" />
    </svg>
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
