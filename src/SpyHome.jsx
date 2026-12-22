// R107: Spy home — competitor landscape as one dense, sortable table (built for
// up to 500 stores): search, category / country / attention filters, totals,
// paged rendering. Rows link to the store feed; ⋯ edits the store.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import { AddStoreSheet, CrawlState, EditStoreSheet, retryCrawl } from './SpyStoreSheets.jsx';
import { BUSY, CATEGORIES, ago, countryName, flagEmoji } from './spyMeta.js';
import { Flag } from './brand.jsx';

const FILTER_KEY = 'spy.home.filters';
const PAGE = 120;
const SORTS = {
  name: { label: 'Store', dir: 1, get: (s) => String(s.name || s.domain).toLowerCase() },
  category: { label: 'Category', dir: 1, get: (s) => s.category || '' },
  products: { label: 'Products', dir: -1, get: (s) => Number(s.product_count) || 0 },
  new: { label: 'New 7d', dir: -1, get: (s) => Number(s.new_count) || 0 },
  rating: { label: 'Reviews', dir: -1, get: (s) => Number(s.trustpilot_reviews) || -1 },
  crawled: { label: 'Crawled', dir: -1, get: (s) => s.last_ok_at || '' },
};

function savedFilters() {
  try { return JSON.parse(sessionStorage.getItem(FILTER_KEY) || '{}'); } catch { return {}; }
}

