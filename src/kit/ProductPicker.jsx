import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.js';
import { Icon } from '../ui.jsx';
import { Btn, Drawer, Empty, toast } from './parts.jsx';

/**
 * Pick products from a connected Shopify store (Lookup index), or add one by image link.
 * `store` (Studio) locks the picker to that store; otherwise a store menu shows.
 */
export function ProductPicker({ open, onClose, config, brand, store: fixed, onSynced, initial = [], max = 12, onDone }) {
  const startStore = () => fixed?.slug || brand?.store_slug || config?.stores?.find((s) => s.connected)?.slug || config?.stores?.[0]?.slug || '';
  const [store, setStore] = useState(startStore);
  const [q, setQ] = useState('');
  const [products, setProducts] = useState(null);
  const [picked, setPicked] = useState(initial);
  const [syncing, setSyncing] = useState(false);
  const [url, setUrl] = useState('');
  const [urlTitle, setUrlTitle] = useState('');

  useEffect(() => { if (open) { setPicked(initial); setStore(startStore()); } }, [open, fixed?.slug]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || !store) { setProducts([]); return undefined; }
    let live = true;
    const t = setTimeout(() => {
      api(`/api/kit/products?store=${encodeURIComponent(store)}&q=${encodeURIComponent(q)}&limit=120`)
        .then((out) => live && setProducts(out.products))
        .catch(() => live && setProducts([]));
    }, q ? 200 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [open, store, q, syncing]);

  const ids = useMemo(() => new Set(picked.map((p) => p.id || p.image_url)), [picked]);
  const toggle = (p) => {
    const key = p.id || p.image_url;
    if (ids.has(key)) setPicked((list) => list.filter((x) => (x.id || x.image_url) !== key));
    else if (picked.length < max) setPicked((list) => [...list, { id: p.id, title: p.title, image_url: p.image_url }]);
    else toast(`Up to ${max}`, 'bad');
  };

  const sync = async () => {
    setSyncing(true);
    try {
      const out = await api(`/api/lookup/sync/${encodeURIComponent(store)}`, { method: 'POST' });
      if (out?.status === 'not_connected') throw new Error('This store isn\u2019t connected to Shopify yet.');
      toast('Syncing products — this takes a minute');
      setTimeout(() => { setSyncing(false); onSynced?.(); }, 8000);
    } catch (e) {
      toast(e.message, 'bad');
      setSyncing(false);
    }
  };

  const addUrl = () => {
    if (!/^https:\/\//i.test(url.trim())) { toast('Paste an https image link', 'bad'); return; }
    const p = { id: `url:${Date.now()}`, title: urlTitle.trim() || 'Product', image_url: url.trim() };
    setPicked((list) => [...list, p].slice(0, max));
    setUrl('');
    setUrlTitle('');
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      wide
      title={fixed ? `Pick from ${fixed.name}` : 'Pick products'}
      sub={`${picked.length} picked${max < 50 ? ` · up to ${max}` : ''}`}
      actions={<Btn kind="primary" onClick={() => { onDone(picked); onClose(); }}>Done</Btn>}
    >
      <div className="kit-picker-bar">
        {!fixed && config?.stores?.length ? (
          <select className="kit-input" value={store} onChange={(e) => setStore(e.target.value)} aria-label="Store">
            {config.stores.map((s) => <option key={s.slug} value={s.slug}>{s.name}</option>)}
          </select>
        ) : null}
        <div className="kit-search">
          <Icon name="search" size={13} />
          <input placeholder="Search products" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search products" />
        </div>
        {store ? <Btn icon="sync" busy={syncing} onClick={sync} title="Pull the latest products from Shopify">Sync</Btn> : null}
      </div>

      {picked.length ? (
        <div className="kit-picked">
          {picked.map((p) => (
            <button key={p.id || p.image_url} type="button" className="kit-picked-item" onClick={() => toggle(p)} title="Remove">
              <img src={p.image_url} alt="" />
              <span>{p.title}</span>
              <Icon name="close" size={11} />
            </button>
          ))}
        </div>
      ) : null}

      {products === null ? (
        <div className="kit-pgrid">{Array.from({ length: 8 }).map((_, i) => <span key={i} className="kit-skel tile" />)}</div>
      ) : products.length ? (
        <div className="kit-pgrid">
          {products.map((p) => (
            <button key={p.id} type="button" className={`kit-ptile ${ids.has(p.id) ? 'on' : ''}`} aria-pressed={ids.has(p.id)} onClick={() => toggle(p)}>
              <span className="kit-ptile-img"><img src={p.image_url} alt="" loading="lazy" /></span>
              <span className="kit-ptile-title">{p.title}</span>
              <span className="kit-ptile-check"><Icon name="check" size={12} /></span>
            </button>
          ))}
        </div>
      ) : (
        <Empty icon="search" title={q ? 'No matches' : 'No products here yet'} action={store && !q ? <Btn icon="sync" busy={syncing} onClick={sync}>Sync from Shopify</Btn> : null}>
          {q ? 'Try another word.' : store ? 'Pull this store\u2019s catalog once, then pick.' : 'Connect a store in Store Settings, or add by image link below.'}
        </Empty>
      )}

      <div className="kit-url-add">
        <span className="kit-label">Or add by image link</span>
        <div className="kit-row-inputs">
          <input className="kit-input" placeholder="Product name" value={urlTitle} onChange={(e) => setUrlTitle(e.target.value)} />
          <input className="kit-input grow" placeholder="https://…jpg" value={url} onChange={(e) => setUrl(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') addUrl(); }} />
          <Btn icon="plus" onClick={addUrl}>Add</Btn>
        </div>
      </div>
    </Drawer>
  );
}
