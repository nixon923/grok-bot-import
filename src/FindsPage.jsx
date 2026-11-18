import { useEffect, useState } from 'react';
import { api } from './api.js';
import { Density, Pop, useDensity } from './Pop.jsx';
import { Banner } from './ui.jsx';

export function FindsPage() {
  const [finds, setFinds] = useState(null);
  const [suppliers, setSuppliers] = useState([]);
  const [shops, setShops] = useState([]);
  const [shop, setShop] = useState('adler-bay');
  const [url, setUrl] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState('');
  const [density, setDensity] = useDensity();
  const [rail, setRail] = useState(true);

  async function load() {
    const [findData, supplierData, shopData] = await Promise.all([
      api(`/api/spy/finds?store=${encodeURIComponent(shop)}`),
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shop]);

  return (
    <div className="hub-page">
      <div className="command">
        <div className="hud">
          <p className="count">
            {finds ? finds.length.toLocaleString() : '—'}
            <span>this week</span>
          </p>
          <p className="count-sub">{suppliers.length} saved</p>
          <Pop
            label="Into"
            ariaLabel="Target shop"
            value={shop}
            options={shops.map((item) => ({ value: item.slug, label: `${item.name}${item.launch_active ? ' · Launch' : ''}` }))}
            onChange={(next) => { setShop(next); }}
          />
          <Density value={density} onChange={setDensity} />
          <button className="pop-btn" type="button" aria-pressed={rail} onClick={() => setRail((open) => !open)}>Suppliers</button>
          <button className="ui-btn ghost" type="button" onClick={() => setNotice('Install BRANDR to scan suppliers. Open any vetted supplier page on 1688, then click "Scan this page" or "Scan suppliers" in the extension.')}>Scan suppliers</button>
        </div>
      </div>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      <div className={`finds-body ${rail ? '' : 'rail-closed'}`}>
        <div>
          {finds === null ? <p className="muted">Loading…</p> : null}
          {finds && !finds.length ? <p className="empty">No finds yet. Grok posts them. You keep the supplier list.</p> : null}
          <div className="dense" data-density={density}>
            {(finds || []).map((find) => {
              const sent = find.status === 'imported';
              return (
                <article key={find.id} className="pcard static">
                  <span className="frame">
                    {find.image_url
                      ? <img src={find.image_url} alt="" width="480" height="480" loading="lazy" decoding="async" referrerPolicy="no-referrer" />
                      : <span className="ph" />}
                  </span>
                  <span className="prices">
                    {find.sizing_ok ? <Ruler /> : null}
                    <span>COGS {money(find.cogs, find.currency)}</span>
                    <span>→ {money(find.suggested_price, find.currency)}</span>
                  </span>
                  <span className="meta">
                    <span>{find.title}</span>
                    <span>{find.host}</span>
                  </span>
                  <button
                    className={`send ${sent ? 'done' : ''}`}
                    type="button"
                    disabled={busy === String(find.id)}
                    onClick={async () => {
                      setBusy(String(find.id));
                      setError('');
                      try {
                        const data = await api('/api/intake', { method: 'POST', body: { url: find.offer_url, source: 'ui', store_slug: shop, scraped: { title: find.title, price: find.price_cny, currency: 'CNY', images: find.image_url ? [find.image_url] : [] } } });
                        setNotice(data.jobs?.[0]?.deduped ? 'Already in the queue.' : 'Sent.');
                        await load();
                      } catch (err) {
                        setError(err.message);
                      } finally {
                        setBusy('');
                      }
                    }}
                  >
                    {sent ? <Check /> : <Send />}
                    {sent ? 'Sent' : 'Send'}
                  </button>
                </article>
              );
            })}
          </div>
        </div>
        {rail ? (
          <aside className="rail" aria-label="Suppliers">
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
              <button className="send" type="submit" disabled={busy === 'add'}>Add</button>
            </form>
            <ul className="store-list">
              {suppliers.map((supplier) => (
                <li key={supplier.id}>
                  <a href={supplier.shop_url} target="_blank" rel="noreferrer">{supplier.host}</a>
                  <span className="muted">{supplier.note}</span>
                  <button
                    className="send"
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
          </aside>
        ) : null}
      </div>
    </div>
  );
}

function Ruler() {
  return (
    <svg className="ruler" viewBox="0 0 16 16" width="12" height="12" aria-label="Sizing checked" role="img">
      <path fill="none" stroke="currentColor" strokeWidth="1.4" d="M2 11.5h12M3.5 11.5v-2M6 11.5v-3M8.5 11.5v-2M11 11.5v-3M13.5 11.5v-2" />
    </svg>
  );
}

function Send() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
      <path d="M3 8h10M9 4l4 4-4 4" />
    </svg>
  );
}

function Check() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3.5 8.2l3 3 6-6.5" />
    </svg>
  );
}

function money(amount, currency) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return '—';
  const code = currency && /^[A-Z]{3}$/.test(currency) ? currency : '';
  if (!code) return value.toFixed(2);
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: code }).format(value);
  } catch {
    return `${code} ${value.toFixed(2)}`;
  }
}
