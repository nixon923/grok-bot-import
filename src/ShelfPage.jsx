import { useEffect, useRef, useState } from 'react';
import { api } from './api.js';

function Badge({ label }) {
  const cls = label === 'NEW' ? 'shelf-badge shelf-badge--new'
    : label === 'BEST SELLER' ? 'shelf-badge shelf-badge--best'
    : label === 'GAP' ? 'shelf-badge shelf-badge--gap'
    : 'shelf-badge';
  return <span className={cls}>{label}</span>;
}

function SeasonTag({ season }) {
  if (season !== 'winter' && season !== 'summer') return null;
  const cls = season === 'winter' ? 'shelf-season-tag shelf-season-tag--winter' : 'shelf-season-tag shelf-season-tag--summer';
  return <span className={cls}>{season === 'winter' ? 'Winter' : 'Summer'}</span>;
}

function ShelfCard({ item, selected, onToggle }) {
  const badges = [...(item.tags || [])];
  if (item.glyphs && item.glyphs.some((g) => g.key === 'gap') && !badges.includes('GAP')) badges.push('GAP');

  const price = item.suggested_price ?? item.price ?? null;
  const sym = item.currency_symbol || '';
  const cogs = item.cogs ?? null;

  return (
    <div
      className={`shelf-card${selected ? ' shelf-card--selected' : ''}`}
      onClick={() => onToggle(item.id)}
      role="checkbox"
      aria-checked={selected}
      tabIndex={0}
      onKeyDown={(e) => e.key === ' ' || e.key === 'Enter' ? onToggle(item.id) : null}
    >
      <div className="shelf-card-img-wrap">
        <img
          className="shelf-card-img"
          src={item.image_url || ''}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
        />
        {selected && <div className="shelf-card-check" aria-hidden="true">✓</div>}
      </div>
      <div className="shelf-card-body">
        <p className="shelf-card-title">{item.title || '—'}</p>
        <SeasonTag season={item.season} />
        {badges.length > 0 && (
          <div className="shelf-card-badges">
            {badges.slice(0, 2).map((b) => <Badge key={b} label={b} />)}
          </div>
        )}
        <div className="shelf-card-pricing">
          {price != null && <span className="shelf-card-price">{sym}{Number(price).toFixed(2)}</span>}
          {cogs != null && <span className="shelf-card-cogs">cost {sym}{Number(cogs).toFixed(2)}</span>}
        </div>
        {item.needs_1688 && <span className="shelf-card-needs1688">Needs 1688</span>}
      </div>
    </div>
  );
}

function Toast({ msg, type, onDone }) {
  useEffect(() => {
    const t = setTimeout(onDone, 3200);
    return () => clearTimeout(t);
  }, [onDone]);
  return <div className={`shelf-toast shelf-toast--${type}`}>{msg}</div>;
}

