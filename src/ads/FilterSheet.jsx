import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Seg } from '../Sheet.jsx';

export const EMPTY_FILTERS = {
  status: 'all',
  excluded: 'any',
  window: 'range',
  roas: {},
  spend: {},
  clicks: {},
  cpc: {},
  price: {},
  published: {},
  product_type: [],
  money: 'store',
};

export function hasActiveFilters(f) {
  if (!f) return false;
  return f.status !== 'all' || f.excluded !== 'any' || f.window !== 'range'
    || hasBound(f.roas) || hasBound(f.spend) || hasBound(f.clicks) || hasBound(f.cpc) || hasBound(f.price)
    || Boolean(f.published?.from || f.published?.to)
    || (f.product_type?.length || 0) > 0;
}

function hasBound(pair) {
  return pair != null && ((pair.min != null && pair.min !== '') || (pair.max != null && pair.max !== ''));
}

function cleanPair(pair) {
  const out = {};
  if (pair.min !== '' && pair.min != null) out.min = Number(pair.min);
  if (pair.max !== '' && pair.max != null) out.max = Number(pair.max);
  return out;
}

// The filter sheet body: §9.4.8. Draft state lives here; Apply hands the model back.
export function FilterSheet({ store, range, q, filters, facets, saved, onApply, onSaved }) {
  const [draft, setDraft] = useState({ ...EMPTY_FILTERS, ...(filters || {}) });
  const [count, setCount] = useState(null);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const timer = useRef(0);

  function model() {
    return {
      ...draft,
      roas: cleanPair(draft.roas),
      spend: cleanPair(draft.spend),
      clicks: cleanPair(draft.clicks),
      cpc: cleanPair(draft.cpc),
      price: cleanPair(draft.price),
      published: {
        ...(draft.published.from ? { from: draft.published.from } : {}),
        ...(draft.published.to ? { to: draft.published.to } : {}),
      },
    };
  }

  // Live "Show N" count, debounced.
  useEffect(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const params = new URLSearchParams({ store, limit: '1', filters: JSON.stringify(model()) });
      if (q) params.set('q', q);
      if (range?.from) params.set('from', range.from);
      if (range?.to) params.set('to', range.to);
      api(`/api/ads/products?${params}`).then((body) => setCount(body.matched)).catch(() => {});
    }, 250);
    return () => clearTimeout(timer.current);
  }, [draft]); // eslint-disable-line react-hooks/exhaustive-deps

  function pair(key, label, step = '1') {
    const value = draft[key];
    return (
      <div className="ads-filter-pair" key={key}>
        <span>{label}</span>
        <input type="number" inputMode="decimal" step={step} placeholder="min" value={value.min ?? ''}
          onChange={(event) => setDraft({ ...draft, [key]: { ...value, min: event.target.value } })} />
        <input type="number" inputMode="decimal" step={step} placeholder={key === 'roas' ? '< max' : 'max'} value={value.max ?? ''}
          onChange={(event) => setDraft({ ...draft, [key]: { ...value, max: event.target.value } })} />
      </div>
    );
  }

  async function saveFilter() {
    const trimmed = name.trim();
    if (!trimmed) return;
    const body = await api('/api/ads/filters', { method: 'POST', body: { store, name: trimmed, filters: model() } });
    setNaming(false);
    setName('');
    onSaved?.(body.filter);
  }

  return (
    <div className="ads-filter-sheet">
      <Seg label="Status" value={draft.status} onChange={(status) => setDraft({ ...draft, status })}
        options={[['all', 'All'], ['ACTIVE', 'Active'], ['DRAFT', 'Draft'], ['ARCHIVED', 'Archived'], ['UNLISTED', 'Unlisted']]} />
      <Seg label="Excluded" value={draft.excluded} onChange={(excluded) => setDraft({ ...draft, excluded })}
        options={[['any', 'Any'], ['no', 'In ads'], ['yes', 'Excluded']]} />
      <Seg label="Window" value={draft.window} onChange={(window_) => setDraft({ ...draft, window: window_ })}
        options={[['range', 'Range'], ['d7', '7D'], ['d14', '14D'], ['d30', '30D']]} />

      <div className="ads-filter-grid">
        {pair('roas', 'ROAS', '0.1')}
        {pair('spend', 'Spend (USD)')}
        {pair('clicks', 'Clicks')}
        {pair('cpc', 'CPC', '0.1')}
        {pair('price', 'Price')}
        <div className="ads-filter-pair">
          <span>Published</span>
          <input type="date" value={draft.published.from || ''}
            onChange={(event) => setDraft({ ...draft, published: { ...draft.published, from: event.target.value } })} />
          <input type="date" value={draft.published.to || ''}
            onChange={(event) => setDraft({ ...draft, published: { ...draft.published, to: event.target.value } })} />
        </div>
      </div>

      {facets?.product_type?.length ? (
        <div className="ads-type-chips" role="group" aria-label="Product type">
          {facets.product_type.map((type) => {
            const on = draft.product_type.includes(type);
            return (
              <button key={type} type="button" className={on ? 'on' : ''}
                onClick={() => setDraft({
                  ...draft,
                  product_type: on ? draft.product_type.filter((t) => t !== type) : [...draft.product_type, type],
                })}>{type}</button>
            );
          })}
        </div>
      ) : null}

      <Seg label="Money" value={draft.money} onChange={(money) => setDraft({ ...draft, money })}
        options={[['store', 'Store $'], ['ads', 'Ads $']]} />

      {saved?.length ? (
        <div className="ads-saved">
          {saved.map((row) => <SavedRow key={row.id} row={row} onSaved={onSaved} />)}
        </div>
      ) : null}

      {naming ? (
        <div className="ads-save-row">
          <input className="spy-search" placeholder="Filter name" value={name} autoFocus
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter') saveFilter(); }} />
          <button type="button" onClick={saveFilter} disabled={!name.trim()}>Save</button>
        </div>
      ) : null}

      <div className="sheet2-actions">
        <button type="button" className="ghost" onClick={() => setDraft({ ...EMPTY_FILTERS })}>Clear</button>
        <button type="button" className="ghost" onClick={() => setNaming((v) => !v)}>Save filter</button>
        <button type="button" className="spy2-primary" onClick={() => onApply(model())}>
          Show {count == null ? '…' : Number(count).toLocaleString()}
        </button>
      </div>
    </div>
  );
}

// One saved filter: rename inline, or delete.
function SavedRow({ row, onSaved }) {
  const [name, setName] = useState(row.name);
  async function rename() {
    const trimmed = name.trim();
    if (!trimmed || trimmed === row.name) { setName(row.name); return; }
    await api(`/api/ads/filters/${row.id}`, { method: 'PATCH', body: { name: trimmed } }).catch(() => setName(row.name));
    onSaved?.();
  }
  async function remove() {
    await api(`/api/ads/filters/${row.id}`, { method: 'DELETE' });
    onSaved?.();
  }
  return (
    <div className="ads-saved-row">
      <input value={name} aria-label={`Rename ${row.name}`} onChange={(event) => setName(event.target.value)}
        onBlur={rename} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }} />
      <button type="button" aria-label={`Delete ${row.name}`} onClick={remove}>✕</button>
    </div>
  );
}
