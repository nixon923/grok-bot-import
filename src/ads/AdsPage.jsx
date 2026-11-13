import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Seg, Sheet } from '../Sheet.jsx';
import { AdsCards } from './AdsCards.jsx';
import { AdsTable } from './AdsTable.jsx';
import { FilterSheet, hasActiveFilters } from './FilterSheet.jsx';
import { fmtMoney, fmtRange, fmtRoas, roasTone, timeAgo } from './format.js';

const PAGE = 100;

export function AdsPage() {
  const [info, setInfo] = useState(null);
  const [store, setStore] = useState('adler-house');
  const [data, setData] = useState(null);
  const [rows, setRows] = useState([]);
  const [error, setError] = useState('');
  const [sort, setSort] = useState('spend');
  const [dir, setDir] = useState('desc');
  const [range, setRange] = useState({ from: '', to: '' });
  const [rangeOpen, setRangeOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filters, setFilters] = useState(null); // §7 model, or null when nothing is applied
  const [chipId, setChipId] = useState(''); // '' = All, builtin id, or saved numeric id as string
  const [chips, setChips] = useState([]);
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState(new Set());
  const [selecting, setSelecting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState('');
  const seq = useRef(0);

  useEffect(() => {
    let stop = false;
    api('/api/ads/accounts')
      .then((body) => {
        if (stop) return;
        setInfo(body);
        const configured = body.accounts?.filter((row) => row.enabled && row.customer_id) || [];
        if (configured.length && !configured.some((row) => row.store_slug === 'adler-house')) {
          setStore(configured[0].store_slug);
        }
      })
      .catch((err) => { if (!stop) setError(err.message || 'Could not load ads accounts.'); });
    return () => { stop = true; };
  }, []);

  // Debounce the search box into the query param.
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);

  const loadChips = useCallback(() => {
    const params = new URLSearchParams({ store });
    if (range.from) params.set('from', range.from);
    if (range.to) params.set('to', range.to);
    return api(`/api/ads/filters?${params}`).then((body) => setChips(body.filters || [])).catch(() => {});
  }, [store, range.from, range.to]);

  useEffect(() => { loadChips(); }, [loadChips]);

  const load = useCallback((offset = 0) => {
    const id = ++seq.current;
    const params = new URLSearchParams({ store, sort, dir, offset: String(offset), limit: String(PAGE) });
    if (range.from) params.set('from', range.from);
    if (range.to) params.set('to', range.to);
    if (q) params.set('q', q);
    if (filters) params.set('filters', JSON.stringify(filters));
    return api(`/api/ads/products?${params}`).then((body) => {
      if (id !== seq.current) return;
      setData(body);
      setRows((old) => (offset ? [...old, ...body.rows] : body.rows));
      setError('');
    }).catch((err) => { if (id === seq.current) setError(err.message || 'Could not load products.'); });
  }, [store, sort, dir, range.from, range.to, q, filters]);

  useEffect(() => { load(0); }, [load]);

  function onSort(key) {
    if (sort === key) setDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    else { setSort(key); setDir(key === 'title' || key === 'status' ? 'asc' : 'desc'); }
  }

  function onPick(id) {
    setPicked((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function onPickAll(visible) {
    setPicked((old) => {
      const every = visible.every((row) => old.has(row.product_id));
      const next = new Set(old);
      for (const row of visible) { if (every) next.delete(row.product_id); else next.add(row.product_id); }
      return next;
    });
  }

  async function syncNow() {
    setMenuOpen(false);
    setSyncing(true);
    setToast('Syncing…');
    try {
      await api(`/api/ads/sync/${store}`, { method: 'POST', body: {} });
      for (let i = 0; i < 240; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const poll = await api(`/api/ads/sync/${store}`);
        if (!poll.running) {
          const last = poll.runs?.[0];
          setToast(last?.status === 'ok' ? 'Synced' : (last?.detail || 'Sync failed'));
          break;
        }
      }
      await load(0);
      await loadChips();
      const accounts = await api('/api/ads/accounts');
      setInfo(accounts);
    } catch (err) {
      setToast(err.message || 'Sync failed');
    } finally {
      setSyncing(false);
      setTimeout(() => setToast(''), 3500);
    }
  }

  function onChip(id) {
    setChipId(id);
    setPicked(new Set());
    if (!id) { setFilters(null); return; }
    const chip = chips.find((row) => String(row.id) === id);
    if (!chip) { setFilters(null); return; }
    setFilters(chip.filters || {});
    if (chip.builtin) { setSort(chip.sort || 'spend'); setDir(chip.dir || 'desc'); }
  }

  function onApplyFilters(model) {
    setFiltersOpen(false);
    setChipId('');
    setFilters(hasActiveFilters(model) ? model : null);
  }

  const accounts = info?.accounts?.filter((row) => row.enabled && row.customer_id) || [];
  const account = accounts.find((row) => row.store_slug === store) || accounts[0] || null;
  const configured = Boolean(account);
  const synced = Boolean(account?.last_synced_at);
  const currencies = data?.currencies || { ads: '', store: '' };
  const totals = data?.totals;
  const hasData = Boolean(data && data.total > 0);

  return (
    <div className="ads">
      <header className="spy2-head">
        <div className="spy2-title">
          <h1>Performance</h1>
          <p>
            {hasData ? `${Number(data.total).toLocaleString()} products` : ' '}
            {hasData && account?.last_synced_at ? <span> · synced {timeAgo(account.last_synced_at)}</span> : null}
          </p>
        </div>
        {hasData ? (
          <button type="button" className="spy2-text" onClick={() => setRangeOpen(true)}>
            {fmtRange(data?.range?.from, data?.range?.to)}
          </button>
        ) : null}
        {hasData ? (
          <button
            type="button"
            className="spy2-text ads-select-btn"
            onClick={() => { setSelecting((on) => { if (on) setPicked(new Set()); return !on; }); }}
          >{selecting ? 'Done' : 'Select'}</button>
        ) : null}
        {hasData || hasActiveFilters(filters) || q ? (
          <button type="button" className={`spy2-icon ${hasActiveFilters(filters) ? 'dot' : ''}`} aria-label="Filters" onClick={() => setFiltersOpen(true)}>
            <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true"><path d="M3 5h14M6 10h8M8.5 15h3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" fill="none" /></svg>
          </button>
        ) : null}
        <button type="button" className="spy2-icon" aria-label="More" onClick={() => setMenuOpen(true)}>
          <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true"><circle cx="4.5" cy="10" r="1.4" fill="currentColor" /><circle cx="10" cy="10" r="1.4" fill="currentColor" /><circle cx="15.5" cy="10" r="1.4" fill="currentColor" /></svg>
        </button>
      </header>

      {accounts.length > 1 ? (
        <Seg
          label="Store"
          value={store}
          options={accounts.map((row) => [row.store_slug, row.store_slug === 'adler-house' ? 'Adler House' : row.store_slug === 'adler-bay' ? 'Adler Bay' : row.store_slug])}
          onChange={(next) => { setStore(next); setPicked(new Set()); }}
        />
      ) : null}

      {error ? <p className="spy2-error" role="alert">{error}</p> : null}
      {info === null && !error ? <p className="spy2-empty">Loading…</p> : null}
      {info && !configured ? <p className="spy2-empty">Connect Google Ads in Ads settings</p> : null}
      {info && configured && !synced && !hasData ? (
        <div className="ads-empty-sync">
          <p className="spy2-empty">No data yet</p>
          <button type="button" className="spy2-primary" disabled={syncing} onClick={syncNow}>{syncing ? 'Syncing…' : 'Sync now'}</button>
        </div>
      ) : null}

      {hasData && totals ? (
        <div className="ads-hud">
          <p className="count">{Number(totals.products).toLocaleString()}<span>products</span></p>
          <div className="ads-hud-stats">
            <span>Spend <b>{fmtMoney(totals.cost_ads, currencies.ads)}</b> <i>({fmtMoney(totals.cost_store, currencies.store)})</i></span>
            <span>CV <b>{fmtMoney(totals.cv_store, currencies.store)}</b></span>
            <span>ROAS <b className={`ads-roas ${roasTone(totals.roas, data.thresholds)}`}>{fmtRoas(totals.roas)}</b></span>
            {totals.unmapped_cost_ads > 0 ? <span>Unmapped <b>{fmtMoney(totals.unmapped_cost_ads, currencies.ads)}</b></span> : null}
            <span className="ads-legend">Ads {currencies.ads} · Store {currencies.store}</span>
            {data.mock ? <span className="ads-sample">Sample data</span> : null}
          </div>
        </div>
      ) : null}

      {hasData ? (
        <div className="ads-presets">
          <Seg
            label="Preset"
            value={chipId}
            options={[['', 'All', data.total], ...chips.map((chip) => [String(chip.id), chip.name, chip.count])]}
            onChange={onChip}
          />
        </div>
      ) : null}

      {hasData ? (
        <input
          className="spy-search ads-search"
          type="search"
          placeholder="Search name, product ID or variant ID"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      ) : null}

      {hasData && rows.length === 0 ? (
        <p className="spy2-empty">Nothing matches · <button type="button" className="ads-clear" onClick={() => { setSearch(''); setChipId(''); setFilters(null); }}>Clear</button></p>
      ) : null}

      {hasData && rows.length > 0 ? (
        <AdsTable
          rows={rows}
          currencies={currencies}
          thresholds={data?.thresholds}
          sort={sort}
          dir={dir}
          onSort={onSort}
          picked={picked}
          onPick={onPick}
          onPickAll={onPickAll}
        />
      ) : null}

      {hasData && rows.length > 0 ? (
        <AdsCards
          rows={rows}
          currencies={currencies}
          thresholds={data?.thresholds}
          picked={picked}
          selecting={selecting}
          onPick={onPick}
          onStartSelect={(id) => { setSelecting(true); setPicked((old) => new Set(old).add(id)); }}
        />
      ) : null}

      {hasData && rows.length < data.matched ? (
        <div className="spy2-more"><button type="button" onClick={() => load(rows.length)}>Show more</button></div>
      ) : null}

      {picked.size || selecting ? (
        <div className="spy2-bar">
          <span>{picked.size} selected</span>
          <button type="button" className="ghost" onClick={() => setPicked(new Set(rows.map((row) => row.product_id)))}>All</button>
          <button type="button" className="ghost" onClick={() => { setPicked(new Set()); setSelecting(false); }}>Clear</button>
        </div>
      ) : null}

      <Sheet open={rangeOpen} onClose={() => setRangeOpen(false)} title="Date range">
        <RangeForm
          key={`${data?.range?.from}-${data?.range?.to}`}
          range={data?.range}
          bounds={data?.bounds}
          onApply={(next) => { setRange(next); setRangeOpen(false); }}
        />
      </Sheet>

      <Sheet open={filtersOpen} onClose={() => setFiltersOpen(false)} title="Filters">
        <FilterSheet
          key={`${chipId}-${filtersOpen}`}
          store={store}
          range={data?.range}
          q={q}
          filters={filters}
          facets={data?.facets}
          saved={chips.filter((chip) => !chip.builtin)}
          onApply={onApplyFilters}
          onSaved={() => loadChips()}
        />
      </Sheet>

      <Sheet open={menuOpen} onClose={() => setMenuOpen(false)} title="Performance">
        <div className="ads-menu">
          <button type="button" disabled={!configured || syncing} onClick={syncNow}>{syncing ? 'Syncing…' : 'Sync now'}</button>
        </div>
      </Sheet>

      {toast ? <div className="spy2-toast">{toast}</div> : null}
    </div>
  );
}

function RangeForm({ range, bounds, onApply }) {
  const [from, setFrom] = useState(range?.from || '');
  const [to, setTo] = useState(range?.to || '');
  return (
    <div className="ads-range">
      <label className="sheet2-label">From
        <input type="date" value={from} min={bounds?.min || undefined} max={to || bounds?.max || undefined} onChange={(event) => setFrom(event.target.value)} />
      </label>
      <label className="sheet2-label">To
        <input type="date" value={to} min={from || bounds?.min || undefined} max={bounds?.max || undefined} onChange={(event) => setTo(event.target.value)} />
      </label>
      <div className="sheet2-actions">
        <button type="button" className="spy2-primary" disabled={!from || !to || from > to} onClick={() => onApply({ from, to })}>Apply</button>
      </div>
      {bounds?.min ? <p className="sheet2-note">Data from {bounds.min} to {bounds.max}</p> : null}
    </div>
  );
}
