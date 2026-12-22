// R96: Add store / Edit store sheets, country picker and crawl state for Spy competitors.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';
import { Seg, Sheet } from './Sheet.jsx';
import { BUSY, CATEGORIES, COUNTRIES, countryName, parseCountries } from './spyMeta.js';
import { Flag } from './brand.jsx';

const CATEGORY_OPTIONS = CATEGORIES.map((name) => [name, name]);

// Polls one store's status every 2 s while it is queued or crawling, then stops.
export function useCrawlPoll(id, initial, onDone) {
  const [state, setState] = useState(initial || null);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => { setState(initial || null); }, [id, initial?.crawl_state]); // eslint-disable-line react-hooks/exhaustive-deps
  const busy = BUSY.has(state?.crawl_state);
  useEffect(() => {
    if (!id || !busy) return undefined;
    let stop = false;
    const timer = setInterval(async () => {
      try {
        const next = await api(`/api/spy/stores/${id}/status`);
        if (stop) return;
        setState(next);
        if (!BUSY.has(next.crawl_state)) done.current?.(next);
      } catch { /* keep polling quietly */ }
    }, 2000);
    return () => { stop = true; clearInterval(timer); };
  }, [id, busy]);
  return [state, setState];
}

export function CrawlState({ store, onRetry }) {
  const state = store?.crawl_state;
  if (state === 'queued' || state === 'crawling') {
    return <span className="spyx-state busy"><i className="spyx-spin" aria-hidden="true" />{state === 'queued' ? 'Queued…' : 'Crawling…'}</span>;
  }
  if (state === 'failed' || state === 'never') {
    return (
      <span className={`spyx-state ${state === 'failed' ? 'bad' : ''}`}>
        {state === 'failed' ? (store.crawl_reason || "Couldn't reach") : 'Not crawled'}
        {onRetry ? (
          <button type="button" className="spyx-retry" onClick={(event) => { event.preventDefault(); event.stopPropagation(); onRetry(); }}>Retry</button>
        ) : null}
      </span>
    );
  }
  return null;
}

export async function retryCrawl(id) {
  return api(`/api/spy/stores/${id}/crawl`, { method: 'POST', body: {} });
}

