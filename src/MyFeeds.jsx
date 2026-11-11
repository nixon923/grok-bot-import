import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner } from './ui.jsx';
import { Pop } from './Pop.jsx';

export function MyFeeds() {
  const [data, setData] = useState(null);
  const [shops, setShops] = useState([]);
  const [store, setStore] = useState('');
  const [error, setError] = useState('');

  async function load(next = store) {
    const params = new URLSearchParams();
    if (next) params.set('store', next);
    const [feed, shopData] = await Promise.all([api(`/api/feeds?${params}`), api('/api/stores')]);
    setData(feed);
    setShops(shopData.stores);
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const products = data?.products || [];

  return (
    <div className="hub-page">
      <div className="command">
        <div className="hud">
          <p className="count">{products.length}<span>in our catalogs</span></p>
          <Pop
            label="Store"
            ariaLabel="Our store"
            value={store}
            options={[{ value: '', label: 'All our stores' }, ...shops.map((item) => ({ value: item.slug, label: item.name }))]}
            onChange={(next) => { setStore(next); load(next).catch((err) => setError(err.message)); }}
          />
          <button
            className="send"
            type="button"
            onClick={() => api('/api/spy/own', { method: 'POST', body: { enabled: true } }).then(() => load()).catch((err) => setError(err.message))}
          >
            Watch our shops
          </button>
        </div>
      </div>
      <Banner>{error}</Banner>
      {data && !products.length ? <p className="empty">No own-store products yet. Watch our shops, then refresh them from Spy stores.</p> : null}
      <div className="dense" data-density="m">
        {products.map((product) => (
          <a key={product.id} className="pcard" href={product.product_url || '#'} target="_blank" rel="noreferrer" aria-label={product.title}>
            <span className="frame">
              {product.image_url ? <img src={product.image_url} alt="" width="480" height="480" loading="lazy" decoding="async" referrerPolicy="no-referrer" /> : <span className="ph" />}
            </span>
            <span className="prices">
              <span>{money(product.price, product.currency)}</span>
              {product.compare_at_price ? <s>{money(product.compare_at_price, product.currency)}</s> : null}
            </span>
            <span className="meta"><span>{product.title}</span><span>{product.store_name}</span></span>
          </a>
        ))}
      </div>
    </div>
  );
}

function money(amount, currency) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return amount ? String(amount) : '—';
  const code = currency && /^[A-Z]{3}$/.test(currency) ? currency : '';
  if (!code) return value.toFixed(2);
  try { return new Intl.NumberFormat(undefined, { style: 'currency', currency: code }).format(value); } catch { return value.toFixed(2); }
}
