// R96: Spy home — compact competitor list grouped by category, with flag and category filters.
import { useCallback, useEffect, useState } from 'react';
import { api } from './api.js';
import { AddStoreSheet, CrawlState, EditStoreSheet, retryCrawl } from './SpyStoreSheets.jsx';
import { BUSY, CATEGORIES, ago, countryName, flagEmoji } from './spyMeta.js';

const FILTER_KEY = 'spy.home.filters';

function savedFilters() {
  try { return JSON.parse(sessionStorage.getItem(FILTER_KEY) || '{}'); } catch { return {}; }
}

export function SpyHome() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [q, setQ] = useState(() => savedFilters().q || '');
  const [category, setCategory] = useState(() => savedFilters().category || '');
  const [country, setCountry] = useState(() => savedFilters().country || '');
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(null);

  const load = useCallback(async () => {
    setData(await api('/api/spy/home'));
  }, []);

  useEffect(() => { load().catch((err) => setError(err.message)); }, [load]);

  useEffect(() => {
    try { sessionStorage.setItem(FILTER_KEY, JSON.stringify({ q, category, country })); } catch { /* private mode */ }
  }, [q, category, country]);

  // Poll only stores that are queued or crawling; stop when none are.
  const busyIds = (data?.stores || []).filter((store) => BUSY.has(store.crawl_state)).map((store) => store.id).join(',');
  useEffect(() => {
    if (!busyIds) return undefined;
    const timer = setInterval(async () => {
      const ids = busyIds.split(',');
      const fresh = await Promise.all(ids.map((id) => api(`/api/spy/stores/${id}`).then((res) => res.store).catch(() => null)));
      setData((current) => current && ({
        ...current,
        stores: current.stores.map((store) => fresh.find((item) => item && item.id === store.id) || store),
      }));
    }, 2000);
    return () => clearInterval(timer);
  }, [busyIds]);

  const all = (data?.stores || []).filter((store) => store.cohort !== 'own');
  const needle = q.trim().toLowerCase();
  const countries = [...new Set(all.flatMap((store) => store.countries || []))].sort();
  const visible = all.filter((store) => (!needle || `${store.name} ${store.domain}`.toLowerCase().includes(needle))
    && (!category || store.category === category)
    && (!country || (store.countries || []).includes(country)));
  const groups = CATEGORIES.map((name) => ({ name, stores: visible.filter((store) => store.category === name) })).filter((group) => group.stores.length);

  function patchStore(next) {
    if (!next) return;
    setData((current) => current && ({ ...current, stores: current.stores.map((store) => (store.id === next.id ? { ...store, ...next } : store)) }));
  }

  async function retry(store) {
    patchStore({ id: store.id, crawl_state: 'queued' });
    try { await retryCrawl(store.id); } catch (err) { setError(err.message); load().catch(() => {}); }
  }

  return (
    <div className="spyx">
      <header className="spyx-head">
        <div className="spyx-title">
          <h1>Spy</h1>
          <p>{data ? `${all.length} ${all.length === 1 ? 'store' : 'stores'}${data.updated_at ? ` · updated ${ago(data.updated_at)}` : ''}` : ' '}</p>
        </div>
        <a className="spyx-link" href="#spy/new">New this week</a>
        <button type="button" className="spyx-add" onClick={() => setAdding(true)}>
          <span aria-hidden="true">+</span> Add store
        </button>
      </header>

      {all.length ? (
        <>
          <input className="spyx-search" type="search" placeholder="Search stores" aria-label="Search stores" value={q} onChange={(event) => setQ(event.target.value)} />
          <div className="spyx-filters" role="toolbar" aria-label="Filter stores">
            <button type="button" className={`spyx-chip ${!category ? 'on' : ''}`} aria-pressed={!category} onClick={() => setCategory('')}>All</button>
            {CATEGORIES.map((name) => (
              <button key={name} type="button" className={`spyx-chip ${category === name ? 'on' : ''}`} aria-pressed={category === name} onClick={() => setCategory(category === name ? '' : name)}>{name}</button>
            ))}
            {countries.length ? <span className="spyx-sep" aria-hidden="true" /> : null}
            {countries.map((code) => (
              <button key={code} type="button" className={`spyx-chip ${country === code ? 'on' : ''}`} aria-pressed={country === code} aria-label={countryName(code)} title={countryName(code)} onClick={() => setCountry(country === code ? '' : code)}>
                <span aria-hidden="true">{flagEmoji(code)}</span> {code}
              </button>
            ))}
          </div>
        </>
      ) : null}

      {error ? <p className="spy2-error" role="alert">{error}</p> : null}
      {!data && !error ? <p className="spy2-empty">Loading…</p> : null}
      {data && !all.length ? (
        <div className="spyx-empty">
          <p>No competitor stores yet.</p>
          <button type="button" className="spyx-add" onClick={() => setAdding(true)}><span aria-hidden="true">+</span> Add store</button>
        </div>
      ) : null}
      {data && all.length && !visible.length ? (
        <p className="spy2-empty">No stores match. <button type="button" className="spyx-clear" onClick={() => { setQ(''); setCategory(''); setCountry(''); }}>Clear</button></p>
      ) : null}

      {groups.map((group) => (
        <section key={group.name} className="spyx-group" aria-label={group.name}>
          <h2>{group.name}<small>{group.stores.length}</small></h2>
          <ul className="spyx-list">
            {group.stores.map((store) => (
              <StoreRow key={store.id} store={store} onEdit={() => setEditing(store)} onRetry={() => retry(store)} />
            ))}
          </ul>
        </section>
      ))}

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
  const showState = state !== 'ok';
  return (
    <li className="spyx-row">
      <a className="spyx-row-main" href={`#spy/store/${store.id}`}>
        {store.thumb && !broken
          ? <img className="spyx-thumb" src={store.thumb} alt="" width="44" height="44" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
          : <span className="spyx-thumb spyx-thumb-empty" aria-hidden="true" />}
        <span className="spyx-row-text">
          <strong>
            {store.name || store.domain}
            {(store.countries || []).map((code) => <span key={code} className="spyx-flag" title={countryName(code)} aria-label={countryName(code)}>{flagEmoji(code)}</span>)}
          </strong>
          <span className="spyx-meta">
            {store.product_count ? `${Number(store.product_count).toLocaleString()} products` : store.domain}
            {store.new_count > 0 ? <em> · +{store.new_count} new</em> : null}
            {store.trustpilot_reviews != null ? <span className="spyx-tp"> · ★ {store.trustpilot_score != null ? `${store.trustpilot_score} (${Number(store.trustpilot_reviews).toLocaleString()})` : Number(store.trustpilot_reviews).toLocaleString()}</span> : null}
          </span>
        </span>
        {showState ? <CrawlState store={store} onRetry={state === 'failed' || state === 'never' ? onRetry : null} /> : null}
      </a>
      <button type="button" className="spyx-more" aria-label={`Edit ${store.name || store.domain}`} onClick={onEdit}>
        <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><circle cx="4.5" cy="10" r="1.5" fill="currentColor" /><circle cx="10" cy="10" r="1.5" fill="currentColor" /><circle cx="15.5" cy="10" r="1.5" fill="currentColor" /></svg>
      </button>
    </li>
  );
}