export function CountryPicker({ value, onChange, label = 'Country' }) {
  const selected = parseCountries(value);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const box = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    function away(event) { if (box.current && !box.current.contains(event.target)) setOpen(false); }
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [open]);
  const needle = q.trim().toLowerCase();
  const matches = useMemo(() => COUNTRIES.filter((item) => !selected.includes(item.code)
    && (!needle || item.code.toLowerCase() === needle || item.name.toLowerCase().includes(needle))), [needle, selected.join('/')]); // eslint-disable-line react-hooks/exhaustive-deps

  function set(list) { onChange(list.join('/')); }
  function add(code) { set([...selected, code]); setQ(''); }

  return (
    <div className="spyx-country" ref={box}>
      <div className="spyx-country-box" onClick={() => { setOpen(true); box.current?.querySelector('input')?.focus(); }}>
        {selected.map((code) => (
          <span key={code} className="spyx-country-chip">
            <Flag code={code} size={11} /> {code}
            <button type="button" aria-label={`Remove ${countryName(code)}`} onClick={(event) => { event.stopPropagation(); set(selected.filter((item) => item !== code)); }}>×</button>
          </span>
        ))}
        <input
          aria-label={label}
          placeholder={selected.length ? 'Add' : 'Search country'}
          value={q}
          onFocus={() => setOpen(true)}
          onChange={(event) => { setQ(event.target.value); setOpen(true); }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && matches[0]) { event.preventDefault(); add(matches[0].code); }
            if (event.key === 'Backspace' && !q && selected.length) set(selected.slice(0, -1));
            if (event.key === 'Escape') setOpen(false);
          }}
        />
      </div>
      {open && matches.length ? (
        <ul className="spyx-country-list" role="listbox" aria-label={label}>
          {matches.slice(0, 60).map((item) => (
            <li key={item.code}>
              <button type="button" role="option" aria-selected="false" onClick={() => add(item.code)}>
                <Flag code={item.code} size={11} title="" /> {item.name} <small>{item.code}</small>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function TrustpilotFields({ reviews, score, onReviews, onScore }) {
  return (
    <div className="spyx-pair">
      <label className="spyx-field">
        <span>Trustpilot reviews</span>
        <input inputMode="numeric" placeholder="Optional" value={reviews} onChange={(event) => onReviews(event.target.value.replace(/[^\d,]/g, ''))} />
      </label>
      <label className="spyx-field">
        <span>Score</span>
        <input inputMode="decimal" placeholder="0–5" value={score} onChange={(event) => onScore(event.target.value.replace(/[^\d.]/g, '').slice(0, 3))} />
      </label>
    </div>
  );
}

function urlLines(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

export function AddStoreSheet({ open, onClose, onAdded }) {
  const [text, setText] = useState('');
  const [preview, setPreview] = useState(null);
  const [country, setCountry] = useState('');
  const [countryTouched, setCountryTouched] = useState(false);
  const [category, setCategory] = useState('General');
  const [categoryTouched, setCategoryTouched] = useState(false);
  const [reviews, setReviews] = useState('');
  const [score, setScore] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [results, setResults] = useState(null);
  const lines = urlLines(text);
  const single = lines.length === 1;

  useEffect(() => {
    if (open) return;
    setText(''); setPreview(null); setCountry(''); setCountryTouched(false); setCategory('General'); setCategoryTouched(false);
    setReviews(''); setScore(''); setError(''); setResults(null); setBusy(false);
  }, [open]);

  // Preview the one pasted URL: name, Shopify check, already added, country hint.
  useEffect(() => {
    if (!open || !single) { setPreview(null); return undefined; }
    const url = lines[0];
    let stale = false;
    const timer = setTimeout(async () => {
      try {
        const next = await api('/api/spy/stores/preview', { method: 'POST', body: { url } });
        if (stale) return;
        setPreview(next);
        if (!countryTouched && next.suggested_country) setCountry(next.suggested_country);
      } catch (err) {
        if (!stale) setPreview({ error: err.message });
      }
    }, 450);
    return () => { stale = true; clearTimeout(timer); };
  }, [open, single, lines[0]]); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit(event) {
    event.preventDefault();
    if (!lines.length || busy) return;
    setBusy(true);
    setError('');
    try {
      const body = single
        ? {
          url: lines[0],
          name: preview?.name || undefined,
          country,
          category: categoryTouched ? category : undefined,
          trustpilot_reviews: reviews,
          trustpilot_score: score,
        }
        : { urls: lines };
      const data = await api('/api/spy/stores', { method: 'POST', body });
      setResults(data.results || []);
      onAdded?.(data.results || []);
    } catch (err) {
      setError(err.message || 'Could not add.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open={open} onClose={onClose} title="Add store" className="spyx-sheet">
      {results ? (
        <ul className="spyx-results">
          {results.map((row, index) => <ResultLine key={`${row.domain || row.input}-${index}`} row={row} onClose={onClose} />)}
        </ul>
      ) : (
        <form onSubmit={submit}>
          <label className="spyx-field">
            <span>Store URL</span>
            <textarea
              rows={lines.length > 1 ? Math.min(6, lines.length + 1) : 1}
              placeholder="example.com — one per line for several"
              value={text}
              autoFocus
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              onChange={(event) => setText(event.target.value)}
            />
          </label>
          {single && preview ? <PreviewLine preview={preview} onClose={onClose} /> : null}
          {lines.length > 1 ? <p className="spyx-hint">{lines.length} stores. Country and category are suggested after each crawl. Edit them later from the row menu.</p> : null}
          {lines.length <= 1 ? (
            <>
              <p className="sheet2-label">Country</p>
              <CountryPicker value={country} onChange={(next) => { setCountry(next); setCountryTouched(true); }} />
              <p className="sheet2-label">Category</p>
              <Seg label="Category" value={category} onChange={(next) => { setCategory(next); setCategoryTouched(true); }} options={CATEGORY_OPTIONS} />
              {!categoryTouched ? <p className="spyx-hint">Left on General, it is suggested from the products after the crawl.</p> : null}
              <TrustpilotFields reviews={reviews} score={score} onReviews={setReviews} onScore={setScore} />
            </>
          ) : null}
          {error ? <p className="spy2-error" role="alert">{error}</p> : null}
          <div className="sheet2-actions">
            <button type="submit" className="spy2-primary spyx-primary" disabled={!lines.length || busy || (single && preview?.exists)}>
              {busy ? 'Adding…' : lines.length > 1 ? `Add ${lines.length} stores` : 'Add'}
            </button>
          </div>
        </form>
      )}
    </Sheet>
  );
}

function PreviewLine({ preview, onClose }) {
  if (preview.error) return <p className="spyx-hint bad">{preview.error}</p>;
  if (preview.exists) {
    return <p className="spyx-hint">Already added · <a href={`#spy/store/${preview.store_id}`} onClick={onClose}>Open</a></p>;
  }
  if (!preview.reachable) return <p className="spyx-hint">{preview.domain} · Couldn't check it now. You can still add it.</p>;
  return (
    <p className={`spyx-hint ${preview.is_shopify ? '' : 'bad'}`}>
      {preview.name || preview.domain}
      {preview.is_shopify ? '' : ' · Not a Shopify store'}
      {preview.currency ? ` · ${preview.currency}` : ''}
    </p>
  );
}

function ResultLine({ row, onClose }) {
  const [state] = useCrawlPoll(row.status === 'added' ? row.id : null, row.status === 'added' ? { crawl_state: row.crawl === 'skipped' ? 'never' : 'queued' } : null);
  if (row.status === 'invalid') return <li><span>{row.input}</span><em className="bad">Invalid</em></li>;
  if (row.status === 'exists') {
    return <li><span>{row.domain}</span><em>Already added · <a href={`#spy/store/${row.id}`} onClick={onClose}>Open</a></em></li>;
  }
  const crawl = state?.crawl_state;
  return (
    <li>
      <span>{row.domain}</span>
      {crawl === 'ok'
        ? <em className="ok">{Number(state.product_count || 0).toLocaleString()} products{state.category ? ` · ${state.category}` : ''}</em>
        : <CrawlState store={state} onRetry={crawl === 'failed' || crawl === 'never' ? () => retryCrawl(row.id).catch(() => {}) : null} />}
    </li>
  );
}

export function EditStoreSheet({ store, onClose, onSaved, onRemoved }) {
  const [name, setName] = useState('');
  const [country, setCountry] = useState('');
  const [category, setCategory] = useState('General');
  const [reviews, setReviews] = useState('');
  const [score, setScore] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!store) return;
    setName(store.name || '');
    setCountry((store.countries || parseCountries(store.market)).join('/'));
    setCategory(store.category || 'General');
    setReviews(store.trustpilot_reviews == null ? '' : String(store.trustpilot_reviews));
    setScore(store.trustpilot_score == null ? '' : String(store.trustpilot_score));
    setError('');
  }, [store?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { name, country, trustpilot_reviews: reviews, trustpilot_score: score };
      if (category !== store.category || store.category_manual) body.category = category;
      const data = await api(`/api/spy/stores/${store.id}`, { method: 'PATCH', body });
      onSaved?.(data.store);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!window.confirm(`Remove ${store.name || store.domain} and its products from Spy? Imported items stay in Review.`)) return;
    setBusy(true);
    try {
      await api(`/api/spy/stores/${store.id}`, { method: 'DELETE' });
      onRemoved?.(store.id);
      onClose();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <Sheet open={Boolean(store)} onClose={onClose} title="Edit store" className="spyx-sheet">
      {store ? (
        <form onSubmit={save}>
          <p className="spyx-hint">{store.domain}</p>
          <label className="spyx-field">
            <span>Name</span>
            <input value={name} onChange={(event) => setName(event.target.value)} />
          </label>
          <p className="sheet2-label">Country</p>
          <CountryPicker value={country} onChange={setCountry} />
          <p className="sheet2-label">Category</p>
          <Seg label="Category" value={category} onChange={setCategory} options={CATEGORY_OPTIONS} />
          <TrustpilotFields reviews={reviews} score={score} onReviews={setReviews} onScore={setScore} />
          {error ? <p className="spy2-error" role="alert">{error}</p> : null}
          <div className="sheet2-actions">
            <button type="submit" className="spy2-primary spyx-primary" disabled={busy}>Save</button>
          </div>
          {store.cohort !== 'own' ? <button type="button" className="spyx-remove" disabled={busy} onClick={remove}>Remove store</button> : null}
        </form>
      ) : null}
    </Sheet>
  );
}