function compact(n) {
  const v = Number(n) || 0;
  if (v >= 10000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}

export function SpyHome() {
  const saved = savedFilters();
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState(saved.q || '');
  const [category, setCategory] = useState(saved.category || '');
  const [country, setCountry] = useState(saved.country || '');
  const [attention, setAttention] = useState(Boolean(saved.attention));
  const [sort, setSort] = useState(saved.sort && SORTS[saved.sort] ? saved.sort : 'new');
  const [flip, setFlip] = useState(Boolean(saved.flip));
  const [limit, setLimit] = useState(PAGE);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(null);

  const load = useCallback(async () => {
    setData(await api('/api/spy/home'));
  }, []);

  useEffect(() => { load().catch((err) => setError(err.message)); }, [load]);

  useEffect(() => {
    try { sessionStorage.setItem(FILTER_KEY, JSON.stringify({ q, category, country, attention, sort, flip })); } catch { /* private mode */ }
  }, [q, category, country, attention, sort, flip]);

  useEffect(() => { setLimit(PAGE); }, [q, category, country, attention, sort, flip]);

  // Poll only stores that are queued or crawling (max 20 per tick); stop when none are.
  const busyIds = (data?.stores || []).filter((store) => BUSY.has(store.crawl_state)).map((store) => store.id).slice(0, 20).join(',');
  useEffect(() => {
    if (!busyIds) return undefined;
    const timer = setInterval(async () => {
      const ids = busyIds.split(',');
      const fresh = await Promise.all(ids.map((id) => api(`/api/spy/stores/${id}`).then((res) => res.store).catch(() => null)));
      setData((current) => current && ({
        ...current,
        stores: current.stores.map((store) => fresh.find((item) => item && item.id === store.id) || store),
      }));
    }, 3000);
    return () => clearInterval(timer);
  }, [busyIds]);

  const all = useMemo(() => (data?.stores || []).filter((store) => store.cohort !== 'own'), [data]);
  const countries = useMemo(() => [...new Set(all.flatMap((store) => store.countries || []))].sort(), [all]);
  const bad = (store) => store.crawl_state === 'failed' || store.crawl_state === 'never' || store.enabled === 0;
  const totals = useMemo(() => ({
    products: all.reduce((n, s) => n + (Number(s.product_count) || 0), 0),
    fresh: all.reduce((n, s) => n + (Number(s.new_count) || 0), 0),
    attention: all.filter(bad).length,
    byCategory: Object.fromEntries(CATEGORIES.map((name) => [name, all.filter((s) => s.category === name).length])),
  }), [all]);

  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const spec = SORTS[sort];
    const dir = spec.dir * (flip ? -1 : 1);
    return all
      .filter((store) => (!needle || `${store.name} ${store.domain}`.toLowerCase().includes(needle))
        && (!category || store.category === category)
        && (!country || (store.countries || []).includes(country))
        && (!attention || bad(store)))
      .sort((a, b) => {
        const x = spec.get(a);
        const y = spec.get(b);
        return (x < y ? -1 : x > y ? 1 : 0) * dir || String(a.name).localeCompare(String(b.name));
      });
  }, [all, q, category, country, attention, sort, flip]);

  function sortBy(key) {
    if (key === sort) setFlip((f) => !f);
    else { setSort(key); setFlip(false); }
  }

  function patchStore(next) {
    if (!next) return;
    setData((current) => current && ({ ...current, stores: current.stores.map((store) => (store.id === next.id ? { ...store, ...next } : store)) }));
  }

  async function retry(store) {
    patchStore({ id: store.id, crawl_state: 'queued' });
    try { await retryCrawl(store.id); } catch (err) { setError(err.message); load().catch(() => {}); }
  }

  const filtered = Boolean(q || category || country || attention);

  return (
    <div className="spyh">
      <header className="spyh-head">
        <h1>Spy</h1>
        <p className="spyh-stats">
          {data ? (
            <>
              <span><b>{all.length}</b> stores</span>
              <span><b>{compact(totals.products)}</b> products</span>
              <span className="new"><b>+{compact(totals.fresh)}</b> new 7d</span>
              {data.updated_at ? <span>updated {ago(data.updated_at)}</span> : null}
            </>
          ) : ' '}
        </p>
        <span className="spyh-grow" />
        <a className="spyh-btn" href="#spy/new">New this week</a>
        <button type="button" className="spyh-btn primary" onClick={() => setAdding(true)}>+ Add store</button>
      </header>

      {all.length ? (
        <div className="spyh-tools" role="toolbar" aria-label="Filter stores">
          <input className="spyh-search" type="search" placeholder={`Search ${all.length} stores`} aria-label="Search stores" value={q} onChange={(event) => setQ(event.target.value)} />
          <div className="spyh-seg" role="group" aria-label="Category">
            <button type="button" className={!category ? 'on' : ''} aria-pressed={!category} onClick={() => setCategory('')}>All</button>
            {CATEGORIES.filter((name) => totals.byCategory[name]).map((name) => (
              <button key={name} type="button" className={category === name ? 'on' : ''} aria-pressed={category === name} onClick={() => setCategory(category === name ? '' : name)}>
                {name}<small>{totals.byCategory[name]}</small>
              </button>
            ))}
          </div>
          {countries.length > 1 ? (
            <select className="spyh-select" aria-label="Country" value={country} onChange={(event) => setCountry(event.target.value)}>
              <option value="">All countries</option>
              {countries.map((code) => <option key={code} value={code}>{flagEmoji(code)} {countryName(code)}</option>)}
            </select>
          ) : null}
          {totals.attention ? (
            <button type="button" className={`spyh-btn warn${attention ? ' on' : ''}`} aria-pressed={attention} onClick={() => setAttention((v) => !v)}>
              {totals.attention} need attention
            </button>
          ) : null}
          {filtered ? <span className="spyh-count">{visible.length} shown · <button type="button" className="spyh-clear" onClick={() => { setQ(''); setCategory(''); setCountry(''); setAttention(false); }}>Clear</button></span> : null}
        </div>
      ) : null}

      {error ? <p className="spy2-error" role="alert">{error}</p> : null}
      {!data && !error ? <p className="spy2-empty">Loading…</p> : null}
      {data && !all.length ? (
        <div className="spyx-empty">
          <p>No competitor stores yet.</p>
          <button type="button" className="spyh-btn primary" onClick={() => setAdding(true)}>+ Add store</button>
        </div>
      ) : null}
      {data && all.length && !visible.length ? <p className="spy2-empty">No stores match.</p> : null}

      {visible.length ? (
        <div className="spyh-table" role="table" aria-label="Competitor stores">
          <div className="spyh-row spyh-th" role="row">
            {Object.entries(SORTS).map(([key, spec]) => (
              <button key={key} type="button" role="columnheader" className={`c-${key}${sort === key ? ' on' : ''}`} aria-sort={sort === key ? ((spec.dir * (flip ? -1 : 1)) > 0 ? 'ascending' : 'descending') : 'none'} onClick={() => sortBy(key)}>
                {spec.label}{sort === key ? <i aria-hidden="true">{(spec.dir * (flip ? -1 : 1)) > 0 ? '↑' : '↓'}</i> : null}
              </button>
            ))}
            <span className="c-more" />
          </div>
          {visible.slice(0, limit).map((store) => (
            <StoreRow key={store.id} store={store} onEdit={() => setEditing(store)} onRetry={() => retry(store)} />
          ))}
        </div>
      ) : null}
      {visible.length > limit ? (
        <div className="spy2-more"><button type="button" onClick={() => setLimit((n) => n + PAGE)}>Show {Math.min(PAGE, visible.length - limit)} more · {visible.length - limit} left</button></div>
      ) : null}

      <AddStoreSheet open={adding} onClose={() => { setAdding(false); load().catch(() => {}); }} onAdded={() => load().catch(() => {})} />
      <EditStoreSheet
        store={editing}
        onClose={() => setEditing(null)}
        onSaved={patchStore}
        onRemoved={(id) => setData((current) => current && ({ ...current, stores: current.stores.filter((store) => store.id !== id) }))}
      />
    </div>
  );
}

