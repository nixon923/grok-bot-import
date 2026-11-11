import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Banner } from './ui.jsx';

export function FindsPage() {
  const [finds, setFinds] = useState(null);
  const [suppliers, setSuppliers] = useState([]);
  const [shops, setShops] = useState([]);
  const [shop, setShop] = useState('adler-house');
  const [url, setUrl] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');

  async function load() {
    const [findData, supplierData, shopData] = await Promise.all([
      api('/api/spy/finds'),
      api('/api/spy/suppliers'),
      api('/api/stores'),
    ]);
    setFinds(findData.finds);
    setSuppliers(supplierData.suppliers);
    setShops(shopData.stores);
    if (shopData.stores[0]) setShop((current) => current || shopData.stores[0].slug);
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, []);

  return (
    <div className="hub-page">
      <div className="hud">
        <p className="count">
          {finds ? finds.length.toLocaleString() : '—'}
          <span>this week</span>
        </p>
        <p className="count-sub">{suppliers.length} saved suppliers</p>
      </div>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      {finds === null ? <p className="muted">Loading…</p> : null}
      {finds && !finds.length ? <p className="empty">No finds yet. Grok posts them. You keep the supplier list.</p> : null}
      <div className="dense">
        {(finds || []).map((find) => (
          <article key={find.id} className="pcard static" title={find.title}>
            <span className="frame">
              {find.image_url
                ? <img src={find.image_url} alt="" width="480" height="480" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
                : <span className="ph" />}
            </span>
            <span className="prices">
              <span>{cny(find.price_cny)}</span>
            </span>
            <button
              className="btn ghost send"
              type="button"
              disabled={busy === String(find.id)}
              onClick={async () => {
                setBusy(String(find.id));
                setError('');
                try {
                  const data = await api(`/api/spy/finds/${find.id}/import`, { method: 'POST', body: { store: shop } });
                  setNotice(data.idempotent ? `Already on ${data.store}.` : `Sent to ${data.store}.`);
                  await load();
                } catch (err) {
                  setError(err.message);
                } finally {
                  setBusy('');
                }
              }}
            >
              {find.status === 'imported' ? 'Sent' : 'Send to Import'}
            </button>
          </article>
        ))}
      </div>
      <label className="inline-select shop-line">
        Into
        <select aria-label="Shop" value={shop} onChange={(event) => setShop(event.target.value)}>
          {shops.map((item) => <option key={item.slug} value={item.slug}>{item.name}</option>)}
        </select>
      </label>
      <section className="fold">
        <h2>Suppliers</h2>
        <form
          className="supplier-form"
          onSubmit={async (event) => {
            event.preventDefault();
            setBusy('add');
            setError('');
            try {
              await api('/api/spy/suppliers', { method: 'POST', body: { shop_url: url, note } });
              setUrl('');
              setNote('');
              setNotice('Supplier saved.');
              await load();
            } catch (err) {
              setError(err.message);
            } finally {
              setBusy('');
            }
          }}
        >
          <input value={url} onChange={(event) => setUrl(event.target.value)} placeholder="Shop URL" aria-label="Shop URL" required />
          <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="Note" aria-label="Note" />
          <button className="btn" type="submit" disabled={busy === 'add'}>Add</button>
        </form>
        <ul className="store-list">
          {suppliers.map((supplier) => (
            <li key={supplier.id}>
              <a href={supplier.shop_url} target="_blank" rel="noreferrer">{supplier.host}</a>
              <span className="muted">{supplier.note}</span>
              <button
                className="btn ghost"
                type="button"
                onClick={async () => {
                  await api(`/api/spy/suppliers/${supplier.id}`, { method: 'DELETE' });
                  await load();
                }}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

function cny(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return '—';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: 'CNY' }).format(value);
  } catch {
    return `CNY ${value.toFixed(2)}`;
  }
}
