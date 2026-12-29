import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api.js';
import { Tile } from './ProductPanel.jsx';
import { Banner, Button, Icon } from './ui.jsx';
import { ProgressBoard } from './ProgressBoard.jsx';

function money(val) {
  const n = Number(val);
  if (!n) return '';
  return n.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function ClonePanel({ batchId, onDone }) {
  const [status, setStatus] = useState(null);
  const timerRef = useRef(null);
  const startRef = useRef(Date.now());
  const MAX_POLL = 3 * 60 * 1000; // 3 min

  const poll = useCallback(async () => {
    if (!batchId) return;
    try {
      const data = await api(`/api/feeds/clone-batch/${batchId}`);
      setStatus(data);
      const hasPending = (data.rows || []).some((r) => r.status === 'pending');
      if (hasPending && Date.now() - startRef.current < MAX_POLL) {
        timerRef.current = setTimeout(poll, 2000);
      }
    } catch {}
  }, [batchId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    poll();
    return () => clearTimeout(timerRef.current);
  }, [poll]);

  if (!status) return <p className="feedclone-status subtle">Queuing…</p>;

  const { queued = 0, skipped = 0, capped = 0, needs_1688 = 0, failed = 0 } = status;
  const done = !(status.rows || []).some((r) => r.status === 'pending');

  return (
    <div className="feedclone-panel">
      {queued > 0 && <p className="feedclone-line feedclone-ok">Queued as drafts: {queued}</p>}
      {skipped > 0 && <p className="feedclone-line feedclone-soft">Already there: {skipped}</p>}
      {needs_1688 > 0 && <p className="feedclone-line feedclone-warn">Needs 1688 link: {needs_1688}</p>}
      {capped > 0 && <p className="feedclone-line feedclone-soft">Capped (try tomorrow): {capped}</p>}
      {failed > 0 && <p className="feedclone-line feedclone-err">Failed: {failed}</p>}
      {done && queued > 0 && (
        <p className="feedclone-toast">Cloned as drafts, not published. <a className="feedclone-link" href="/imports">View in Imports</a></p>
      )}
      {!done && <p className="feedclone-status subtle">Processing…</p>}
      {done && <button className="feedclone-dismiss" type="button" onClick={onDone}>Done</button>}
    </div>
  );
}

export function MyFeeds() {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [store, setStore] = useState('');
  const [overview, setOverview] = useState(true);
  const [limit, setLimit] = useState(60);
  const [sort, setSort] = useState('newest'); // 'newest' | 'best' | 'top'
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(new Set());
  const [destStores, setDestStores] = useState(new Set());
  const [cloning, setCloning] = useState(false);
  const [batchId, setBatchId] = useState(null);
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

  function exitSelect() {
    setSelectMode(false);
    setSelected(new Set());
    setDestStores(new Set());
  }

  const shops = data?.shops || [];

  // Other stores (all configured stores that are NOT the active tab)
  const allStores = data?.stores || [];

  // Sort products: newest = shop publish date; best / top = units sold (30 days), then rank.
  const all = (data?.products || []).slice().sort((a, b) => {
    if (sort !== 'newest') {
      const sa = a.sold_30d || 0;
      const sb = b.sold_30d || 0;
      if (sa !== sb) return sb - sa;
      const ra = a.best_rank ?? 9999;
      const rb = b.best_rank ?? 9999;
      if (ra !== rb) return ra - rb;
    }
    const da = a.published_at || a.first_seen_at || '';
    const db2 = b.published_at || b.first_seen_at || '';
    return db2.localeCompare(da) || b.id - a.id;
  });

  const inStore = store ? all.filter((product) => product.store === store) : all;
  const products = sort === 'top' ? inStore.filter((product) => product.top10) : inStore;
  const activeShop = shops.find((shop) => shop.slug === store) || null;

  // Top 10% learning line: what kind of products sell (by product type).
  const topTypes = (() => {
    if (sort !== 'top') return [];
    const counts = new Map();
    for (const p of products) {
      const type = p.product_type || p.department || 'Other';
      counts.set(type, (counts.get(type) || 0) + (p.sold_30d || 0));
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  })();

  // Target stores = all configured stores except the active store tab
  const targetStores = shops.filter((s) => s.slug !== store);

  async function startClone() {
    if (!selected.size || !destStores.size) return;
    setCloning(true);
    try {
      const body = await api('/api/feeds/clone-batch', {
        method: 'POST',
        body: { source_ids: [...selected], dest_stores: [...destStores] },
      });
      setBatchId(body.batch_id);
    } catch (err) {
      setError(err.message);
      setCloning(false);
      return;
    }
    exitSelect();
    setCloning(false);
  }

  return (
    <div className="hub-page">
      {!overview ? <div className="command">
        <div className="hud">
          <p className="count">{products.length}<span>{sort === 'top' ? 'top 10%' : 'products'}</span></p>
          <div className="feedclone-sort-chips">
            <button
              type="button"
              className={`ui-chip ${sort === 'newest' ? 'on' : ''}`}
              onClick={() => setSort('newest')}
            >Newest</button>
            <button
              type="button"
              className={`ui-chip ${sort === 'best' ? 'on' : ''}`}
              onClick={() => setSort('best')}
            >Best-selling</button>
            <button
              type="button"
              className={`ui-chip ${sort === 'top' ? 'on' : ''}`}
              onClick={() => setSort('top')}
            >Top 10%</button>
          </div>
          {!selectMode && store ? (
            <button type="button" className="ui-chip" onClick={() => setSelectMode(true)}>Select</button>
          ) : selectMode ? (
            <button type="button" className="ui-chip" onClick={exitSelect}>Cancel</button>
          ) : null}
          <Button kind="ghost" onClick={sync} disabled={syncing}>{syncing ? 'Syncing…' : 'Sync'}</Button>
        </div>
        {selectMode && (
          <div className="feedclone-select-bar">
            <button type="button" className="feedclone-select-all" onClick={() => setSelected(new Set(products.slice(0, limit).map((p) => p.id)))}>
              Select all visible
            </button>
            {selected.size > 0 && (
              <button type="button" className="feedclone-select-all" onClick={() => setSelected(new Set())}>
                Clear ({selected.size})
              </button>
            )}
          </div>
        )}
      </div> : null}
      <Banner>{error}</Banner>
      {!overview && sort === 'top' && activeShop ? (
        <p className="feedtop-line subtle">
          {activeShop.sales_ready
            ? <>30 days · {activeShop.top10_sold || 0} sold{activeShop.sold_30d ? ` of ${activeShop.sold_30d}` : ''} · {activeShop.top10_google || 0} via Google{topTypes.length ? ` · ${topTypes.map(([type, n]) => `${type} ${n}`).join(' · ')}` : ''}</>
            : 'No orders synced for this shop yet. Open P&L to sync orders.'}
        </p>
      ) : null}
      <section>
        <div className="shop-row">
          <button
            type="button"
            className={`shop-tile ${overview ? 'on' : ''}`}
            onClick={() => { setOverview(true); setStore(''); exitSelect(); }}
          >
            <span className="shop-cover"><span className="shop-ic"><Icon name="chart" size={20} /></span></span>
            <span className="shop-meta">
              <strong>Overview</strong>
              <span>All stores</span>
            </span>
          </button>
          {shops.map((shop) => {
            const cover = all.find((product) => product.store === shop.slug)?.image_url || '';
            return (
              <button
                key={shop.slug}
                type="button"
                className={`shop-tile ${!overview && store === shop.slug ? 'on' : ''}`}
                onClick={() => {
                  setLimit(60);
                  setStore((current) => (!overview && current === shop.slug ? '' : shop.slug));
                  setOverview(false);
                  exitSelect();
                }}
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

      {batchId && (
        <section>
          <ClonePanel batchId={batchId} onDone={() => setBatchId(null)} />
        </section>
      )}

      {overview ? <section><ProgressBoard /></section> : null}

      {!overview ? <section>
        {!products.length ? <p className="empty subtle">{syncing ? 'Syncing your shops…' : sort === 'top' ? 'No sales in the last 30 days.' : 'No products yet. Tap Sync.'}</p> : null}
        <div className="dense">
          {products.slice(0, limit).map((product) => {
            const isSelected = selected.has(product.id);
            const chips = [];
            if (sort !== 'newest' && product.best_rank) chips.push(<span key="rank" className="feedclone-chip feedclone-chip--rank">#{product.best_rank}</span>);
            if (sort !== 'newest' && product.sold_30d > 0) chips.push(<span key="sold" className="feedclone-chip feedclone-chip--sold">{product.sold_30d} sold</span>);
            if (sort === 'top' && product.google_30d > 0) chips.push(<span key="g" className="feedclone-chip feedclone-chip--google">G {product.google_30d}</span>);
            if (!product.has_1688) chips.push(<span key="n1688" className="feedclone-chip feedclone-chip--warn">Needs 1688</span>);
            return (
              <div key={product.id} className="feedclone-tile-wrap">
                {chips.length > 0 && <div className="feedclone-chips">{chips}</div>}
                <Tile
                  title={product.title}
                  price={product.price}
                  compare={product.compare_at_price}
                  image={product.image_url}
                  selected={selectMode ? isSelected : null}
                  onSelect={selectMode ? () => {
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (next.has(product.id)) next.delete(product.id);
                      else next.add(product.id);
                      return next;
                    });
                  } : undefined}
                  onClick={!selectMode ? undefined : () => {
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (next.has(product.id)) next.delete(product.id);
                      else next.add(product.id);
                      return next;
                    });
                  }}
                />
              </div>
            );
          })}
        </div>
        {products.length > limit ? <div className="more-row"><Button kind="ghost" onClick={() => setLimit((value) => value + 60)}>Show more · {products.length - limit}</Button></div> : null}
      </section> : null}

      {selectMode && (
        <div className="feedclone-bottom-bar">
          <div className="feedclone-dest-stores">
            {targetStores.map((s) => {
              const info = data?.shops?.find((sh) => sh.slug === s.slug);
              const cap = info?.daily_cap;
              return (
                <label key={s.slug} className="feedclone-dest-label">
                  <input
                    type="checkbox"
                    checked={destStores.has(s.slug)}
                    onChange={() => setDestStores((prev) => {
                      const next = new Set(prev);
                      if (next.has(s.slug)) next.delete(s.slug);
                      else next.add(s.slug);
                      return next;
                    })}
                  />
                  <span>{s.name}</span>
                </label>
              );
            })}
          </div>
          <button
            type="button"
            className="feedclone-clone-btn"
            disabled={selected.size < 1 || destStores.size < 1 || cloning}
            onClick={startClone}
          >
            {cloning ? 'Queueing…' : `Clone ${selected.size} to ${destStores.size || '?'} store${destStores.size !== 1 ? 's' : ''}`}
          </button>
        </div>
      )}
    </div>
  );
}