function StoreRow({ store, onEdit, onRetry }) {
  const [broken, setBroken] = useState(false);
  const state = store.crawl_state;
  const off = store.enabled === 0;
  return (
    <div className={`spyh-row${off ? ' off' : ''}`} role="row">
      <a className="c-name" href={`#spy/store/${store.id}`} role="cell">
        {store.thumb && !broken
          ? <img className="spyh-thumb" src={store.thumb} alt="" width="28" height="28" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
          : <span className="spyh-thumb empty" aria-hidden="true" />}
        <span className="spyh-name">
          <strong>{store.name || store.domain}</strong>
          <small>{String(store.domain || '').replace(/^www\./, '')}{(store.countries || []).map((code) => <Flag key={code} code={code} title={countryName(code)} size={11} className="spyx-flag" />)}</small>
        </span>
      </a>
      <span className="c-category" role="cell">{store.category || '—'}</span>
      <span className="c-products num" role="cell">{store.product_count ? Number(store.product_count).toLocaleString() : '—'}</span>
      <span className={`c-new num${store.new_count > 0 ? ' pos' : ''}`} role="cell">{store.new_count > 0 ? `+${store.new_count}` : '·'}</span>
      <span className="c-rating num" role="cell" title={store.trustpilot_score != null ? `Trustpilot ${store.trustpilot_score}` : ''}>
        {store.trustpilot_reviews != null ? `${store.trustpilot_score != null ? `★${store.trustpilot_score} ` : ''}${compact(store.trustpilot_reviews)}` : '·'}
      </span>
      <span className="c-crawled" role="cell">
        {state !== 'ok' ? <CrawlState store={store} onRetry={state === 'failed' || state === 'never' ? onRetry : null} /> : (store.last_ok_at ? ago(store.last_ok_at) : '—')}
      </span>
      <button type="button" className="c-more spyx-more" aria-label={`Edit ${store.name || store.domain}`} onClick={onEdit}>
        <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true"><circle cx="4.5" cy="10" r="1.5" fill="currentColor" /><circle cx="10" cy="10" r="1.5" fill="currentColor" /><circle cx="15.5" cy="10" r="1.5" fill="currentColor" /></svg>
      </button>
    </div>
  );
}
