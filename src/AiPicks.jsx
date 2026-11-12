import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner } from './ui.jsx';
import { Pop } from './Pop.jsx';

export function AiPicks() {
  const [data, setData] = useState(null);
  const [store, setStore] = useState('');
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null);
  const [focus, setFocus] = useState(0);

  async function load(next = store) {
    const params = new URLSearchParams();
    if (next) params.set('store', next);
    const body = await api(`/api/picks?${params}`);
    setData(body);
    if (!next && body.store) setStore(body.store);
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const items = data?.items || [];
  const focused = items[Math.min(focus, Math.max(items.length - 1, 0))] || null;
  const cap = (data?.quota || 100) + (data?.overflow || 0);
  const picked = data?.accepted || 0;

  async function accept(ids) {
    const result = await api('/api/picks/accept', { method: 'POST', body: { ids } });
    setToast({ text: `Accepted ${result.accepted.length}.`, ids: result.accepted.map((row) => row.id) });
    await load();
  }

  useEffect(() => {
    function onKey(event) {
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || event.target?.isContentEditable) return;
      if (document.querySelector('.pop.open')) return;
      if (event.metaKey || event.ctrlKey || event.altKey || !focused) return;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault();
        setFocus((index) => Math.min(items.length - 1, index + 1));
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault();
        setFocus((index) => Math.max(0, index - 1));
      } else if (event.key === 'a' || event.key === 'y') accept([focused.id]).catch((err) => setError(err.message));
      else if (event.key === 's' || event.key === 'n') {
        api('/api/picks/skip', { method: 'POST', body: { id: focused.id } }).then(() => load()).catch((err) => setError(err.message));
      } else if (event.key === 'r') {
        const other = (data?.stores || []).find((shop) => shop.slug !== focused.store);
        if (!other) return;
        api('/api/picks/reassign', { method: 'POST', body: { id: focused.id, store: other.slug } }).then(() => load()).catch((err) => setError(err.message));
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div>
      <div className="hud pick-hud">
        <Ring value={picked} max={cap} />
        <p className="count">{picked}<span>/ {cap}</span></p>
        <Pop
          label="Store"
          ariaLabel="Target store"
          value={store || data?.store || ''}
          options={(data?.stores || []).map((item) => ({ value: item.slug, label: `${item.name}${item.launch_active ? ' · Launch' : ''}` }))}
          onChange={(next) => { setStore(next); setFocus(0); load(next).catch((err) => setError(err.message)); }}
        />
        <span className="keys"><kbd>A</kbd> accept · <kbd>S</kbd> skip</span>
        <button className="send" type="button" onClick={() => accept(items.filter((item) => item.status === 'open').map((item) => item.id)).catch((err) => setError(err.message))}>Accept shown</button>
        <button className="send" type="button" onClick={() => api('/api/picks/overflow', { method: 'POST', body: { store: store || data?.store, add: 50 } }).then(() => load()).catch((err) => setError(err.message))}>+50</button>
        <button className="send" type="button" onClick={() => api('/api/picks/request-more', { method: 'POST', body: { store: store || data?.store, limit: 24 } }).then(() => load()).catch((err) => setError(err.message))}>Request more</button>
      </div>
      <Banner>{error}</Banner>
      {data && !items.length ? <p className="empty">No picks for this store. Refresh a competitor or post a find.</p> : null}
      <div className="dense" data-density="m">
        {items.map((item, index) => (
          <article key={item.id} className={`pcard static ${index === focus ? 'on' : ''} ${item.status === 'accepted' ? 'accepted' : ''}`}>
            <span className="frame">
              {item.image_url ? <img src={item.image_url} alt="" width="480" height="480" loading="lazy" decoding="async" referrerPolicy="no-referrer" /> : <span className="ph" />}
            </span>
            <span className="prices">
              {item.cogs != null ? (
                <span>COGS {money(item.cogs, item.currency)} → {money(item.suggested_price, item.currency)}</span>
              ) : (
                <span>{money(item.price, item.price_currency)}</span>
              )}
              <span className="why">{(item.glyphs || []).slice(0, 2).map((glyph) => glyph.label).join(' · ')}</span>
            </span>
            <span className="meta">
              {item.product_url
                ? <a className="title-link" href={item.product_url} target="_blank" rel="noreferrer">{item.title}</a>
                : <span>{item.title}</span>}
              <span>{(data?.stores || []).find((shop) => shop.slug === item.store)?.name || item.store}</span>
            </span>
            <span className="card-actions">
              <button
                className="icon-act"
                type="button"
                aria-label="Send"
                onClick={() => api('/api/intake', { method: 'POST', body: { url: item.product_url, source: 'ui', store_slug: item.store } }).then(() => setToast({ text: 'Sent.', ids: [] })).catch((err) => setError(err.message))}
              >
                ♥
              </button>
              <button className="icon-act" type="button" aria-label="AliPrice" title="AliPrice is not connected">◎</button>
              <button className="icon-act" type="button" aria-label="Skip" onClick={() => api('/api/picks/skip', { method: 'POST', body: { id: item.id } }).then(() => load()).catch((err) => setError(err.message))}>Skip</button>
            </span>
          </article>
        ))}
      </div>
      {toast ? (
        <div className="toast" role="status">
          {toast.text}
          <button
            type="button"
            onClick={() => api('/api/picks/undo', { method: 'POST', body: { ids: toast.ids } }).then(() => { setToast(null); return load(); }).catch((err) => setError(err.message))}
          >
            Undo
          </button>
        </div>
      ) : null}
    </div>
  );
}

function Ring({ value, max }) {
  const pct = max > 0 ? Math.min(100, Math.round((value / max) * 100)) : 0;
  return (
    <svg className="ring" viewBox="0 0 36 36" width="28" height="28" aria-hidden="true">
      <circle cx="18" cy="18" r="14" className="ring-track" />
      <circle cx="18" cy="18" r="14" className="ring-value" pathLength="100" strokeDasharray={`${pct} 100`} />
    </svg>
  );
}

function money(amount, currency) {
  if (amount === '' || amount == null) return '—';
  const value = Number(amount);
  if (!Number.isFinite(value)) return '—';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD' }).format(value);
  } catch {
    return value.toFixed(2);
  }
}
