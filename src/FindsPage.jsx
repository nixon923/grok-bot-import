import { useEffect, useRef, useState } from 'react';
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
  const [chip, setChip] = useState('all');
  const [selected, setSelected] = useState(new Set());

  const sortSource = chip === 'new' ? 'newest' : chip === 'best' ? 'sales' : '';

  async function load() {
    const params = new URLSearchParams({ store: shop });
    if (sortSource) params.set('sort_source', sortSource);
    const [findData, supplierData, shopData] = await Promise.all([
      api(`/api/spy/finds?${params}`),
      api('/api/spy/suppliers'),
      api('/api/stores'),
    ]);
    setFinds(findData.finds);
    setSuppliers(supplierData.suppliers);
    setShops(shopData.stores);
    if (shopData.stores[0]) setShop((current) => current || shopData.stores[0].slug);
    setSelected(new Set());
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shop, chip]);

  const allIds = (finds || []).map((f) => f.id);
  const allSelected = allIds.length > 0 && allIds.every((id) => selected.has(id));

  function toggleSelect(id) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected(allSelected ? new Set() : new Set(allIds));
  }

  async function importSelected() {
    if (!selected.size) return;
    setBusy('import');
    setError('');
    try {
      const data = await api('/api/spy/finds/import', { method: 'POST', body: { ids: [...selected], store: shop } });
      const n = data.imported?.length || 0;
      setNotice(`${n} imported. Items go to Review as drafts — not published.`);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function dismissSelected() {
    if (!selected.size) return;
    setBusy('dismiss');
    setError('');
    try {
      const data = await api('/api/spy/finds/dismiss', { method: 'POST', body: { ids: [...selected] } });
      const n = data.dismissed?.length || 0;
      setNotice(`${n} dismissed.`);
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function sendOne(find) {
    setBusy(String(find.id));
    setError('');
    try {
      const data = await api('/api/spy/finds/import', { method: 'POST', body: { ids: [find.id], store: shop } });
      const n = data.imported?.length || 0;
      setNotice(n ? 'Sent. Item goes to Review as a draft — not published.' : 'Already imported.');
      await load();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  async function addToPicks(find) {
    setBusy(`pick-${find.id}`);
    setError('');
    try {
      const data = await api('/api/shelf/promote-finds', { method: 'POST', body: { store: shop, find_ids: [find.id] } });
      const promoted = (data.promoted || []).length;
      setNotice(promoted ? `Added to AI Picks for ${shop}.` : 'Already on the shelf or finds_max reached.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="hub-page">
      <div className="command">
        <div className="hud">
          <p className="count">
            {finds ? finds.length.toLocaleString() : '—'}
            <span>open</span>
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
          <button className="ui-btn ghost" type="button" onClick={() => setNotice('Open a vetted shop on 1688 and click Scan this shop in the plugin.')}>Scan suppliers</button>
        </div>
        <div className="finds-chips">
          {['all', 'new', 'best'].map((c) => (
            <button key={c} type="button" className={`finds-chip${chip === c ? ' active' : ''}`} onClick={() => { setChip(c); setSelected(new Set()); }}>
              {c === 'all' ? 'All' : c === 'new' ? 'New' : 'Best'}
            </button>
          ))}
          {finds && finds.length > 0 && (
            <label className="finds-select-all">
              <input type="checkbox" checked={allSelected} onChange={toggleAll} />
              {allSelected ? 'Deselect all' : 'Select all'}
            </label>
          )}
        </div>
      </div>
      <Banner>{error}</Banner>
      <Banner kind="ok">{notice}</Banner>
      <div className={`finds-body ${rail ? '' : 'rail-closed'}`}>
        <div>
          {finds === null ? <p className="muted">Loading…</p> : null}
          {finds && !finds.length ? (
            <p className="empty">No finds yet. Open a vetted shop on 1688 and click Scan this shop in the plugin.</p>
          ) : null}
          <div className="dense" data-density={density}>
            {(finds || []).map((find) => {
              const isSelected = selected.has(find.id);
              return (
                <article
                  key={find.id}
                  className={`pcard static finds-card${isSelected ? ' finds-selected' : ''}`}
                  onClick={() => toggleSelect(find.id)}
                  role="checkbox"
                  aria-checked={isSelected}
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggleSelect(find.id); } }}
                >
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
                  <div className="finds-card-actions">
                    <button
                      className="send"
                      type="button"
                      disabled={busy === String(find.id)}
                      onClick={(e) => { e.stopPropagation(); sendOne(find); }}
                    >
                      <Send />
                      Send
                    </button>
                    <button
                      className="finds-picks-btn"
                      type="button"
                      disabled={busy === `pick-${find.id}`}
                      onClick={(e) => { e.stopPropagation(); addToPicks(find); }}
                    >
                      + AI Picks
                    </button>
                  </div>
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

      {selected.size > 0 && (
        <div className="finds-action-bar">
          <button className="ui-btn" type="button" disabled={busy === 'import'} onClick={importSelected}>
            Import {selected.size}
          </button>
          <button className="ui-btn ghost" type="button" disabled={busy === 'dismiss'} onClick={dismissSelected}>
            Dismiss {selected.size}
          </button>
        </div>
      )}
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
