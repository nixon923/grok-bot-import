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

function sourceLabel(item) {
  const tags = item.tags || [];
  if (tags.includes('OUR BEST') || tags.includes('BEST SELLER')) return 'OUR BEST';
  if (item.source === 'find') return '1688 FIND';
  return 'COMPETITOR';
}

function SourceBadge({ item }) {
  const label = sourceLabel(item);
  const cls = label === '1688 FIND' ? 'shelf-source-badge shelf-source-badge--find'
    : label === 'OUR BEST' ? 'shelf-source-badge shelf-source-badge--best'
    : 'shelf-source-badge shelf-source-badge--competitor';
  return <span className={cls}>{label}</span>;
}

const CATEGORY_CHIPS = [
  { key: 'womens_fashion', label: "Women's Fashion" },
  { key: 'mens_fashion', label: "Men's Fashion" },
  { key: 'home_kitchen', label: 'Home & Kitchen' },
  { key: 'general', label: 'General' },
];

function categoriesText(list) {
  const keys = Array.isArray(list) && list.length ? list : ['general'];
  if (keys.includes('general')) return 'General';
  return CATEGORY_CHIPS.filter((c) => keys.includes(c.key)).map((c) => c.label).join(' · ');
}

function ShelfCard({ item, selected, onToggle, onDismiss, error }) {
  const badges = (item.tags || []).filter((b) => b !== 'OUR BEST' && b !== 'BEST SELLER');
  if (item.glyphs && item.glyphs.some((g) => g.key === 'gap') && !badges.includes('GAP')) badges.push('GAP');

  const price = item.suggested_price ?? item.price ?? null;
  const sym = item.currency_symbol || '';
  const cogs = item.cogs ?? null;

  return (
    <div
      className={`shelf-card${selected ? ' shelf-card--selected' : ''}`}
      onClick={(e) => onToggle(item.id, e.shiftKey)}
      role="checkbox"
      aria-checked={selected}
      tabIndex={0}
      onKeyDown={(e) => (e.key === ' ' || e.key === 'Enter' ? (e.preventDefault(), onToggle(item.id, e.shiftKey)) : null)}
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
        <button
          type="button"
          className="shelf-card-x"
          aria-label="Dismiss"
          title="Dismiss"
          onClick={(e) => { e.stopPropagation(); onDismiss(item.id); }}
        >
          ×
        </button>
      </div>
      <div className="shelf-card-body">
        <p className="shelf-card-title">{item.title || '—'}</p>
        <SourceBadge item={item} />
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
        {error && <p className="shelf-card-err">{error}</p>}
      </div>
    </div>
  );
}

function Toast({ msg, type, onDone, action }) {
  useEffect(() => {
    const t = setTimeout(onDone, action ? 6000 : 3200);
    return () => clearTimeout(t);
  }, [onDone, action]);
  return (
    <div className={`shelf-toast shelf-toast--${type}${action ? ' shelf-toast--action' : ''}`}>
      {msg}
      {action && (
        <button type="button" className="shelf-toast-btn" onClick={() => { action.run(); onDone(); }}>
          {action.label}
        </button>
      )}
    </div>
  );
}

