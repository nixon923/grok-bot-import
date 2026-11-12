import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Tile } from './ProductPanel.jsx';
import { Banner } from './ui.jsx';

export function MyFeeds() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/api/feeds').then(setData).catch((err) => setError(err.message));
  }, []);

  const shops = data?.shops || [];
  const products = data?.products || [];

  return (
    <div className="hub-page">
      <div className="command">
        <div className="hud">
          <p className="count">{shops.length}<span>shops</span></p>
        </div>
      </div>
      <Banner>{error}</Banner>
      <section>
        <h2>Our shops</h2>
        <div className="dense">
          {shops.map((shop) => (
            <Tile
              key={shop.slug}
              title={shop.name}
              price={shop.market}
              image={products.find((product) => product.store === shop.slug)?.image_url || ''}
              onClick={() => { window.location.hash = `spy/store/${encodeURIComponent(shop.domain || shop.slug)}`; }}
            />
          ))}
        </div>
      </section>
      <section>
        <h2>Catalog</h2>
        {!products.length ? <p className="empty">No crawled products yet. Open a shop to refresh its feed.</p> : null}
        <div className="dense">
          {products.map((product) => (
            <Tile key={product.id} title={product.title} price={product.price} compare={product.compare_at_price} image={product.image_url} />
          ))}
        </div>
      </section>
    </div>
  );
}
