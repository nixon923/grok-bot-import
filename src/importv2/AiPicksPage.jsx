/**
 * Import v2 — AI Picks page.
 * Per-store tabs, purple sparkle badge, one-line reason, bulk select → stores → Import.
 */
import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Banner, Chip, Tabs } from '../ui.jsx';

export function AiPicksPage() {
  const [stores, setStores] = useState([]);
  const [store, setStore] = useState('');
  const [offers, setOffers] = useState([]);
  const [selected, setSelected] = useState(() => new Set());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [importStores, setImportStores] = useState([]);

  useEffect(() => {
    api('/api/stores').then((b) => {
      setStores(b.stores || []);
      if (b.stores?.[0]) setStore(b.stores[0].slug);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!store) return;
    api(`/api/v2/catalog?status=queued&limit=100`)
      .then((b) => setOffers(b.offers || []))
      .catch((err) => setError(err.message));
  }, [store]);

  function toggleSelect(id) {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleImportStore(slug) {
    setImportStores((s) => s.includes(slug) ? s.filter((x) => x !== slug) : [...s, slug]);
  }

  async function importSelected() {
    if (!selected.size || !importStores.length) {
      setError('Select picks and at least one store.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const items = [...selected].map((offerId) => {
        const offer = offers.find((o) => o.offer_id === offerId);
        return {
          url: offer?.supplier_url || '',
          payload: {
            offer_id: offer?.offer_id,
            title: offer?.title,
            title_en: offer?.title_en,
            image_url: offer?.image_url,
            cost_cny: offer?.price_cny,
          },
          stores: importStores,
        };
      });
      await api('/api/v2/import', { method: 'POST', body: {
        url: items[0]?.url,
        offer_id: items[0]?.payload?.offer_id,
        stores: importStores,
        scraped: items[0]?.payload,
      } });
      setNotice(`Imported ${selected.size} picks to ${importStores.length} store(s).`);
      setSelected(new Set());
      // Refresh
      const b = await api(`/api/v2/catalog?status=queued&limit=100`);
      setOffers(b.offers || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const storeOptions = stores.map((s) => [s.slug, s.name]);

  return (
    <div className="iv2-page">
      <div className="iv2-controls">
        <Tabs label="Store" value={store} options={storeOptions} onChange={setStore} />
      </div>

      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>

      <div className="iv2-picks-grid">
        {!offers.length ? <p className="empty subtle">No AI Picks yet. Run a catalog scan and triage first.</p> : null}
        {offers.map((offer) => {
          const checked = selected.has(offer.offer_id);
          return (
            <article key={offer.offer_id} className={`iv2-pick-card ${checked ? 'checked' : ''}`} onClick={() => toggleSelect(offer.offer_id)}>
              <span className="iv2-pick-badge">✦</span>
              <label className="iv2-card-check" onClick={(e) => e.stopPropagation()}>
                <input type="checkbox" checked={checked} onChange={() => toggleSelect(offer.offer_id)} />
              </label>
              {offer.image_url ? (
                <img className="iv2-pick-img" src={offer.image_url} alt="" loading="lazy" referrerPolicy="no-referrer" />
              ) : (
                <div className="iv2-pick-img ph">{(offer.title_en || offer.title || '?')[0]}</div>
              )}
              <div className="iv2-pick-info">
                <p className="iv2-pick-title">{offer.title_en || offer.title}</p>
                <p className="iv2-pick-meta">
                  ¥{offer.price_cny} · {offer.sold} sold
                  {offer.department ? ` · ${offer.department}` : ''}
                  {offer.season ? ` · ${offer.season}` : ''}
                </p>
              </div>
            </article>
          );
        })}
      </div>

      {selected.size > 0 ? (
        <div className="iv2-approve-bar">
          <strong>{selected.size} selected</strong>
          <div className="iv2-pick-stores">
            {stores.map((s) => (
              <Chip key={s.slug} pressed={importStores.includes(s.slug)} onClick={() => toggleImportStore(s.slug)}>
                {s.name}
              </Chip>
            ))}
          </div>
          <button className="ui-btn solid" type="button" disabled={busy || !importStores.length} onClick={importSelected}>
            Import → {importStores.length} store(s)
          </button>
          <button className="ui-btn ghost" type="button" onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      ) : null}
    </div>
  );
}
