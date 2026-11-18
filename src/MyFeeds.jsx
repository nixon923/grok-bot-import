import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { Tile } from './ProductPanel.jsx';
import { Banner, Button } from './ui.jsx';

export function MyFeeds() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [store, setStore] = useState('');
  const [limit, setLimit] = useState(60);
  const tried = useRef(false);

  async function sync() {
    setSyncing(true);
    setError('');
    try {
      const body = await api('/api/feeds/refresh', { method: 'POST' });
      setData(body);
      const failed = (body.results || []).filter((item) => item.error);
      if (failed.length) setError(failed.map((item) => `${item.domain}: ${item.error}`).join(' · '));
    } catch (err) {
      setError(err.message);
    } finally {
      setSyncing(false);
    }
  }

  useEffect(() => {
    api('/api/feeds')
      .then((body) => {
        setData(body);
        const stale = (body.shops || []).some((shop) => shop.domain && !shop.products && !shop.last_fetch_at);
        if (stale && !tried.current) {
          tried.current = true;
          sync();
        }
      })
      .catch((err) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shops = data?.shops || [];
  const all = (data?.products || []).slice().sort((a, b) => {
    // Default sort: newest added first
    const da = a.created_at || a.updated_at || '';
    const db2 = b.created_at || b.updated_at || '';
    return db2.localeCompare(da);
  });
  const products = store ? all.filter((product) => product.store === store) : all;

  return (
    <div className="hub-page">
      <div className="command">
        <div className="hud">
          <p className="count">{all.length}<span>products</span></p>
          <Button kind="ghost" onClick={sync} disabled={syncing}>{syncing ? 'Syncing…' : 'Sync'}</Button>
        </div>
      </div>
      <Banner>{error}</Banner>
      <section>
        <div className="shop-row">
          {shops.map((shop) => {
            const cover = all.find((product) => product.store === shop.slug)?.image_url || '';
            return (
              <button
                key={shop.slug}
                type="button"
                className={`shop-tile ${store === shop.slug ? 'on' : ''}`}
                onClick={() => { setLimit(60); setStore((current) => (current === shop.slug ? '' : shop.slug)); }}
              >
                <span className="shop-cover">
                  {cover ? <img src={cover} alt="" decoding="async" referrerPolicy="no-referrer" /> : <span className="mono">{shop.name.split(' ').map((word) => word[0]).join('').slice(0, 2)}</span>}
                </span>
                <span className="shop-meta">
                  <strong>{shop.name}</strong>
                  <span>{shop.market} · {shop.products || 0}</span>
                </span>
              </button>
            );
          })}
        </div>
      </section>
      <section>
        {!products.length ? <p className="empty subtle">{syncing ? 'Syncing your shops…' : 'No products yet. Tap Sync.'}</p> : null}
        <div className="dense">
          {products.slice(0, limit).map((product) => (
            <Tile key={product.id} title={product.title} price={product.price} compare={product.compare_at_price} image={product.image_url} />
          ))}
        </div>
        {products.length > limit ? <div className="more-row"><Button kind="ghost" onClick={() => setLimit((value) => value + 60)}>Show more · {products.length - limit}</Button></div> : null}
      </section>
    </div>
  );
}