function SettingsPanel({ activeStore, initialSettings, onClose, onSaved }) {
  const [limit, setLimit] = useState(String(initialSettings?.limit ?? 100));
  const [dailyNew, setDailyNew] = useState(String(initialSettings?.daily_new ?? 30));
  const [findsMax, setFindsMax] = useState(String(initialSettings?.finds_max ?? 5));
  const [cats, setCats] = useState(() => new Set(initialSettings?.categories?.length ? initialSettings.categories : ['general']));
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  function toggleCat(key) {
    setCats((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next.size ? next : new Set(['general']);
    });
  }

  async function handleSave() {
    setSaving(true);
    setErr('');
    try {
      await api(`/api/stores/${encodeURIComponent(activeStore)}/settings`, {
        method: 'PATCH',
        body: {
          pick_quota: Number(limit),
          pick_daily_new: Number(dailyNew),
          pick_finds_max: Number(findsMax),
          pick_categories: CATEGORY_CHIPS.map((c) => c.key).filter((k) => cats.has(k)),
        },
      });
      onSaved();
      onClose();
    } catch (e) {
      setErr(e.message || 'Save failed.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="shelf-settings-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="shelf-settings-panel">
        <div className="shelf-settings-header">
          <span>AI Picks settings</span>
          <button className="shelf-settings-close" onClick={onClose}>×</button>
        </div>
        <div className="shelf-settings-body">
          <div className="shelf-settings-field">
            <span>Suggestion categories</span>
            <div className="shelf-cat-chips">
              {CATEGORY_CHIPS.map((c) => (
                <button
                  key={c.key}
                  type="button"
                  className={`shelf-cat-chip${cats.has(c.key) ? ' shelf-cat-chip--on' : ''}`}
                  aria-pressed={cats.has(c.key)}
                  onClick={() => toggleCat(c.key)}
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>
          <label className="shelf-settings-field">
            <span>Shelf size limit</span>
            <input type="number" min="1" max="2000" value={limit} onChange={(e) => setLimit(e.target.value)} />
          </label>
          <label className="shelf-settings-field">
            <span>New picks per day <small>(0 = no limit)</small></span>
            <input type="number" min="0" max="500" value={dailyNew} onChange={(e) => setDailyNew(e.target.value)} />
          </label>
          <label className="shelf-settings-field">
            <span>Max 1688 Finds on shelf</span>
            <input type="number" min="0" max="2000" value={findsMax} onChange={(e) => setFindsMax(e.target.value)} />
          </label>
          {err && <p className="shelf-settings-err">{err}</p>}
          <div className="shelf-settings-actions">
            <button className="shelf-settings-btn shelf-settings-btn--save" disabled={saving} onClick={handleSave}>
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ShelfPage() {
  const [stores, setStores] = useState([]);
  const [activeStore, setActiveStore] = useState('');
  const [items, setItems] = useState([]);
  const [cap, setCap] = useState({ daily_cap: 30, daily_used: 0, daily_remaining: 30 });
  const [settings, setSettings] = useState(null);
  const [selected, setSelected] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState(null);
  const [banner, setBanner] = useState('');
  const [busy, setBusy] = useState(false);
  const [seasonFilter, setSeasonFilter] = useState('auto');
  const [hiddenOffSeason, setHiddenOffSeason] = useState(0);
  const [showSettings, setShowSettings] = useState(false);
  const [sourceFilter, setSourceFilter] = useState('all');
  const [errors, setErrors] = useState({});
  const [filling, setFilling] = useState('');
  const abortRef = useRef(null);
  const anchorRef = useRef(null);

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
        setSettings(data.settings || null);
        setHiddenOffSeason(data.hidden_off_season ?? 0);
        setSelected(new Set());
        setErrors({});
        anchorRef.current = null;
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

  const visible = sourceFilter === 'competitor' ? items.filter((i) => i.source !== 'find')
    : sourceFilter === 'find' ? items.filter((i) => i.source === 'find')
      : items;

  // Click toggles; shift-click selects the range from the last clicked card.
  function toggle(id, range = false) {
    const anchor = anchorRef.current;
    setSelected((prev) => {
      const next = new Set(prev);
      const from = visible.findIndex((i) => i.id === anchor);
      const to = visible.findIndex((i) => i.id === id);
      if (range && from >= 0 && to >= 0) {
        const [a, b] = from < to ? [from, to] : [to, from];
        for (const item of visible.slice(a, b + 1)) next.add(item.id);
      } else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    anchorRef.current = id;
  }

  function selectAll() {
    setSelected(new Set(visible.map((i) => i.id)));
  }

  function clearSelection() {
    setSelected(new Set());
    anchorRef.current = null;
  }

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape' && !showSettings) clearSelection();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showSettings]);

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
      const data = await api('/api/shelf/import', { method: 'POST', body: { ids } });
      const acceptedIds = new Set((data.accepted || []).map((a) => a.id));
      const failed = (data.results || []).filter((r) => r.error);
      setItems((prev) => prev.filter((item) => !acceptedIds.has(item.id)));
      // Failed picks stay selected and show their error on the card.
      setSelected(new Set(failed.map((r) => r.id)));
      setErrors(Object.fromEntries(failed.map((r) => [r.id, r.error])));
      // Refresh cap counts
      setCap((prev) => {
        const newUsed = prev.daily_used + (data.accepted || []).filter((a) => !a.idempotent).length;
        return { ...prev, daily_used: newUsed, daily_remaining: Math.max(0, prev.daily_cap - newUsed) };
      });
      if (data.capMessage) {
        setBanner(data.capMessage);
      }
      const done = (data.accepted || []).length;
      setToast({ msg: `Imported ${done} to Review${failed.length ? ` · ${failed.length} failed` : ''}`, type: failed.length ? 'warn' : 'ok' });
    } catch (err) {
      const msg = err.message || 'Import failed.';
      setBanner(msg);
      // Refresh remaining count after a cap rejection
      load(activeStore);
    } finally {
      setBusy(false);
    }
  }

  async function undoDismiss(ids, removed) {
    try {
      const data = await api('/api/shelf/undo-dismiss', { method: 'POST', body: { ids } });
      const back = new Set((data.restored || []).map(Number));
      setItems((prev) => {
        const have = new Set(prev.map((i) => i.id));
        const restored = removed.filter((i) => back.has(i.id) && !have.has(i.id));
        return [...restored, ...prev];
      });
      setToast({ msg: `Restored ${back.size}`, type: 'ok' });
    } catch (err) {
      setBanner(err.message || 'Undo failed.');
    }
  }

  async function dismiss(ids) {
    if (!ids.length || busy) return;
    setBusy(true);
    setBanner('');
    try {
      const data = await api('/api/shelf/dismiss', { method: 'POST', body: { ids: ids.slice(0, 500) } });
      const dismissedIds = new Set((data.dismissed || []).map(Number));
      const removed = items.filter((item) => dismissedIds.has(item.id));
      setItems((prev) => prev.filter((item) => !dismissedIds.has(item.id)));
      setSelected((prev) => new Set([...prev].filter((id) => !dismissedIds.has(id))));
      setToast({
        msg: `Dismissed ${dismissedIds.size}`,
        type: 'ok',
        action: { label: 'Undo', run: () => undoDismiss([...dismissedIds], removed) },
      });
    } catch (err) {
      setBanner(err.message || 'Dismiss failed.');
    } finally {
      setBusy(false);
    }
  }

  function handleDismiss() {
    return dismiss([...selected]);
  }

  // Ask for more (up to 24) / Refresh to full: only add into free slots.
  async function addMore(mode) {
    if (filling) return;
    setFilling(mode);
    setBanner('');
    try {
      const data = await api('/api/shelf/more', { method: 'POST', body: { store: activeStore, mode } });
      if (data.added > 0) {
        setToast({ msg: `Added ${data.added} · ${data.open}/${data.limit}`, type: 'ok' });
        load(activeStore);
      } else {
        setToast({ msg: data.reason || 'Nothing added', type: 'warn' });
      }
    } catch (err) {
      setBanner(err.message || 'Could not add picks.');
    } finally {
      setFilling('');
    }
  }

  const n = selected.size;
  const capLabel = `${cap.daily_remaining} left today`;

  return (
    <div className="shelf-page">
      <div className="shelf-header-row">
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
        {settings && (
          <span className="shelf-cats-note" title="Suggestion categories">{categoriesText(settings.categories)}</span>
        )}
        <button
          className="shelf-gear-btn"
          aria-label="Shelf settings"
          title="Shelf settings"
          onClick={() => setShowSettings(true)}
        >
          ⚙
        </button>
      </div>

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

      {!loading && (() => {
        const nAll = items.length;
        const nComp = items.filter((i) => i.source !== 'find').length;
        const nFinds = items.filter((i) => i.source === 'find').length;
        return (
          <div className="shelf-source-row">
            {[
              { key: 'all', label: `All · ${nAll}` },
              { key: 'competitor', label: `Competitors · ${nComp}` },
              { key: 'find', label: `1688 Finds · ${nFinds}` },
            ].map(({ key, label }) => (
              <button
                key={key}
                className={`shelf-source-chip${sourceFilter === key ? ' shelf-source-chip--active' : ''}`}
                onClick={() => { setSourceFilter(key); setSelected(new Set()); }}
              >
                {label}
              </button>
            ))}
            <span className="shelf-source-spacer" />
            <button className="shelf-source-chip" disabled={Boolean(filling)} onClick={() => addMore('more')}>
              {filling === 'more' ? 'Adding…' : 'Ask for more'}
            </button>
            <button className="shelf-source-chip" disabled={Boolean(filling)} onClick={() => addMore('full')}>
              {filling === 'full' ? 'Filling…' : 'Refresh to full'}
            </button>
          </div>
        );
      })()}

      <div className="shelf-content">
        {loading && <p className="shelf-empty">Loading shelf…</p>}
        {!loading && error && <p className="shelf-empty shelf-empty--err">{error}</p>}
        {!loading && !error && items.length === 0 && (
          <p className="shelf-empty">No items on the shelf right now.</p>
        )}
        {!loading && !error && items.length > 0 && (
          <div className="shelf-grid">
            {visible.map((item) => (
              <ShelfCard
                key={item.id}
                item={item}
                selected={selected.has(item.id)}
                onToggle={toggle}
                onDismiss={(id) => dismiss([id])}
                error={errors[item.id]}
              />
            ))}
          </div>
        )}
      </div>

      <div className="shelf-bar">
        <div className="shelf-bar-sel">
          <button
            className="shelf-bar-btn shelf-bar-btn--ghost"
            disabled={!visible.length || n === visible.length}
            onClick={selectAll}
          >
            Select all
          </button>
          {n > 0 && (
            <button className="shelf-bar-btn shelf-bar-btn--ghost" onClick={clearSelection}>Clear</button>
          )}
          <span className="shelf-bar-cap">{capLabel}</span>
        </div>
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
          action={toast.action}
          onDone={() => setToast(null)}
        />
      )}

      {showSettings && (
        <SettingsPanel
          activeStore={activeStore}
          initialSettings={settings}
          onClose={() => setShowSettings(false)}
          onSaved={() => load(activeStore)}
        />
      )}
    </div>
  );
}