export function ShelfPage() {
  const [stores, setStores] = useState([]);
  const [activeStore, setActiveStore] = useState('');
  const [items, setItems] = useState([]);
  const [cap, setCap] = useState({ daily_cap: 30, daily_used: 0, daily_remaining: 30 });
  const [selected, setSelected] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null);
  const [banner, setBanner] = useState('');
  const [busy, setBusy] = useState(false);
  const [seasonFilter, setSeasonFilter] = useState('auto');
  const [hiddenOffSeason, setHiddenOffSeason] = useState(0);
  const abortRef = useRef(null);

  function load(store, sf = seasonFilter) {
    if (abortRef.current) abortRef.current.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError('');
    setBanner('');
    api(`/api/shelf?store=${encodeURIComponent(store)}&season=${sf}`, { signal: ctrl.signal })
      .then((data) => {
        setStores(data.stores || []);
        setActiveStore(data.store || store);
        setItems(data.items || []);
        setCap({ daily_cap: data.daily_cap ?? 30, daily_used: data.daily_used ?? 0, daily_remaining: data.daily_remaining ?? 30 });
        setHiddenOffSeason(data.hidden_off_season ?? 0);
        setSelected(new Set());
        setLoading(false);
      })
      .catch((err) => {
        if (err.name === 'AbortError') return;
        setLoading(false);
        setError('Could not load shelf. Try refreshing.');
      });
  }

  // Load stores list first, then pick default
  useEffect(() => {
    api('/api/stores')
      .then((data) => {
        const list = data.stores || [];
        const first = list[0]?.slug || '';
        load(first);
      })
      .catch(() => {
        load('');
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function switchStore(slug) {
    setActiveStore(slug);
    setSeasonFilter('auto');
    load(slug, 'auto');
  }

  function toggleSeasonFilter() {
    const next = seasonFilter === 'auto' ? 'all' : 'auto';
    setSeasonFilter(next);
    load(activeStore, next);
    setSelected(new Set());
  }

  function toggle(id) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleImport() {
    if (!selected.size || busy) return;
    if (cap.daily_remaining === 0) {
      setBanner(`Daily cap reached for this store (${cap.daily_used}/${cap.daily_cap}). Try again tomorrow.`);
      return;
    }
    setBusy(true);
    setBanner('');
    try {
      const ids = [...selected];
      const data = await api('/api/shelf/import', { method: 'POST', body: JSON.stringify({ ids }) });
      const acceptedIds = new Set((data.accepted || []).map((a) => a.id));
      setItems((prev) => prev.filter((item) => !acceptedIds.has(item.id)));
      setSelected(new Set());
      // Refresh cap counts
      setCap((prev) => {
        const newUsed = prev.daily_used + (data.accepted || []).filter((a) => !a.idempotent).length;
        return { ...prev, daily_used: newUsed, daily_remaining: Math.max(0, prev.daily_cap - newUsed) };
      });
      if (data.capMessage) {
        setBanner(data.capMessage);
      }
      setToast({ msg: `Imported ${(data.accepted || []).length} as draft${(data.accepted || []).length !== 1 ? 's' : ''} — not published.`, type: 'ok' });
    } catch (err) {
      const msg = err.message || 'Import failed.';
      setBanner(msg);
      // Refresh remaining count after a cap rejection
      load(activeStore);
    } finally {
      setBusy(false);
    }
  }

  async function handleDismiss() {
    if (!selected.size || busy) return;
    setBusy(true);
    setBanner('');
    try {
      const ids = [...selected];
      const data = await api('/api/shelf/dismiss', { method: 'POST', body: JSON.stringify({ ids }) });
      const dismissedIds = new Set((data.dismissed || []).map(Number));
      setItems((prev) => prev.filter((item) => !dismissedIds.has(item.id)));
      setSelected(new Set());
      setToast({ msg: `Dismissed ${dismissedIds.size} item${dismissedIds.size !== 1 ? 's' : ''}.`, type: 'ok' });
    } catch (err) {
      setBanner(err.message || 'Dismiss failed.');
    } finally {
      setBusy(false);
    }
  }

  const n = selected.size;
  const capLabel = `${cap.daily_remaining} left today`;

  return (
    <div className="shelf-page">
      {stores.length > 1 && (
        <div className="shelf-tabs" role="tablist">
          {stores.map((s) => (
            <button
              key={s.slug}
              className={`shelf-tab${activeStore === s.slug ? ' shelf-tab--active' : ''}`}
              role="tab"
              aria-selected={activeStore === s.slug}
              onClick={() => switchStore(s.slug)}
            >
              {s.name}
            </button>
          ))}
        </div>
      )}

      {banner && (
        <div className="shelf-banner">
          {banner}
          <button className="shelf-banner-close" onClick={() => setBanner('')}>×</button>
        </div>
      )}

      {!loading && (
        <div className="shelf-season-row">
          <button className="shelf-season-chip" onClick={toggleSeasonFilter}>
            {seasonFilter === 'auto'
              ? `In season${hiddenOffSeason > 0 ? ` · ${hiddenOffSeason} hidden` : ''}`
              : 'Showing all'}
          </button>
        </div>
      )}

      <div className="shelf-content">
        {loading && <p className="shelf-empty">Loading shelf…</p>}
        {!loading && error && <p className="shelf-empty shelf-empty--err">{error}</p>}
        {!loading && !error && items.length === 0 && (
          <p className="shelf-empty">No items on the shelf right now.</p>
        )}
        {!loading && !error && items.length > 0 && (
          <div className="shelf-grid">
            {items.map((item) => (
              <ShelfCard
                key={item.id}
                item={item}
                selected={selected.has(item.id)}
                onToggle={toggle}
              />
            ))}
          </div>
        )}
      </div>

      <div className="shelf-bar">
        <span className="shelf-bar-cap">{capLabel}</span>
        <div className="shelf-bar-actions">
          <button
            className="shelf-bar-btn shelf-bar-btn--dismiss"
            disabled={n === 0 || busy}
            onClick={handleDismiss}
          >
            Dismiss{n > 0 ? ` ${n}` : ''}
          </button>
          <button
            className={`shelf-bar-btn shelf-bar-btn--import${cap.daily_remaining === 0 ? ' shelf-bar-btn--capped' : ''}`}
            disabled={n === 0 || busy || cap.daily_remaining === 0}
            onClick={handleImport}
          >
            Import{n > 0 ? ` ${n}` : ''}
          </button>
        </div>
      </div>

      {toast && (
        <Toast
          key={toast.msg}
          msg={toast.msg}
          type={toast.type}
          onDone={() => setToast(null)}
        />
      )}
    </div>
  );
}
